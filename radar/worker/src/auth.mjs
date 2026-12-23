/**
 * Authentication, PBKDF2-SHA256 password verification, constant-time comparison,
 * HMAC-SHA256 short-lived tokens (with exp & TOKEN_VERSION), and KV rate limiting.
 *
 * Uses standard Web Crypto API (crypto.subtle) available in both Cloudflare Workers and Node 22.
 */

import { SECURITY } from "./config.mjs";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Base64url encode Uint8Array without padding.
 */
export function base64UrlEncode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Base64url decode string to Uint8Array. Returns null if malformed.
 */
export function base64UrlDecode(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]+$/.test(str)) {
    return null;
  }
  const padLen = (4 - (str.length % 4)) % 4;
  const base64 = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  try {
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0) {
    return null;
  }
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Constant-time byte array comparison to prevent timing side-channels.
 */
export function timingSafeEqualBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) {
    return false;
  }
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const byteA = i < a.length ? a[i] : 0;
    const byteB = i < b.length ? b[i] : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

/**
 * Derives a 256-bit PBKDF2-SHA256 hash hex string from access code + salt.
 * Enforces minimum 100,000 iterations.
 */
export async function deriveAccessCodeHash(
  code,
  salt,
  iterations = SECURITY.defaultPbkdf2Iterations,
) {
  const iter = Number(iterations);
  if (!Number.isInteger(iter) || iter < SECURITY.minPbkdf2Iterations) {
    throw new Error(
      `PBKDF2 iterations must be an integer >= ${SECURITY.minPbkdf2Iterations}`,
    );
  }
  if (typeof code !== "string" || code.length === 0) {
    throw new Error("Access code must be a non-empty string");
  }
  if (typeof salt !== "string" || salt.length < 8) {
    throw new Error("Salt must be at least 8 characters");
  }

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(code),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );

  const saltBytes = hexToBytes(salt) || textEncoder.encode(salt);
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes,
      iterations: iter,
    },
    keyMaterial,
    256,
  );
  return bytesToHex(new Uint8Array(derivedBits));
}

/**
 * Verifies a user-supplied access code against stored PBKDF2-SHA256 hash + salt
 * using constant-time byte comparison.
 */
export async function verifyAccessCode({
  code,
  salt,
  expectedHashHex,
  iterations = SECURITY.defaultPbkdf2Iterations,
}) {
  if (typeof code !== "string" || code.length === 0 || code.length > 256) {
    return false;
  }
  const expectedBytes = hexToBytes(expectedHashHex);
  if (!expectedBytes || expectedBytes.length !== 32) {
    return false;
  }
  const actualHex = await deriveAccessCodeHash(code, salt, iterations);
  const actualBytes = hexToBytes(actualHex);
  if (!actualBytes) return false;
  return timingSafeEqualBytes(actualBytes, expectedBytes);
}

async function importHmacKey(secret) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new Error("TOKEN_SECRET must be at least 16 characters");
  }
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/**
 * Signs a short-lived HMAC-SHA256 token containing iat, exp, and ver (TOKEN_VERSION).
 * Format: base64url(JSON payload) + "." + base64url(HMAC-SHA256 signature)
 */
export async function issueSessionToken({
  secret,
  tokenVersion,
  ttlSeconds = SECURITY.tokenTtlSeconds,
  nowMs = Date.now(),
}) {
  const version = String(tokenVersion ?? "1");
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + Math.max(60, Number(ttlSeconds) || SECURITY.tokenTtlSeconds);
  const payloadObj = {
    sub: "radar-owner",
    iat,
    exp,
    ver: version,
  };
  const payloadB64 = base64UrlEncode(
    textEncoder.encode(JSON.stringify(payloadObj)),
  );
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(payloadB64),
  );
  const sigB64 = base64UrlEncode(new Uint8Array(sigBuf));
  return {
    token: `${payloadB64}.${sigB64}`,
    expiresAt: new Date(exp * 1000).toISOString(),
    tokenVersion: version,
  };
}

/**
 * Verifies an HMAC-SHA256 session token against secret, current TOKEN_VERSION, and clock.
 */
