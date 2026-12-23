/**
 * Cloudflare Worker entrypoint for Private Topic Radar (juzige.com/radar/).
 *
 * Exports:
 * - default { fetch, scheduled } for Cloudflare Workers runtime
 * - createWorkerHandler() for Node.js tests & local preview server
 *
 * Security guarantees:
 * - Strict CORS allowlist (default: https://juzige.com only, never "*")
 * - Cache-Control: no-store on all private responses
 * - PBKDF2-SHA256 (>= 100,000 iterations) + constant-time comparison
 * - Login rate limiting (5 failures / 15 min per hashed client IP)
 * - Short-lived HMAC-SHA256 tokens with exp & TOKEN_VERSION revocation
 */

import {
  checkRateLimit,
  clearRateLimit,
  hashClientIdentifier,
  issueSessionToken,
  recordFailedAttempt,
  verifyAccessCode,
  verifySessionToken,
} from "./auth.mjs";
import { DEFAULT_ALLOWED_ORIGIN, FIELD_LIMITS, SECURITY } from "./config.mjs";
import { computeAnomalies, sanitizeHttpUrl, syncSnapshot } from "./ingest.mjs";
import {
  getBookmarks,
  getDatesIndex,
  getSnapshot,
  getSyncMeta,
  isValidDateKey,
  KV_KEYS,
  putBookmarks,
} from "./storage.mjs";

const MAX_BODY_BYTES = 32 * 1024;

function getAllowedOrigin(env) {
  const configured = typeof env?.ALLOWED_ORIGIN === "string" ? env.ALLOWED_ORIGIN.trim() : "";
  if (!configured || configured === "*") {
    return DEFAULT_ALLOWED_ORIGIN;
  }
  return configured;
}

function buildCorsHeaders(request, env) {
  const allowedOrigin = getAllowedOrigin(env);
  const requestOrigin = request.headers.get("Origin");
  const headers = {
    Vary: "Origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (requestOrigin && requestOrigin === allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function jsonResponse(request, env, status, body, extraHeaders = {}) {
  const headers = {
    ...buildCorsHeaders(request, env),
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    ...extraHeaders,
  };
  return new Response(JSON.stringify(body), { status, headers });
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    throw new Error("Payload too large");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new Error("Payload too large");
  }
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Expected JSON object");
    }
    return parsed;
  } catch {
    throw new Error("Malformed JSON body");
  }
}

function extractBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+([^\s]+)$/i);
  return match ? match[1] : null;
}

function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "local";
}

function assertAuthEnvConfigured(env) {
  if (!env?.RADAR_KV) return "Missing RADAR_KV binding";
  if (!env?.ACCESS_CODE_SALT || !env?.ACCESS_CODE_HASH) {
    return "Missing ACCESS_CODE_SALT or ACCESS_CODE_HASH secret";
  }
  if (!env?.TOKEN_SECRET || String(env.TOKEN_SECRET).length < 16) {
    return "Missing or weak TOKEN_SECRET";
  }
  return null;
}

async function requireAuth(request, env, nowMs) {
  const token = extractBearerToken(request);
  if (!token) {
    return {
      ok: false,
      response: jsonResponse(request, env, 401, {
        error: "unauthorized",
        message: "需要登录访问码",
      }),
    };
  }
  const verification = await verifySessionToken({
    token,
    secret: env.TOKEN_SECRET,
    expectedVersion: env.TOKEN_VERSION ?? "1",
    nowMs,
  });
  if (!verification.valid) {
    return {
      ok: false,
      response: jsonResponse(request, env, 401, {
        error: "unauthorized",
        reason: verification.reason,
        message: "会话已失效，请重新输入访问码",
      }),
    };
  }
  return { ok: true, session: verification };
}

