import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  bytesToHex,
  deriveAccessCodeHash,
  issueSessionToken,
  timingSafeEqualBytes,
  verifyAccessCode,
  verifySessionToken,
} from "../src/auth.mjs";
import { COLLECTOR_USER_AGENT } from "../src/config.mjs";
import {
  computeAnomalies,
  normalizeArticles,
  normalizeKeywords,
  sanitizeArticle,
  syncSnapshot,
} from "../src/ingest.mjs";
import {
  calcTimeDiff,
  computeScore,
  defaultScore,
  MIN_TIMESTAMP,
  xScore,
} from "../src/score.mjs";
import { KV_KEYS } from "../src/storage.mjs";
import { createWorkerHandler } from "../src/worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

class SpyKV {
  constructor() {
    this.store = new Map();
    this.puts = [];
  }
  async get(key, type) {
    const val = this.store.get(key);
    if (val === undefined) return null;
    return type === "json" ? JSON.parse(val) : val;
  }
  async put(key, value, options) {
    this.puts.push({ key, options });
    this.store.set(key, String(value));
  }
  async delete(key) {
    this.store.delete(key);
  }
}

async function createTestEnv(kv, overrides = {}) {
  const code = "test-only-access-code-9876";
  const salt = "0123456789abcdef0123456789abcdef";
  const hash = await deriveAccessCodeHash(code, salt, 100000);
  const env = {
    RADAR_KV: kv,
    ALLOWED_ORIGIN: "https://juzige.com",
    ACCESS_CODE_SALT: salt,
    ACCESS_CODE_HASH: hash,
    PBKDF2_ITERATIONS: "100000",
    TOKEN_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    TOKEN_VERSION: "1",
    TOKEN_TTL_SECONDS: String(7 * 24 * 60 * 60),
    RATE_LIMIT_MAX_ATTEMPTS: "5",
    RATE_LIMIT_WINDOW_SECONDS: "900",
    ...overrides,
  };
  return { env, code };
}

test("schema & whitelist: strips unknown/body fields and rejects non-http(s) URLs", () => {
  const nowMs = Date.parse("2026-12-23T00:00:00Z");
  const dirty = {
    channel: "公众号",
    publishTime: "2026/12/01",
    title: "有效标题",
    originTitle: "",
    category: "AI",
    reads: 10,
    likes: 2.5,
    shares: 3.1,
    author: "测试作者",
    statTime: "2026-12-20",
    url: "https://mp.weixin.qq.com/s/valid123",
    body: "<p>不应该被采集的正文</p>",
    html: "<h1>raw</h1>",
    injectedField: "drop-me",
  };

  const clean = sanitizeArticle(dirty, nowMs);
  assert.ok(clean);
  assert.equal("body" in clean, false);
  assert.equal("html" in clean, false);
  assert.equal("injectedField" in clean, false);
  assert.equal(clean.url, "https://mp.weixin.qq.com/s/valid123");
  assert.equal(clean.reads, 10);

  // Reject javascript:, data:, typo hhttps://, missing title
  assert.equal(sanitizeArticle({ ...dirty, url: "javascript:alert(1)" }, nowMs), null);
  assert.equal(sanitizeArticle({ ...dirty, url: "data:text/html,hi" }, nowMs), null);
  assert.equal(
    sanitizeArticle({ ...dirty, url: "hhttps://x.com/addyosmani/status/1" }, nowMs),
    null,
  );
  assert.equal(sanitizeArticle({ ...dirty, title: "   " }, nowMs), null);

  // Keywords whitelist
  const kws = normalizeKeywords({
    words: [
      { word: "AI", count: 12, extra: "drop" },
      { word: "AI", count: 99 }, // duplicate dropped
      { word: "", count: 5 },
    ],
  });
  assert.deepEqual(kws, [{ word: "AI", count: 12 }]);
  assert.throws(() => normalizeKeywords({ notWords: [] }));
});

