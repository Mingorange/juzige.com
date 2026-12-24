#!/usr/bin/env node
/**
 * Local helper to generate PBKDF2-SHA256 salt/hash and a random TOKEN_SECRET
 * for `wrangler secret put`. Zero external dependencies, prints to stdout only.
 *
 * Usage:
 *   node radar/worker/scripts/hash-code.mjs '<your-access-code>' [iterations]
 */

import { bytesToHex, deriveAccessCodeHash } from "../src/auth.mjs";
import { SECURITY } from "../src/config.mjs";

const code = process.argv[2];
const iterations = Number(process.argv[3] || SECURITY.defaultPbkdf2Iterations);

if (!code) {
  console.error("Usage: node radar/worker/scripts/hash-code.mjs '<access-code>' [iterations>=100000]");
  process.exit(1);
}

const saltBytes = crypto.getRandomValues(new Uint8Array(16));
const salt = bytesToHex(saltBytes);
const hash = await deriveAccessCodeHash(code, salt, iterations);
const tokenSecret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

console.log("# Paste each value when prompted by `wrangler secret put <NAME>`:");
console.log(`PBKDF2_ITERATIONS=${iterations}`);
console.log(`ACCESS_CODE_SALT=${salt}`);
console.log(`ACCESS_CODE_HASH=${hash}`);
console.log(`TOKEN_SECRET=${tokenSecret}`);
console.log("TOKEN_VERSION=1");
