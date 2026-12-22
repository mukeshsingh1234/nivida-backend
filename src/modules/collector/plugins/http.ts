/**
 * A browser-like HTTP session for one collection run (collector.md, Step 2 - Look like a normal
 * visitor): normal browser headers, en-IN, cookies kept for the whole run, one request at a time.
 */
export const BROWSER_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-IN,en;q=0.9',
};

export type PageResponse =
  | { ok: true; status: number; body: string; url: string; retryAfter: string | null }
  | { ok: false; error: string };

export type HttpSessionOptions = { timeoutMs: number };

export class HttpSession {
  private readonly cookies = new Map<string, string>();

  constructor(private readonly options: HttpSessionOptions) {}

  /** GET a page. Network errors and timeouts come back as { ok: false }, never thrown. */
  async get(url: string, referer?: string): Promise<PageResponse> {
    const headers: Record<string, string> = { ...BROWSER_HEADERS };
    if (referer) headers.Referer = referer;
    if (this.cookies.size > 0) {
      headers.Cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    }
    try {
      const response = await fetch(url, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      this.keepCookies(response.headers.getSetCookie());
      return {
        ok: true,
        status: response.status,
        body: await response.text(),
        url: response.url || url,
        retryAfter: response.headers.get('retry-after'),
      };
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      const message = error instanceof Error ? error.message : 'request failed';
      return { ok: false, error: cause ? `${message} (${cause})` : message };
    }
  }

  private keepCookies(setCookies: string[]): void {
    for (const line of setCookies) {
      const pair = line.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
}