test("deduplication: URL-keyed dedup picks newer statTime deterministically", () => {
  const nowMs = Date.parse("2026-12-23T00:00:00Z");
  const newerRecord = {
    channel: "公众号",
    publishTime: "2026/10/20",
    title: "标题（更新版）",
    category: "健康",
    reads: 10,
    likes: 0.8,
    shares: 4.2,
    author: "好奇博士",
    statTime: "2026-11-19",
    url: "https://mp.weixin.qq.com/s/dup-case",
  };
  const olderRecord = {
    channel: "公众号",
    publishTime: "2026/10/20",
    title: "标题（旧版）",
    category: "健康",
    reads: 10,
    likes: 0.77,
    shares: 3.9,
    author: "好奇博士",
    statTime: "2026-11-06",
    url: "https://mp.weixin.qq.com/s/dup-case",
  };

  // Both orders must deterministically keep newer statTime
  const res1 = normalizeArticles([newerRecord, olderRecord], nowMs);
  assert.equal(res1.articles.length, 1);
  assert.equal(res1.stats.duplicateCount, 1);
  assert.equal(res1.articles[0].statTime, "2026-11-19");
  assert.equal(res1.articles[0].title, "标题（更新版）");

  const res2 = normalizeArticles([olderRecord, newerRecord], nowMs);
  assert.equal(res2.articles.length, 1);
  assert.equal(res2.articles[0].statTime, "2026-11-19");

  // Same statTime: higher completeness wins
  const sparse = { ...olderRecord, originTitle: "", statTime: "2026-11-19" };
  const rich = { ...olderRecord, originTitle: "English Title", statTime: "2026-11-19" };
  const res3 = normalizeArticles([rich, sparse], nowMs);
  assert.equal(res3.articles[0].originTitle, "English Title");
});

test("score formulas: matches aiznb defaultScore, xScore, time decay (min=2010/01/01), and 0.1 floor", () => {
  const nowMs = Date.parse("2026-12-23T00:00:00Z");

  // Verify MIN_TIMESTAMP = Date.parse("2010/01/01")
  assert.equal(MIN_TIMESTAMP, Date.parse("2010/01/01"));

  // Default score for 公众号
  const wx = {
    channel: "公众号",
    publishTime: "2026/11/27",
    reads: 10,
    likes: 7.7,
    shares: 10,
  };
  const expectedDiffWx = calcTimeDiff(wx.publishTime, nowMs);
  const expectedResWx = Math.round((10 + 7.7 * 3 + 10 * 5) * 100) / 500;
  assert.equal(defaultScore(wx, nowMs), expectedResWx * expectedDiffWx);
  assert.equal(
    computeScore(wx, nowMs),
    Number((expectedResWx * expectedDiffWx).toFixed(6)),
  );

  // X score caps reads at 10000
  const xHigh = {
    channel: "X",
    publishTime: "2026/01/13",
    reads: 52000,
    likes: 55,
    shares: 11,
  };
  const xCapped = { ...xHigh, reads: 10000 };
  assert.equal(xScore(xHigh, nowMs), xScore(xCapped, nowMs));
  const expectedResX = Math.round((Math.sqrt(10000 / 2) / 2 + 55 + 11 * 4) * 100) / 500;
  assert.equal(xScore(xHigh, nowMs), expectedResX * calcTimeDiff(xHigh.publishTime, nowMs));

  // Time decay floor 0.1 for very old articles (before 2010/01/01)
  assert.equal(calcTimeDiff("2009/01/01", nowMs), 0.1);

  // Score floor 0.1 when res < 0.1
  const tiny = { channel: "公众号", publishTime: "2026/12/20", reads: 0, likes: 0, shares: 0 };
  assert.equal(defaultScore(tiny, nowMs), 0.1);
  assert.equal(xScore({ ...tiny, channel: "X" }, nowMs), 0.1);
});

test("ingest 304: conditional headers sent and snapshot KV is NOT rewritten on 304", async () => {
  const kv = new SpyKV();
  const calls = [];
  const sampleData = [
    {
      channel: "公众号",
      publishTime: "2026/12/20",
      title: "第一篇文章",
      category: "AI",
      reads: 10,
      likes: 2,
      shares: 3,
      author: "作者A",
      statTime: "2026-12-22",
      url: "https://mp.weixin.qq.com/s/item-1",
    },
  ];
  const sampleKw = { words: [{ word: "AI", count: 5 }] };

  let mode = "first";
  const mockFetch = async (url, init) => {
    calls.push({ url, headers: init?.headers || {} });
    if (mode === "first") {
      if (url.endsWith("data.json")) {
        return new Response(JSON.stringify(sampleData), {
          status: 200,
          headers: {
            ETag: 'W/"etag-v1"',
            "Last-Modified": "Mon, 21 Dec 2026 00:03:08 GMT",
          },
        });
      }
      return new Response(JSON.stringify(sampleKw), {
        status: 200,
        headers: { ETag: 'W/"kw-v1"' },
      });
    }
    return new Response(null, { status: 304 });
  };

  const t1 = Date.parse("2026-12-22T02:00:00Z");
  const first = await syncSnapshot({ kv, fetchFn: mockFetch, nowMs: t1 });
  assert.equal(first.status, "updated");
  assert.equal(first.wroteSnapshot, true);
  assert.equal(calls[0].headers["User-Agent"], COLLECTOR_USER_AGENT);

  const snapshotPutsBefore = kv.puts.filter((p) => p.key.startsWith("snapshot:")).length;
  assert.equal(snapshotPutsBefore, 1);

  // Second sync returns 304 -> must send If-None-Match & If-Modified-Since and NOT rewrite snapshot
  mode = "304";
  const t2 = Date.parse("2026-12-23T02:00:00Z");
  const second = await syncSnapshot({ kv, fetchFn: mockFetch, nowMs: t2 });
  assert.equal(second.status, "not_modified");
  assert.equal(second.wroteSnapshot, false);
  assert.equal(second.date, "2026-12-22");

  const secondCall = calls[calls.length - 1];
  assert.equal(secondCall.headers["If-None-Match"], 'W/"etag-v1"');
  assert.equal(secondCall.headers["If-Modified-Since"], "Mon, 21 Dec 2026 00:03:08 GMT");

  const snapshotPutsAfter = kv.puts.filter((p) => p.key.startsWith("snapshot:")).length;
  assert.equal(snapshotPutsAfter, 1, "304 must not rewrite snapshot KV key");
});

