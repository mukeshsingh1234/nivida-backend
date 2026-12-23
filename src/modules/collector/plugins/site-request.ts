import { retryAfterMs } from '../../../shared/http/retry-after';
import type { SiteLimiter } from '../../../shared/http/site-limiter';
import { classifyResponse } from './classifier';
import type { PageResponse } from './http';
import type { FetchResult } from './plugin';

export type SiteRequest = {
  limiter: SiteLimiter;
  url: string;
  /** Names the request in errors shown to admins, for example "page 2". */
  label: string;
  send: () => Promise<PageResponse>;
  /** Whether the body has what the source's settings expect (table, list, token). */
  isExpected: (body: string) => boolean;
  now: () => Date;
};

export type SiteResponse =
  | { ok: true; response: Extract<PageResponse, { ok: true }> }
  /** The run ends with this result. */
  | { ok: false; result: FetchResult };

/** One request through the site limiter, classified. The limiter learns from the answer. */
export async function requestSite(request: SiteRequest): Promise<SiteResponse> {
  const { limiter, url, label } = request;
  const fail = (result: Omit<FetchResult, 'tenders'>): SiteResponse => ({
    ok: false,
    result: { ...result, tenders: [] },
  });

  const slot = await limiter.run(url, request.send);
  if (!slot.sent) {
    return slot.reason === 'on_hold'
      ? fail({
          status: 'rate_limited',
          retryAfterMs: slot.retryAfterMs,
          error: `${label}: site is on hold after a rate limit, no request sent`,
        })
      : fail({ status: 'error', error: `${label}: stopped by shutdown` });
  }
  const response = slot.value;
  if (!response.ok) return fail({ status: 'error', error: `${label}: ${response.error}` });

  const status = classifyResponse({
    httpStatus: response.status,
    body: response.body,
    tableFound: request.isExpected(response.body),
  });
  if (status !== 'ok') {
    const wait = retryAfterMs(response.retryAfter, request.now());
    if (status === 'rate_limited') limiter.rateLimited(url, wait);
    return fail({
      status,
      httpStatus: response.status,
      ...(wait !== undefined ? { retryAfterMs: wait } : {}),
      error: `${label}: ${status} (HTTP ${response.status})`,
    });
  }
  limiter.succeeded(url);
  return { ok: true, response };
}

/** The result for settings that do not match the plugin's schema; no request is made. */
export function invalidSettings(reason: string): FetchResult {
  return { status: 'layout_changed', tenders: [], error: `settings are not valid: ${reason}` };
}

/** Makes a link absolute. Null when it cannot be read as a URL. */
export function absoluteUrl(url: string, base: string): string | null {
  try {
    return new URL(url, base).toString();
  } catch {
    return null;
  }
}