export async function verifySessionToken({
  token,
  secret,
  expectedVersion,
  nowMs = Date.now(),
}) {
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) {
    return { valid: false, reason: "missing_or_malformed" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, reason: "malformed_format" };
  }
  const [payloadB64, sigB64] = parts;
  const sigBytes = base64UrlDecode(sigB64);
  if (!sigBytes || sigBytes.length !== 32) {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  const key = await importHmacKey(secret);
  const expectedSigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(payloadB64),
  );
  const expectedSigBytes = new Uint8Array(expectedSigBuf);
  if (!timingSafeEqualBytes(sigBytes, expectedSigBytes)) {
    return { valid: false, reason: "invalid_signature" };
  }

  const payloadBytes = base64UrlDecode(payloadB64);
  if (!payloadBytes) {
    return { valid: false, reason: "invalid_payload_encoding" };
  }
  let payload;
  try {
    payload = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return { valid: false, reason: "invalid_payload_json" };
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    typeof payload.exp !== "number" ||
    typeof payload.iat !== "number"
  ) {
    return { valid: false, reason: "missing_claims" };
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec >= payload.exp) {
    return { valid: false, reason: "expired" };
  }

  const currentVersion = String(expectedVersion ?? "1");
  if (String(payload.ver) !== currentVersion) {
    return { valid: false, reason: "revoked_version" };
  }

  return {
    valid: true,
    payload,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
    tokenVersion: currentVersion,
  };
}

/**
 * Hashes client IP with a salt so raw client IPs are not stored in KV keys.
 */
export async function hashClientIdentifier(rawId, salt = "radar-rl") {
  const input = textEncoder.encode(`${salt}:${rawId || "unknown"}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return bytesToHex(new Uint8Array(digest)).slice(0, 32);
}

/**
 * Fixed-window login failure rate limiter backed by KV.
 * Allows up to `maxAttempts` failures per `windowSeconds` (default: 5 / 15 min).
 */
export async function checkRateLimit(kv, key, {
  maxAttempts = SECURITY.rateLimitMaxAttempts,
  windowSeconds = SECURITY.rateLimitWindowSeconds,
  nowMs = Date.now(),
} = {}) {
  const raw = await kv.get(key, "json");
  if (!raw || typeof raw !== "object") {
    return { blocked: false, remaining: maxAttempts, retryAfterSeconds: 0 };
  }
  const resetAtMs = Number(raw.resetAtMs) || 0;
  if (nowMs >= resetAtMs) {
    return { blocked: false, remaining: maxAttempts, retryAfterSeconds: 0 };
  }
  const count = Number(raw.count) || 0;
  if (count >= maxAttempts) {
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
    return { blocked: true, remaining: 0, retryAfterSeconds };
  }
  return {
    blocked: false,
    remaining: Math.max(0, maxAttempts - count),
    retryAfterSeconds: 0,
  };
}

export async function recordFailedAttempt(kv, key, {
  maxAttempts = SECURITY.rateLimitMaxAttempts,
  windowSeconds = SECURITY.rateLimitWindowSeconds,
  nowMs = Date.now(),
} = {}) {
  const raw = await kv.get(key, "json");
  let count = 1;
  let resetAtMs = nowMs + windowSeconds * 1000;
  if (raw && typeof raw === "object" && Number(raw.resetAtMs) > nowMs) {
    count = (Number(raw.count) || 0) + 1;
    resetAtMs = Number(raw.resetAtMs);
  }
  const ttl = Math.max(60, Math.ceil((resetAtMs - nowMs) / 1000));
  await kv.put(key, JSON.stringify({ count, resetAtMs }), {
    expirationTtl: ttl,
  });
  const blocked = count >= maxAttempts;
  return {
    blocked,
    count,
    remaining: Math.max(0, maxAttempts - count),
    retryAfterSeconds: blocked ? Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)) : 0,
  };
}

export async function clearRateLimit(kv, key) {
  if (typeof kv.delete === "function") {
    await kv.delete(key);
  }
}
