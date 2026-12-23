/**
 * Radar Worker configuration & whitelist constants.
 * Pure JS module with zero external dependencies (Cloudflare Workers + Node 22 compatible).
 */

export const SOURCES = Object.freeze({
  articlesUrl: "https://aiznb.com/top-articles/data.json",
  keywordsUrl: "https://aiznb.com/top-articles/keywords.json",
});

/** Honest User-Agent identifying the collector. Never spoofs browser UAs. */
export const COLLECTOR_USER_AGENT =
  "JuzigeRadarBot/1.0 (+https://juzige.com/radar/; daily metadata snapshot)";

/** Strict default CORS allowed origin. Never wildcard. */
export const DEFAULT_ALLOWED_ORIGIN = "https://juzige.com";

/** Whitelisted fields accepted from aiznb.com/top-articles/data.json (metadata only, never article body). */
export const ARTICLE_ALLOWED_FIELDS = Object.freeze([
  "channel",
  "publishTime",
  "title",
  "originTitle",
  "category",
  "reads",
  "likes",
  "shares",
  "author",
  "statTime",
  "url",
]);

/** Security defaults */
export const SECURITY = Object.freeze({
  minPbkdf2Iterations: 100000,
  defaultPbkdf2Iterations: 120000,
  tokenTtlSeconds: 7 * 24 * 60 * 60, // 7 days
  rateLimitMaxAttempts: 5,
  rateLimitWindowSeconds: 15 * 60, // 15 minutes
});

/** Anomaly thresholds between consecutive snapshots */
export const ANOMALY = Object.freeze({
  scoreSurgeAbsMin: 0.5,
  scoreSurgeRelAbsFloor: 0.2,
  scoreSurgeRelRatio: 0.15,
});

/** Maximum snapshots retained in date index */
export const MAX_SNAPSHOT_DATES = 90;

/** Max lengths for defensive field sanitization */
export const FIELD_LIMITS = Object.freeze({
  title: 300,
  originTitle: 300,
  channel: 40,
  category: 40,
  author: 120,
  publishTime: 32,
  statTime: 32,
  url: 1024,
  keyword: 64,
  bookmarkNote: 2000,
  maxArticles: 5000,
  maxKeywords: 500,
  maxBookmarks: 500,
});
