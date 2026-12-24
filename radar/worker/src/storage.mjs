/**
 * KV storage layer & key helpers for Radar Worker.
 * Works seamlessly with Cloudflare KVNamespace and in-memory test mocks.
 */

import { FIELD_LIMITS, MAX_SNAPSHOT_DATES } from "./config.mjs";

export const KV_KEYS = Object.freeze({
  syncMeta: "meta:sync",
  datesIndex: "meta:dates",
  bookmarks: "bookmarks:all",
  snapshot: (date) => `snapshot:${date}`,
  rateLimit: (clientHash) => `ratelimit:${clientHash}`,
});

export function isValidDateKey(date) {
  return typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date);
}

/**
 * Returns YYYY-MM-DD in Asia/Shanghai (UTC+8) for daily snapshot bucketing.
 */
export function formatDateKeyShanghai(nowMs = Date.now()) {
  const shanghaiMs = nowMs + 8 * 60 * 60 * 1000;
  const d = new Date(shanghaiMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export async function getSyncMeta(kv) {
  const data = await kv.get(KV_KEYS.syncMeta, "json");
  return data && typeof data === "object" ? data : null;
}

export async function putSyncMeta(kv, meta) {
  await kv.put(KV_KEYS.syncMeta, JSON.stringify(meta));
}

export async function getDatesIndex(kv) {
  const data = await kv.get(KV_KEYS.datesIndex, "json");
  if (!Array.isArray(data)) return [];
  return data.filter(isValidDateKey).sort((a, b) => b.localeCompare(a));
}

export async function recordDateInIndex(kv, date) {
  if (!isValidDateKey(date)) return [];
  const existing = await getDatesIndex(kv);
  const set = new Set([date, ...existing]);
  const sorted = [...set].sort((a, b) => b.localeCompare(a)).slice(0, MAX_SNAPSHOT_DATES);
  await kv.put(KV_KEYS.datesIndex, JSON.stringify(sorted));
  return sorted;
}

export async function getSnapshot(kv, date) {
  if (!isValidDateKey(date)) return null;
  const data = await kv.get(KV_KEYS.snapshot(date), "json");
  return data && typeof data === "object" ? data : null;
}

export async function putSnapshot(kv, date, snapshot) {
  if (!isValidDateKey(date)) {
    throw new Error(`Invalid snapshot date key: ${date}`);
  }
  await kv.put(KV_KEYS.snapshot(date), JSON.stringify(snapshot));
  await recordDateInIndex(kv, date);
}

export async function getBookmarks(kv) {
  const data = await kv.get(KV_KEYS.bookmarks, "json");
  return Array.isArray(data) ? data : [];
}

export async function putBookmarks(kv, bookmarks) {
  const capped = bookmarks.slice(0, FIELD_LIMITS.maxBookmarks);
  await kv.put(KV_KEYS.bookmarks, JSON.stringify(capped));
  return capped;
}
