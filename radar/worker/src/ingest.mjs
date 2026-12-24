/**
 * Metadata-only ingestion, strict schema/whitelist validation, deterministic URL
 * deduplication, conditional fetch (ETag / Last-Modified), error preservation,
 * and snapshot-to-snapshot anomaly detection.
 *
 * IMPORTANT: Never fetches article bodies. Only reads structured JSON metadata
 * from aiznb.com/top-articles/data.json and keywords.json.
 */

import {
  ANOMALY,
  COLLECTOR_USER_AGENT,
  FIELD_LIMITS,
  SOURCES,
} from "./config.mjs";
import { computeScore } from "./score.mjs";
import {
  formatDateKeyShanghai,
  getDatesIndex,
  getSnapshot,
  getSyncMeta,
  putSnapshot,
  putSyncMeta,
} from "./storage.mjs";

/**
 * Validates that a URL is strictly http:// or https:// with a valid host.
 */
export function sanitizeHttpUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > FIELD_LIMITS.url) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function sanitizeString(value, maxLen) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function sanitizeNonNegativeNumber(value) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Number(n.toFixed(4));
}

/**
 * Strictly validates and whitelists a single raw article object.
 * Drops all non-whitelisted fields (e.g. body/html/content).
 * Returns null if required fields (title, valid http(s) url) are missing.
 */
export function sanitizeArticle(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const url = sanitizeHttpUrl(raw.url);
  const title = sanitizeString(raw.title, FIELD_LIMITS.title);
  if (!url || !title) {
    return null;
  }

  const publishTime = sanitizeString(raw.publishTime, FIELD_LIMITS.publishTime);
  const statTime = sanitizeString(raw.statTime, FIELD_LIMITS.statTime);
  const originTitle = sanitizeString(raw.originTitle, FIELD_LIMITS.originTitle);

  const clean = {
    channel: sanitizeString(raw.channel, FIELD_LIMITS.channel) || "未知",
    publishTime,
    title,
    category: sanitizeString(raw.category, FIELD_LIMITS.category) || "其他",
    reads: sanitizeNonNegativeNumber(raw.reads),
    likes: sanitizeNonNegativeNumber(raw.likes),
    shares: sanitizeNonNegativeNumber(raw.shares),
    author: sanitizeString(raw.author, FIELD_LIMITS.author) || "未知",
    statTime,
    url,
  };

  if (originTitle) {
    clean.originTitle = originTitle;
  }

  clean.score = computeScore(clean, nowMs);
  return clean;
}

function countPopulatedFields(article) {
  let score = 0;
  if (article.title) score++;
  if (article.originTitle) score++;
  if (article.channel && article.channel !== "未知") score++;
  if (article.category && article.category !== "其他") score++;
  if (article.author && article.author !== "未知") score++;
  if (article.publishTime) score++;
  if (article.statTime) score++;
  if (article.reads > 0) score++;
  if (article.likes > 0) score++;
  if (article.shares > 0) score++;
  return score;
}