test("ingest failure: preserves previous snapshot and records lastError", async () => {
  const kv = new SpyKV();
  const t1 = Date.parse("2026-12-22T02:00:00Z");
  await syncSnapshot({
    kv,
    nowMs: t1,
    fetchFn: async (url) => {
      if (url.endsWith("data.json")) {
        return new Response(
          JSON.stringify([
            {
              channel: "公众号",
              publishTime: "2026/12/20",
              title: "保底文章",
              category: "AI",
              reads: 10,
              likes: 1,
              shares: 1,
              author: "作者",
              statTime: "2026-12-22",
              url: "https://example.com/keep",
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ words: [] }), { status: 200 });
    },
  });

  const t2 = Date.parse("2026-12-23T02:00:00Z");
  const failed = await syncSnapshot({
    kv,
    nowMs: t2,
    fetchFn: async () => new Response("Upstream Down", { status: 503 }),
  });

  assert.equal(failed.status, "error_preserved");
  assert.equal(failed.date, "2026-12-22");
  const preserved = await kv.get(KV_KEYS.snapshot("2026-12-22"), "json");
  assert.equal(preserved.articles.length, 1);
  assert.equal(preserved.articles[0].title, "保底文章");

  const meta = await kv.get(KV_KEYS.syncMeta, "json");
  assert.equal(meta.lastStatus, "error_preserved");
  assert.match(meta.lastError.message, /HTTP 503/);
});

test("anomalies: detects new entries and score surges", () => {
  const prev = [
    { url: "https://example.com/1", title: "旧文稳定", score: 5.0, reads: 10, likes: 1, shares: 1 },
    { url: "https://example.com/2", title: "旧文暴涨", score: 3.0, reads: 10, likes: 1, shares: 1 },
  ];
  const curr = [
    { url: "https://example.com/1", title: "旧文稳定", score: 5.05, reads: 10, likes: 1, shares: 1 },
    { url: "https://example.com/2", title: "旧文暴涨", score: 4.2, reads: 10, likes: 3, shares: 4 },
    { url: "https://example.com/3", title: "新上榜文章", score: 6.5, reads: 10, likes: 5, shares: 5 },
  ];
  const res = computeAnomalies(curr, prev);
  assert.equal(res.hasBaseline, true);
  assert.equal(res.newItems.length, 1);
  assert.equal(res.newItems[0].url, "https://example.com/3");
  assert.equal(res.surgeItems.length, 1);
  assert.equal(res.surgeItems[0].url, "https://example.com/2");
  assert.equal(res.surgeItems[0].scoreDelta, 1.2);
});

test("auth crypto: PBKDF2 enforces >=100000 iterations and constant-time compare works", async () => {
  await assert.rejects(
    () => deriveAccessCodeHash("secret", "0123456789abcdef", 50000),
    /100000/,
  );
  assert.equal(
    timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])),
    true,
  );
  assert.equal(
    timingSafeEqualBytes(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])),
    false,
  );
  assert.equal(
    timingSafeEqualBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])),
    false,
  );

  const salt = bytesToHex(crypto.randomBytes(16));
  const hash = await deriveAccessCodeHash("my-pass", salt, 100000);
  assert.equal(
    await verifyAccessCode({ code: "my-pass", salt, expectedHashHex: hash, iterations: 100000 }),
    true,
  );
  assert.equal(
    await verifyAccessCode({ code: "wrong", salt, expectedHashHex: hash, iterations: 100000 }),
    false,
  );
});