function sanitizeBookmarkInput(body, nowIso) {
  const url = sanitizeHttpUrl(body.url);
  if (!url) {
    return { error: "仅支持 http:// 或 https:// 有效外链" };
  }
  const title = typeof body.title === "string" ? body.title.trim().slice(0, FIELD_LIMITS.title) : "";
  if (!title) {
    return { error: "缺少文章标题" };
  }
  const cleanStr = (val, limit) =>
    typeof val === "string" ? val.trim().slice(0, limit) : "";
  const cleanNum = (val) => {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(4)) : 0;
  };
  return {
    item: {
      url,
      title,
      originTitle: cleanStr(body.originTitle, FIELD_LIMITS.originTitle),
      author: cleanStr(body.author, FIELD_LIMITS.author) || "未知",
      channel: cleanStr(body.channel, FIELD_LIMITS.channel) || "未知",
      category: cleanStr(body.category, FIELD_LIMITS.category) || "其他",
      publishTime: cleanStr(body.publishTime, FIELD_LIMITS.publishTime),
      reads: cleanNum(body.reads),
      likes: cleanNum(body.likes),
      shares: cleanNum(body.shares),
      score: cleanNum(body.score),
      note: cleanStr(body.note, FIELD_LIMITS.bookmarkNote),
      updatedAt: nowIso,
    },
  };
}

/**
 * Creates a Worker handler with injectable clock and fetchFn for deterministic testing.
 */
