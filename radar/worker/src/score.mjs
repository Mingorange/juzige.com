/**
 * Exact replication of the heat-score formulas from https://aiznb.com/top-articles/
 *
 * Units (matching source page headers):
 * - reads:  阅读(万)
 * - likes:  点赞(万)
 * - shares: 转发(万)
 *
 * Time decay:
 * - MIN_TIMESTAMP = Date.parse("2010/01/01")
 * - diff = nowMs - (Date.parse(publishTime) || 0)
 * - pi = 1 - (diff / (nowMs - MIN_TIMESTAMP))^2
 * - if pi <= 0.1 -> return 0.1; else return pi * pi
 *
 * Default platform score (e.g. 公众号, 博客):
 * - res = Math.round((reads + likes * 3 + shares * 5) * 100) / 500
 * - if res < 0.1 -> return 0.1; else return res * timeDiff
 *
 * X platform score (channel === "X"):
 * - read = reads > 10000 ? 10000 : reads
 * - res = Math.round((Math.sqrt(read / 2) / 2 + likes + shares * 4) * 100) / 500
 * - if res < 0.1 -> return 0.1; else return res * timeDiff
 */

export const MIN_TIMESTAMP = Date.parse("2010/01/01");

/**
 * Computes the quadratic time-decay multiplier with 0.1 floor.
 * Matches source `calcTimeDiff(publishTime)`.
 */
export function calcTimeDiff(publishTime, nowMs = Date.now()) {
  const span = nowMs - MIN_TIMESTAMP;
  if (!Number.isFinite(span) || span <= 0) {
    return 0.1;
  }
  const publishedMs = Date.parse(publishTime) || 0;
  const diff = nowMs - publishedMs;
  const pi = 1 - Math.pow(diff / span, 2);
  if (!Number.isFinite(pi) || pi <= 0.1) {
    return 0.1;
  }
  return pi * pi;
}

/**
 * Default heat score formula for non-X channels (公众号, 博客, etc.).
 * Matches source `defaultScore(a)`.
 */
export function defaultScore(article, nowMs = Date.now()) {
  const timeDiff = calcTimeDiff(article?.publishTime, nowMs);
  const reads = Number(article?.reads) || 0;
  const likes = Number(article?.likes) || 0;
  const shares = Number(article?.shares) || 0;
  const res = Math.round((reads + likes * 3 + shares * 5) * 100) / 500;
  if (res < 0.1) {
    return 0.1;
  }
  return res * timeDiff;
}

/**
 * X (Twitter) heat score formula with reads capped at 10,000 (万).
 * Matches source `xScore(a)`.
 */
export function xScore(article, nowMs = Date.now()) {
  const timeDiff = calcTimeDiff(article?.publishTime, nowMs);
  const rawReads = Math.max(0, Number(article?.reads) || 0);
  const read = rawReads > 10000 ? 10000 : rawReads;
  const likes = Number(article?.likes) || 0;
  const shares = Number(article?.shares) || 0;
  const res =
    Math.round((Math.sqrt(read / 2) / 2 + likes + shares * 4) * 100) / 500;
  if (res < 0.1) {
    return 0.1;
  }
  return res * timeDiff;
}

const SCORE_BY_PLATFORM = Object.freeze({
  X: xScore,
});

/**
 * Computes heat score dispatched by article.channel.
 * Matches source `score(a)`.
 */
export function computeScore(article, nowMs = Date.now()) {
  const fn = SCORE_BY_PLATFORM[article?.channel] || defaultScore;
  const raw = fn(article, nowMs);
  return Number.isFinite(raw) ? Number(raw.toFixed(6)) : 0.1;
}