test("API security: unauthenticated 401, login rate limit 429, token expiry & TOKEN_VERSION revocation", async () => {
  const kv = new SpyKV();
  let nowMs = Date.parse("2026-12-23T00:00:00Z");
  const { env, code } = await createTestEnv(kv);
  const worker = createWorkerHandler({ nowFn: () => nowMs });

  // 1. Unauthenticated requests to all private endpoints return 401 + Cache-Control: no-store
  for (const [method, endpoint] of [
    ["GET", "/api/auth/me"],
    ["GET", "/api/snapshots"],
    ["GET", "/api/snapshots/latest"],
    ["POST", "/api/refresh"],
    ["GET", "/api/bookmarks"],
    ["PUT", "/api/bookmarks"],
    ["DELETE", "/api/bookmarks?url=https://example.com/a"],
  ]) {
    const res = await worker.fetch(
      new Request(`https://radar-api.juzige.com${endpoint}`, {
        method,
        headers: { Origin: "https://juzige.com" },
      }),
      env,
    );
    assert.equal(res.status, 401, `${method} ${endpoint} should require auth`);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://juzige.com");
  }

  // 2. Rate limiting: 4 wrong attempts -> 401, 5th wrong attempt -> 429, subsequent valid attempt still blocked -> 429
  for (let i = 1; i <= 4; i++) {
    const res = await worker.fetch(
      new Request("https://radar-api.juzige.com/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({ code: "wrong-code" }),
      }),
      env,
    );
    assert.equal(res.status, 401);
  }

  const fifth = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify({ code: "wrong-code" }),
    }),
    env,
  );
  assert.equal(fifth.status, 429);
  assert.ok(Number(fifth.headers.get("Retry-After")) > 0);

  // Even correct code is blocked during lockout window
  const blockedValid = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify({ code }),
    }),
    env,
  );
  assert.equal(blockedValid.status, 429);

  // Advance clock past 15-minute window -> login succeeds
  nowMs += 16 * 60 * 1000;
  const loginRes = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify({ code }),
    }),
    env,
  );
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json();
  assert.ok(token);

  // Valid token works on /api/auth/me
  const meOk = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(meOk.status, 200);

  // Tampered token rejected
  const tampered = `${token.slice(0, -2)}aa`;
  const meTampered = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/auth/me", {
      headers: { Authorization: `Bearer ${tampered}` },
    }),
    env,
  );
  assert.equal(meTampered.status, 401);

  // Revocation via TOKEN_VERSION bump immediately invalidates active token
  const envV2 = { ...env, TOKEN_VERSION: "2" };
  const meRevoked = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    }),
    envV2,
  );
  assert.equal(meRevoked.status, 401);
  const revokedBody = await meRevoked.json();
  assert.equal(revokedBody.reason, "revoked_version");

  // Token expiry after 7 days
  nowMs += 8 * 24 * 60 * 60 * 1000;
  const meExpired = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(meExpired.status, 401);
  const expiredBody = await meExpired.json();
  assert.equal(expiredBody.reason, "expired");
});

