const DAY_MS = 86_400_000;
/** 08:00 Indian time (UTC+5:30, no summer time) is 02:30 UTC on the same date. */
const DIGEST_AFTER_MIDNIGHT_MS = 2.5 * 60 * 60_000;

/** The last time a digest was due, at or before now. */
export function lastDigestTime(now: Date): Date {
  const days = Math.floor((now.getTime() - DIGEST_AFTER_MIDNIGHT_MS) / DAY_MS);
  return new Date(days * DAY_MS + DIGEST_AFTER_MIDNIGHT_MS);
}

export function nextDigestTime(now: Date): Date {
  return new Date(lastDigestTime(now).getTime() + DAY_MS);
}
