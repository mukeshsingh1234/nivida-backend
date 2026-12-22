import type { ResponseStatus } from '../collector.types';

/** What the classifier looks at for one response (collector.md, Step 1 - Classify every response). */
export type ClassifierInput = {
  /** Undefined when the request failed before a response (timeout, DNS, connection). */
  httpStatus?: number;
  body: string;
  /** Whether the page has the tender table the source's settings expect. */
  tableFound: boolean;
};

const RATE_LIMIT_TEXT = /too many requests|rate limit(ed)? exceeded/i;
const BLOCKED_TEXT = /access denied|request (was )?(blocked|rejected)|forbidden/i;
const JS_TEXT =
  /checking your browser|enable javascript|javascript (is )?required|please wait while we verify/i;
const CAPTCHA_MARKUP = /<(input|img|div)[^>]+(id|name|class|src)=["'][^"']*captcha/i;

/**
 * Gives a response exactly one status. A page with the expected table is ok, even if it also
 * shows a CAPTCHA login box elsewhere, which many Indian portals do on every page.
 */
export function classifyResponse({
  httpStatus,
  body,
  tableFound,
}: ClassifierInput): ResponseStatus {
  if (httpStatus === undefined) return 'error';
  if (httpStatus === 429) return 'rate_limited';
  if (httpStatus >= 500) return 'error';
  if (httpStatus === 403) return 'blocked';
  if (httpStatus === 200 && tableFound) return 'ok';
  if (RATE_LIMIT_TEXT.test(body)) return 'rate_limited';
  if (CAPTCHA_MARKUP.test(body)) return 'captcha';
  if (JS_TEXT.test(body)) return 'js_required';
  if (BLOCKED_TEXT.test(body)) return 'blocked';
  if (httpStatus === 200) return 'layout_changed';
  // Other 4xx (404, 410, ...): the configured page is gone, so the selectors or URL need a fix.
  return 'layout_changed';
}

/** Retry-After in ms, from seconds or an HTTP date. Undefined when missing or unreadable. */
export function retryAfterMs(header: string | null, now: Date): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now.getTime());
}