function parseStatTimeMs(statTime) {
  if (!statTime) return 0;
  const parsed = Date.parse(statTime);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Deterministic comparator deciding whether `candidate` should replace `existing`
 * when two source records share the same `url`.
 *
 * Priority order:
 * 1. Newer `statTime` (e.g. 2026-11-19 beats 2026-11-06)
 * 2. More populated whitelisted fields (field completeness)
 * 3. Higher total engagement (`reads + likes + shares`)
 * 4. Later appearance in the source array (tie-breaker)
 */
export function shouldReplaceDuplicate(existing, candidate) {
  const existingStat = parseStatTimeMs(existing.statTime);
  const candidateStat = parseStatTimeMs(candidate.statTime);
  if (candidateStat !== existingStat) {
    return candidateStat > existingStat;
  }

  const existingFields = countPopulatedFields(existing);
  const candidateFields = countPopulatedFields(candidate);
  if (candidateFields !== existingFields) {
    return candidateFields > existingFields;
  }

  const existingEng = existing.reads + existing.likes + existing.shares;
  const candidateEng = candidate.reads + candidate.likes + candidate.shares;
  if (candidateEng !== existingEng) {
    return candidateEng > existingEng;
  }

  return true;
}

/**
 * Validates, whitelists, and deduplicates an array of raw articles by URL.
 */
export function normalizeArticles(rawList, nowMs = Date.now()) {
  if (!Array.isArray(rawList)) {
    throw new Error("Invalid articles payload: expected JSON array");
  }

  const byUrl = new Map();
  let droppedCount = 0;
  let duplicateCount = 0;

  const limit = Math.min(rawList.length, FIELD_LIMITS.maxArticles);
  for (let i = 0; i < limit; i++) {
    const clean = sanitizeArticle(rawList[i], nowMs);
    if (!clean) {
      droppedCount++;
      continue;
    }
    const existing = byUrl.get(clean.url);
    if (!existing) {
      byUrl.set(clean.url, clean);
    } else {
      duplicateCount++;
      if (shouldReplaceDuplicate(existing, clean)) {
        byUrl.set(clean.url, clean);
      }
    }
  }

  const articles = [...byUrl.values()].sort(
    (a, b) => b.score - a.score || a.url.localeCompare(b.url),
  );

  return {
    articles,
    stats: {
      rawCount: rawList.length,
      validCount: articles.length,
      droppedCount,
      duplicateCount,
    },
  };
}

/**
 * Strictly validates and whitelists keywords.json payload (`{ words: [{ word, count }] }`).
 */
export function normalizeKeywords(rawPayload) {
  if (!rawPayload || typeof rawPayload !== "object" || !Array.isArray(rawPayload.words)) {
    throw new Error("Invalid keywords payload: expected { words: Array }");
  }
  const seen = new Set();
  const words = [];
  const limit = Math.min(rawPayload.words.length, FIELD_LIMITS.maxKeywords);
  for (let i = 0; i < limit; i++) {
    const entry = rawPayload.words[i];
    if (!entry || typeof entry !== "object") continue;
    const word = sanitizeString(entry.word, FIELD_LIMITS.keyword);
    if (!word || seen.has(word)) continue;
    seen.add(word);
    const count = Math.max(0, Math.floor(Number(entry.count) || 0));
    words.push({ word, count });
  }
  return words;
}

/**
 * Computes anomalies between current snapshot articles and previous snapshot articles.
 * - `new`: URL not present in previous snapshot
 * - `surge`: URL present in both and heat score jumped significantly
 */
export function computeAnomalies(currentArticles, prevArticles) {
  if (!Array.isArray(currentArticles) || !Array.isArray(prevArticles) || prevArticles.length === 0) {
    return {
      hasBaseline: false,
      newItems: [],
      surgeItems: [],
    };
  }

  const prevByUrl = new Map();
  for (const item of prevArticles) {
    if (item && typeof item.url === "string") {
      prevByUrl.set(item.url, item);
    }
  }

  const newItems = [];
  const surgeItems = [];

  for (const item of currentArticles) {
    const prev = prevByUrl.get(item.url);
    if (!prev) {
      newItems.push({
        type: "new",
        url: item.url,
        title: item.title,
        originTitle: item.originTitle || "",
        author: item.author,
        channel: item.channel,
        category: item.category,
        publishTime: item.publishTime,
        reads: item.reads,
        likes: item.likes,
        shares: item.shares,
        score: item.score,
      });
      continue;
    }

    const prevScore = Number(prev.score) || 0;
    const delta = Number((item.score - prevScore).toFixed(4));
    const relRatio = prevScore > 0 ? delta / prevScore : 0;
    const isSurge =
      delta >= ANOMALY.scoreSurgeAbsMin ||
      (delta >= ANOMALY.scoreSurgeRelAbsFloor && relRatio >= ANOMALY.scoreSurgeRelRatio);

    if (isSurge) {
      surgeItems.push({
        type: "surge",
        url: item.url,
        title: item.title,
        originTitle: item.originTitle || "",
        author: item.author,
        channel: item.channel,
        category: item.category,
        publishTime: item.publishTime,
        reads: item.reads,
        likes: item.likes,
        shares: item.shares,
        prevScore,
        score: item.score,
        scoreDelta: delta,
        readsDelta: Number((item.reads - (Number(prev.reads) || 0)).toFixed(4)),
        likesDelta: Number((item.likes - (Number(prev.likes) || 0)).toFixed(4)),
        sharesDelta: Number((item.shares - (Number(prev.shares) || 0)).toFixed(4)),
      });
    }
  }

  newItems.sort((a, b) => b.score - a.score);
  surgeItems.sort((a, b) => b.scoreDelta - a.scoreDelta || b.score - a.score);

  return {
    hasBaseline: true,
    newItems,
    surgeItems,
  };
}

function buildConditionalHeaders(etag, lastModified, force = false) {
  const headers = {
    "User-Agent": COLLECTOR_USER_AGENT,
    Accept: "application/json",
  };
  if (!force) {
    if (etag) headers["If-None-Match"] = etag;
    if (lastModified) headers["If-Modified-Since"] = lastModified;
  }
  return headers;
}

/**
 * Executes a full metadata sync from aiznb.com into KV.
 * - Sends honest UA + If-None-Match / If-Modified-Since
 * - On 304 Not Modified: does NOT rewrite snapshot KV entry; only updates sync metadata
 * - On failure: preserves previous snapshot in KV and records error details in meta:sync
 */
export async function syncSnapshot({
  kv,
  fetchFn = fetch,
  nowMs = Date.now(),
  force = false,
  articlesUrl = SOURCES.articlesUrl,
  keywordsUrl = SOURCES.keywordsUrl,
}) {
  const checkedAt = new Date(nowMs).toISOString();
  const todayDate = formatDateKeyShanghai(nowMs);
  const prevMeta = (await getSyncMeta(kv)) || {};
  const existingDates = await getDatesIndex(kv);
  const prevLatestDate = prevMeta.latestDate || existingDates[0] || null;
  const prevSnapshot = prevLatestDate ? await getSnapshot(kv, prevLatestDate) : null;

  try {
    const articleHeaders = buildConditionalHeaders(
      prevMeta.articlesEtag,
      prevMeta.articlesLastModified,
      force || !prevSnapshot,
    );

    const articlesRes = await fetchFn(articlesUrl, {
      method: "GET",
      headers: articleHeaders,
    });

    if (articlesRes.status === 304 && prevSnapshot) {
      const updatedMeta = {
        ...prevMeta,
        latestDate: prevLatestDate,
        lastCheckedAt: checkedAt,
        lastStatus: "not_modified",
        lastError: null,
      };
      await putSyncMeta(kv, updatedMeta);
      return {
        status: "not_modified",
        date: prevLatestDate,
        wroteSnapshot: false,
        checkedAt,
        articleCount: prevSnapshot.articles?.length || 0,
      };
    }

    if (!articlesRes.ok) {
      throw new Error(`Articles fetch failed with HTTP ${articlesRes.status}`);
    }

    const rawArticles = await articlesRes.json();
    const { articles, stats } = normalizeArticles(rawArticles, nowMs);
    if (articles.length === 0) {
      throw new Error("Articles payload yielded zero valid items after schema validation");
    }

    // Fetch keywords conditionally; non-fatal fallback to previous snapshot keywords on error
    let keywords = Array.isArray(prevSnapshot?.keywords) ? prevSnapshot.keywords : [];
    let keywordsEtag = prevMeta.keywordsEtag || null;
    let keywordsLastModified = prevMeta.keywordsLastModified || null;
    let keywordsWarning = null;

    try {
      const kwHeaders = buildConditionalHeaders(
        prevMeta.keywordsEtag,
        prevMeta.keywordsLastModified,
        force || keywords.length === 0,
      );
      const kwRes = await fetchFn(keywordsUrl, {
        method: "GET",
        headers: kwHeaders,
      });
      if (kwRes.status === 200) {
        const rawKw = await kwRes.json();
        keywords = normalizeKeywords(rawKw);
        keywordsEtag = kwRes.headers.get("etag") || keywordsEtag;
        keywordsLastModified = kwRes.headers.get("last-modified") || keywordsLastModified;
      } else if (kwRes.status !== 304) {
        keywordsWarning = `Keywords fetch HTTP ${kwRes.status}`;
      }
    } catch (kwErr) {
      keywordsWarning = kwErr instanceof Error ? kwErr.message : String(kwErr);
    }

    const articlesEtag = articlesRes.headers.get("etag") || null;
    const articlesLastModified = articlesRes.headers.get("last-modified") || null;

    const snapshot = {
      schemaVersion: 1,
      date: todayDate,
      fetchedAt: checkedAt,
      source: {
        articlesUrl,
        keywordsUrl,
        etag: articlesEtag,
        lastModified: articlesLastModified,
      },
      stats,
      keywords,
      articles,
    };

    await putSnapshot(kv, todayDate, snapshot);

    const nextMeta = {
      latestDate: todayDate,
      lastCheckedAt: checkedAt,
      lastUpdatedAt: checkedAt,
      lastStatus: "updated",
      lastError: null,
      keywordsWarning,
      articlesEtag,
      articlesLastModified,
      keywordsEtag,
      keywordsLastModified,
      articleCount: articles.length,
    };
    await putSyncMeta(kv, nextMeta);

    return {
      status: "updated",
      date: todayDate,
      wroteSnapshot: true,
      checkedAt,
      articleCount: articles.length,
      stats,
      keywordsWarning,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errorMeta = {
      ...prevMeta,
      latestDate: prevLatestDate,
      lastCheckedAt: checkedAt,
      lastStatus: "error_preserved",
      lastError: {
        at: checkedAt,
        message: message.slice(0, 300),
      },
    };
    await putSyncMeta(kv, errorMeta);
    return {
      status: "error_preserved",
      date: prevLatestDate,
      wroteSnapshot: false,
      checkedAt,
      error: message,
    };
  }
}