test("CORS strictness & Bookmarks CRUD with URL validation", async () => {
  const kv = new SpyKV();
  const nowMs = Date.parse("2026-12-23T00:00:00Z");
  const { env } = await createTestEnv(kv);
  const worker = createWorkerHandler({ nowFn: () => nowMs });

  // Preflight allowed origin
  const optOk = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/snapshots", {
      method: "OPTIONS",
      headers: { Origin: "https://juzige.com" },
    }),
    env,
  );
  assert.equal(optOk.status, 204);
  assert.equal(optOk.headers.get("Access-Control-Allow-Origin"), "https://juzige.com");

  // Preflight disallowed origin
  const optBad = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/snapshots", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    }),
    env,
  );
  assert.equal(optBad.status, 403);
  assert.equal(optBad.headers.get("Access-Control-Allow-Origin"), null);

  // Disallowed origin on GET receives no ACAO
  const getBad = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/health", {
      headers: { Origin: "https://evil.example" },
    }),
    env,
  );
  assert.equal(getBad.headers.get("Access-Control-Allow-Origin"), null);

  // Issue valid token for bookmarks CRUD
  const { token } = await issueSessionToken({
    secret: env.TOKEN_SECRET,
    tokenVersion: env.TOKEN_VERSION,
    nowMs,
  });

  // Reject javascript: bookmark URL
  const badBm = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/bookmarks", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url: "javascript:alert(1)", title: "XSS" }),
    }),
    env,
  );
  assert.equal(badBm.status, 400);

  // Save bookmark + note
  const putRes = await worker.fetch(
    new Request("https://radar-api.juzige.com/api/bookmarks", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url: "https://mp.weixin.qq.com/s/topic-1",
        title: "示例选题",
        author: "示例作者",
        channel: "公众号",
        category: "AI",
        score: 8.5,
        note: "加入我的设计复盘经历",
      }),
    }),
    env,
  );
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json();
  assert.equal(putBody.bookmarks.length, 1);
  assert.equal(putBody.bookmarks[0].note, "加入我的设计复盘经历");

  // Delete bookmark
  const delRes = await worker.fetch(
    new Request(
      `https://radar-api.juzige.com/api/bookmarks?url=${encodeURIComponent("https://mp.weixin.qq.com/s/topic-1")}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      },
    ),
    env,
  );
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.removed, true);
  assert.equal(delBody.bookmarks.length, 0);
});

test("radar/index.html static security, CSP hash integrity, and design compliance", () => {
  const htmlPath = path.join(repoRoot, "radar/index.html");
  const html = fs.readFileSync(htmlPath, "utf8");

  // 1. noindex,nofollow
  assert.match(html, /<meta\s+name="robots"\s+content="noindex,nofollow"\s*>/i);

  // 2. Reuses /favicon.svg and NEVER uses #F79343 in HTML/CSS/JS
  assert.match(html, /href="\/favicon\.svg"/);
  assert.match(html, /src="\/favicon\.svg"/);
  assert.equal(/f79343/i.test(html), false, "#F79343 must not appear in radar/index.html");

  // 3. Apple visual tokens (#f5f5f7 background, #1d1d1f primary text)
  assert.match(html, /--bg:\s*#f5f5f7/i);
  assert.match(html, /--ink:\s*#1d1d1f/i);

  // 4. Zero Umami / external trackers, zero inline onclick/style attributes
  assert.equal(/umami/i.test(html), false);
  assert.equal(/\sonclick=/i.test(html), false);
  assert.equal(/\sstyle="/i.test(html), false);

  // 5. Strict CSP with exact matching SHA-256 hashes for both <style> and <script>
  const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(cspMatch, "Missing CSP meta tag");
  const csp = cspMatch[1];
  assert.equal(csp.includes("unsafe-inline"), false, "CSP must not use unsafe-inline");
  assert.equal(csp.includes("unsafe-eval"), false, "CSP must not use unsafe-eval");

  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(styleMatch && scriptMatch);

  const expectedStyleHash = crypto
    .createHash("sha256")
    .update(styleMatch[1], "utf8")
    .digest("base64");
  const expectedScriptHash = crypto
    .createHash("sha256")
    .update(scriptMatch[1], "utf8")
    .digest("base64");

  assert.ok(
    csp.includes(`style-src 'sha256-${expectedStyleHash}'`),
    "CSP style-src hash must match <style> block exactly",
  );
  assert.ok(
    csp.includes(`script-src 'sha256-${expectedScriptHash}'`),
    "CSP script-src hash must match <script> block exactly",
  );

  // 6. Mandatory Original Draft Card reminders present
  assert.ok(html.includes("借话题不搬内容"));
  assert.ok(html.includes("加入橘子哥真实经历"));
  assert.ok(html.includes("灵感来源："));

  // 7. No hardcoded source data, secret material, or unapproved DNS subdomain
  assert.equal(/aiznb\.com/i.test(html), false, "Frontend must not call aiznb.com directly");
  assert.equal(/ACCESS_CODE_HASH|TOKEN_SECRET/i.test(html), false);
  assert.equal(/radar-api\.juzige\.com/i.test(html), false, "Must not hardcode unconfigured DNS subdomain");

  // 8. Configurable workers.dev placeholder synced across meta, CSP connect-src, and wrangler.toml.example
  const expectedPlaceholder = "https://juzige-radar.<account>.workers.dev";
  assert.ok(
    html.includes(`<meta name="radar-api-base" content="${expectedPlaceholder}">`),
    "radar-api-base meta must use workers.dev placeholder",
  );
  assert.ok(
    csp.includes(`connect-src 'self' ${expectedPlaceholder}`),
    "CSP connect-src must sync with radar-api-base placeholder",
  );
  assert.ok(html.includes("尚未配置 API 地址"), "Frontend must gently warn when placeholder is unreplaced");

  const wranglerExample = fs.readFileSync(
    path.join(repoRoot, "radar/worker/wrangler.toml.example"),
    "utf8",
  );
  assert.match(wranglerExample, /^workers_dev\s*=\s*true/m);
  assert.ok(wranglerExample.includes(`WORKER_ORIGIN = "${expectedPlaceholder}"`));
});