export function createWorkerHandler({
  nowFn = () => Date.now(),
  fetchFn = fetch,
} = {}) {
  return {
    async fetch(request, env) {
      const nowMs = nowFn();
      const url = new URL(request.url);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";

      // Handle CORS preflight strictly against allowed origin
      if (request.method === "OPTIONS") {
        const corsHeaders = buildCorsHeaders(request, env);
        const requestOrigin = request.headers.get("Origin");
        if (requestOrigin && !corsHeaders["Access-Control-Allow-Origin"]) {
          return new Response(null, { status: 403, headers: corsHeaders });
        }
        return new Response(null, { status: 204, headers: corsHeaders });
      }

      if (pathname === "/api/health" && request.method === "GET") {
        return jsonResponse(request, env, 200, { ok: true });
      }

      const envError = assertAuthEnvConfigured(env);
      if (envError) {
        return jsonResponse(request, env, 503, {
          error: "misconfigured",
          message: "服务尚未完成密钥配置",
        });
      }

      // POST /api/auth/login
      if (pathname === "/api/auth/login" && request.method === "POST") {
        const clientIp = getClientIp(request);
        const ipHash = await hashClientIdentifier(
          clientIp,
          env.ACCESS_CODE_SALT.slice(0, 16),
        );
        const rlKey = KV_KEYS.rateLimit(ipHash);

        const maxAttempts =
          Number(env.RATE_LIMIT_MAX_ATTEMPTS) || SECURITY.rateLimitMaxAttempts;
        const windowSeconds =
          Number(env.RATE_LIMIT_WINDOW_SECONDS) || SECURITY.rateLimitWindowSeconds;

        const rlStatus = await checkRateLimit(env.RADAR_KV, rlKey, {
          maxAttempts,
          windowSeconds,
          nowMs,
        });
        if (rlStatus.blocked) {
          return jsonResponse(
            request,
            env,
            429,
            {
              error: "rate_limited",
              retryAfterSeconds: rlStatus.retryAfterSeconds,
              message: `尝试次数过多，请在 ${Math.ceil(rlStatus.retryAfterSeconds / 60)} 分钟后重试`,
            },
            { "Retry-After": String(rlStatus.retryAfterSeconds) },
          );
        }

        let body;
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return jsonResponse(request, env, 400, {
            error: "bad_request",
            message: err instanceof Error ? err.message : "请求格式错误",
          });
        }

        const code = typeof body.code === "string" ? body.code : "";
        const iterations = Math.max(
          SECURITY.minPbkdf2Iterations,
          Number(env.PBKDF2_ITERATIONS) || SECURITY.defaultPbkdf2Iterations,
        );

        const valid = await verifyAccessCode({
          code,
          salt: env.ACCESS_CODE_SALT,
          expectedHashHex: env.ACCESS_CODE_HASH,
          iterations,
        });

        if (!valid) {
          const failInfo = await recordFailedAttempt(env.RADAR_KV, rlKey, {
            maxAttempts,
            windowSeconds,
            nowMs,
          });
          if (failInfo.blocked) {
            return jsonResponse(
              request,
              env,
              429,
              {
                error: "rate_limited",
                retryAfterSeconds: failInfo.retryAfterSeconds,
                message: `访问码错误次数已达上限，请 ${Math.ceil(failInfo.retryAfterSeconds / 60)} 分钟后再试`,
              },
              { "Retry-After": String(failInfo.retryAfterSeconds) },
            );
          }
          return jsonResponse(request, env, 401, {
            error: "invalid_code",
            remainingAttempts: failInfo.remaining,
            message: `访问码不正确（本窗口还可尝试 ${failInfo.remaining} 次）`,
          });
        }

        await clearRateLimit(env.RADAR_KV, rlKey);
        const ttlSeconds =
          Number(env.TOKEN_TTL_SECONDS) || SECURITY.tokenTtlSeconds;
        const issued = await issueSessionToken({
          secret: env.TOKEN_SECRET,
          tokenVersion: env.TOKEN_VERSION ?? "1",
          ttlSeconds,
          nowMs,
        });

        return jsonResponse(request, env, 200, {
          token: issued.token,
          expiresAt: issued.expiresAt,
          tokenVersion: issued.tokenVersion,
        });
      }

      // All endpoints below require a valid Bearer token
      const auth = await requireAuth(request, env, nowMs);
      if (!auth.ok) return auth.response;

      // GET /api/auth/me
      if (pathname === "/api/auth/me" && request.method === "GET") {
        return jsonResponse(request, env, 200, {
          authenticated: true,
          expiresAt: auth.session.expiresAt,
          tokenVersion: auth.session.tokenVersion,
        });
      }

      // GET /api/snapshots
      if (pathname === "/api/snapshots" && request.method === "GET") {
        const [dates, syncMeta] = await Promise.all([
          getDatesIndex(env.RADAR_KV),
          getSyncMeta(env.RADAR_KV),
        ]);
        return jsonResponse(request, env, 200, {
          dates,
          latestDate: syncMeta?.latestDate || dates[0] || null,
          syncMeta: syncMeta
            ? {
                lastCheckedAt: syncMeta.lastCheckedAt || null,
                lastUpdatedAt: syncMeta.lastUpdatedAt || null,
                lastStatus: syncMeta.lastStatus || null,
                lastError: syncMeta.lastError || null,
                keywordsWarning: syncMeta.keywordsWarning || null,
                articleCount: syncMeta.articleCount || 0,
              }
            : null,
        });
      }

      // GET /api/snapshots/latest or GET /api/snapshots/YYYY-MM-DD
      if (
        (pathname === "/api/snapshots/latest" ||
          pathname.startsWith("/api/snapshots/")) &&
        request.method === "GET"
      ) {
        const segment = pathname.slice("/api/snapshots/".length);
        const [dates, syncMeta] = await Promise.all([
          getDatesIndex(env.RADAR_KV),
          getSyncMeta(env.RADAR_KV),
        ]);
        const targetDate =
          segment === "latest" ? syncMeta?.latestDate || dates[0] : segment;

        if (!targetDate || !isValidDateKey(targetDate)) {
          return jsonResponse(request, env, 404, {
            error: "not_found",
            message: "暂无可用快照，请先点击刷新或等待每日定时同步",
          });
        }

        const snapshot = await getSnapshot(env.RADAR_KV, targetDate);
        if (!snapshot) {
          return jsonResponse(request, env, 404, {
            error: "not_found",
            message: `未找到 ${targetDate} 的快照`,
          });
        }

        // Find immediate previous date for anomaly comparison
        const idx = dates.indexOf(targetDate);
        const prevDate = idx >= 0 && idx + 1 < dates.length ? dates[idx + 1] : null;
        const prevSnapshot = prevDate ? await getSnapshot(env.RADAR_KV, prevDate) : null;
        const anomalies = computeAnomalies(
          snapshot.articles || [],
          prevSnapshot?.articles || [],
        );

        return jsonResponse(request, env, 200, {
          date: snapshot.date,
          fetchedAt: snapshot.fetchedAt,
          prevDate,
          dates,
          stats: snapshot.stats || null,
          keywords: snapshot.keywords || [],
          articles: snapshot.articles || [],
          anomalies,
          syncMeta: syncMeta
            ? {
                lastCheckedAt: syncMeta.lastCheckedAt || null,
                lastUpdatedAt: syncMeta.lastUpdatedAt || null,
                lastStatus: syncMeta.lastStatus || null,
                lastError: syncMeta.lastError || null,
              }
            : null,
        });
      }

      // POST /api/refresh
      if (pathname === "/api/refresh" && request.method === "POST") {
        const force = url.searchParams.get("force") === "1";
        const result = await syncSnapshot({
          kv: env.RADAR_KV,
          fetchFn,
          nowMs,
          force,
        });
        const statusCode = result.status === "error_preserved" ? 502 : 200;
        return jsonResponse(request, env, statusCode, result);
      }

      // GET /api/bookmarks
      if (pathname === "/api/bookmarks" && request.method === "GET") {
        const bookmarks = await getBookmarks(env.RADAR_KV);
        return jsonResponse(request, env, 200, { bookmarks });
      }

      // PUT /api/bookmarks (create or update bookmark & note)
      if (pathname === "/api/bookmarks" && request.method === "PUT") {
        let body;
        try {
          body = await readJsonBody(request);
        } catch (err) {
          return jsonResponse(request, env, 400, {
            error: "bad_request",
            message: err instanceof Error ? err.message : "请求格式错误",
          });
        }

        const nowIso = new Date(nowMs).toISOString();
        const { item, error } = sanitizeBookmarkInput(body, nowIso);
        if (error) {
          return jsonResponse(request, env, 400, {
            error: "invalid_bookmark",
            message: error,
          });
        }

        const existing = await getBookmarks(env.RADAR_KV);
        const idx = existing.findIndex((b) => b.url === item.url);
        let saved;
        if (idx >= 0) {
          saved = {
            ...existing[idx],
            ...item,
            savedAt: existing[idx].savedAt || nowIso,
            updatedAt: nowIso,
          };
          existing[idx] = saved;
        } else {
          saved = {
            ...item,
            savedAt: nowIso,
            updatedAt: nowIso,
          };
          existing.unshift(saved);
        }

        const updatedList = await putBookmarks(env.RADAR_KV, existing);
        return jsonResponse(request, env, 200, {
          bookmark: saved,
          bookmarks: updatedList,
        });
      }

      // DELETE /api/bookmarks?url=...
      if (pathname === "/api/bookmarks" && request.method === "DELETE") {
        let targetUrl = url.searchParams.get("url");
        if (!targetUrl) {
          try {
            const body = await readJsonBody(request);
            targetUrl = typeof body.url === "string" ? body.url : "";
          } catch {
            targetUrl = "";
          }
        }
        const safeTarget = sanitizeHttpUrl(targetUrl);
        if (!safeTarget) {
          return jsonResponse(request, env, 400, {
            error: "invalid_url",
            message: "缺少有效的文章 URL",
          });
        }

        const existing = await getBookmarks(env.RADAR_KV);
        const next = existing.filter((b) => b.url !== safeTarget);
        const updatedList = await putBookmarks(env.RADAR_KV, next);
        return jsonResponse(request, env, 200, {
          removed: next.length < existing.length,
          bookmarks: updatedList,
        });
      }

      return jsonResponse(request, env, 404, {
        error: "not_found",
        message: "接口不存在",
      });
    },

    async scheduled(_controller, env, ctx) {
      if (!env?.RADAR_KV) return;
      const run = syncSnapshot({
        kv: env.RADAR_KV,
        fetchFn,
        nowMs: nowFn(),
        force: false,
      });
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(run);
      } else {
        await run;
      }
    },
  };
}

export default createWorkerHandler();
