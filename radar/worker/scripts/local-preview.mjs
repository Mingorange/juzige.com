#!/usr/bin/env node
/**
 * Zero-dependency local preview server for manual/automated visual verification.
 * Serves `radar/index.html`, `/favicon.svg`, and mounts the real Worker handler at `/api/*`
 * against an in-memory mock KV seeded with 2 synthetic snapshot dates so 榜单/异动/选题库
 * can all be inspected locally without touching Cloudflare or committing real data.
 *
 * Usage:
 *   node radar/worker/scripts/local-preview.mjs [--port 8788]
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bytesToHex, deriveAccessCodeHash } from "../src/auth.mjs";
import { computeScore } from "../src/score.mjs";
import { KV_KEYS } from "../src/storage.mjs";
import { createWorkerHandler } from "../src/worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

const portArgIdx = process.argv.indexOf("--port");
const port = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : 8788;

class MemoryKV {
  constructor() {
    this.store = new Map();
  }
  async get(key, type) {
    const val = this.store.get(key);
    if (val === undefined) return null;
    if (type === "json") return JSON.parse(val);
    return val;
  }
  async put(key, value) {
    this.store.set(key, String(value));
  }
  async delete(key) {
    this.store.delete(key);
  }
}

const nowMs = Date.parse("2026-12-23T02:00:00Z");

function makeSampleArticle(partial, ts = nowMs) {
  const item = {
    channel: "公众号",
    publishTime: "2026/12/20",
    title: "",
    category: "AI",
    reads: 10,
    likes: 2.5,
    shares: 3.0,
    author: "示例作者",
    statTime: "2026-12-23",
    url: "https://example.com/article",
    ...partial,
  };
  item.score = computeScore(item, ts);
  return item;
}

async function seedMockKv(kv) {
  const prevMs = Date.parse("2026-12-22T02:00:00Z");
  const prevArticles = [
    makeSampleArticle({
      channel: "公众号",
      publishTime: "2026/12/15",
      title: "设计师如何用 AI 重构个人作品集与接单流程",
      category: "AI",
      reads: 10,
      likes: 2.1,
      shares: 3.2,
      author: "设计笔记示例",
      statTime: "2026-12-22",
      url: "https://example.com/posts/ai-designer-workflow",
    }, prevMs),
    makeSampleArticle({
      channel: "X",
      publishTime: "2026/12/18",
      title: "一人公司做 AI 工具的真实复盘",
      originTitle: "Lessons from building a solo AI tool",
      category: "科技",
      reads: 4200,
      likes: 3.2,
      shares: 1.8,
      author: "@indie_demo",
      statTime: "2026-12-22",
      url: "https://x.com/indie_demo/status/100001",
    }, prevMs),
    makeSampleArticle({
      channel: "博客",
      publishTime: "2026/11/30",
      title: "写给创作者的长文排版与信息密度指南",
      category: "其他",
      reads: 8,
      likes: 1.4,
      shares: 2.1,
      author: "排版实验室",
      statTime: "2026-12-22",
      url: "https://example.com/posts/editorial-density",
    }, prevMs),
  ].sort((a, b) => b.score - a.score);

  const todayArticles = [
    makeSampleArticle({
      channel: "公众号",
      publishTime: "2026/12/15",
      title: "设计师如何用 AI 重构个人作品集与接单流程",
      category: "AI",
      reads: 10,
      likes: 5.4,
      shares: 7.2,
      author: "设计笔记示例",
      statTime: "2026-12-23",
      url: "https://example.com/posts/ai-designer-workflow",
    }, nowMs),
    makeSampleArticle({
      channel: "X",
      publishTime: "2026/12/22",
      title: "为什么 2027 年个人工作流比大模型参数更值钱",
      originTitle: "Why personal workflows beat model benchmarks in 2027",
      category: "AI",
      reads: 12500,
      likes: 8.6,
      shares: 5.4,
      author: "@workflow_demo",
      statTime: "2026-12-23",
      url: "https://x.com/workflow_demo/status/200002",
    }, nowMs),
    makeSampleArticle({
      channel: "公众号",
      publishTime: "2026/12/21",
      title: "深度复盘：独立创作者如何从零搭建内容选题雷达",
      category: "科技",
      reads: 10,
      likes: 3.8,
      shares: 4.5,
      author: "创作者观察示例",
      statTime: "2026-12-23",
      url: "https://example.com/posts/topic-radar-review",
    }, nowMs),
    makeSampleArticle({
      channel: "X",
      publishTime: "2026/12/18",
      title: "一人公司做 AI 工具的真实复盘",
      originTitle: "Lessons from building a solo AI tool",
      category: "科技",
      reads: 4200,
      likes: 3.2,
      shares: 1.8,
      author: "@indie_demo",
      statTime: "2026-12-23",
      url: "https://x.com/indie_demo/status/100001",
    }, nowMs),
    makeSampleArticle({
      channel: "博客",
      publishTime: "2026/11/30",
      title: "写给创作者的长文排版与信息密度指南",
      category: "其他",
      reads: 8,
      likes: 1.4,
      shares: 2.1,
      author: "排版实验室",
      statTime: "2026-12-23",
      url: "https://example.com/posts/editorial-density",
    }, nowMs),
  ].sort((a, b) => b.score - a.score);

  const keywords = [
    { word: "AI", count: 3 },
    { word: "设计师", count: 2 },
    { word: "工作流", count: 2 },
    { word: "复盘", count: 2 },
  ];

  await kv.put(
    KV_KEYS.snapshot("2026-12-22"),
    JSON.stringify({
      schemaVersion: 1,
      date: "2026-12-22",
      fetchedAt: "2026-12-22T02:00:00.000Z",
      stats: { rawCount: 3, validCount: 3, droppedCount: 0, duplicateCount: 0 },
      keywords,
      articles: prevArticles,
    }),
  );

  await kv.put(
    KV_KEYS.snapshot("2026-12-23"),
    JSON.stringify({
      schemaVersion: 1,
      date: "2026-12-23",
      fetchedAt: "2026-12-23T02:00:00.000Z",
      stats: { rawCount: 5, validCount: 5, droppedCount: 0, duplicateCount: 0 },
      keywords,
      articles: todayArticles,
    }),
  );

  await kv.put(KV_KEYS.datesIndex, JSON.stringify(["2026-12-23", "2026-12-22"]));
  await kv.put(
    KV_KEYS.syncMeta,
    JSON.stringify({
      latestDate: "2026-12-23",
      lastCheckedAt: "2026-12-23T02:00:00.000Z",
      lastUpdatedAt: "2026-12-23T02:00:00.000Z",
      lastStatus: "updated",
      lastError: null,
      articleCount: todayArticles.length,
    }),
  );

  await kv.put(
    KV_KEYS.bookmarks,
    JSON.stringify([
      {
        ...todayArticles[0],
        note: "可以结合我上周帮设计团队迁移 AI 视觉工作流的真实踩坑写一期《设计师的AI重开机》。",
        savedAt: "2026-12-23T02:10:00.000Z",
        updatedAt: "2026-12-23T02:10:00.000Z",
      },
    ]),
  );
}

const kv = new MemoryKV();
await seedMockKv(kv);

// Generate an ephemeral local-only preview code at runtime (never hardcoded in source)
const previewCode = process.env.PREVIEW_ACCESS_CODE || `preview-${bytesToHex(crypto.getRandomValues(new Uint8Array(4)))}`;
const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
const hash = await deriveAccessCodeHash(previewCode, salt, 100000);
const tokenSecret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

const env = {
  RADAR_KV: kv,
  ALLOWED_ORIGIN: `http://127.0.0.1:${port}`,
  ACCESS_CODE_SALT: salt,
  ACCESS_CODE_HASH: hash,
  PBKDF2_ITERATIONS: "100000",
  TOKEN_SECRET: tokenSecret,
  TOKEN_VERSION: "1",
  TOKEN_TTL_SECONDS: "604800",
};

const mockFetch = async () => new Response(null, { status: 304 });
const worker = createWorkerHandler({ nowFn: () => nowMs, fetchFn: mockFetch });

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);

  if (reqUrl.pathname === "/radar" || reqUrl.pathname === "/radar/" || reqUrl.pathname === "/radar/index.html") {
    const html = fs.readFileSync(path.join(repoRoot, "radar/index.html"), "utf8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(html);
    return;
  }

  if (reqUrl.pathname === "/favicon.svg") {
    const svg = fs.readFileSync(path.join(repoRoot, "favicon.svg"), "utf8");
    res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" });
    res.end(svg);
    return;
  }

  if (reqUrl.pathname.startsWith("/api/")) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuf = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(", "));
    }
    const fetchReq = new Request(reqUrl.toString(), {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuf,
    });
    const workerRes = await worker.fetch(fetchReq, env);
    const outHeaders = {};
    workerRes.headers.forEach((v, k) => {
      outHeaders[k] = v;
    });
    res.writeHead(workerRes.status, outHeaders);
    const outBuf = Buffer.from(await workerRes.arrayBuffer());
    res.end(outBuf);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not Found (visit /radar/)");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`PREVIEW_URL=http://127.0.0.1:${port}/radar/`);
  console.log(`PREVIEW_CODE=${previewCode}`);
});
