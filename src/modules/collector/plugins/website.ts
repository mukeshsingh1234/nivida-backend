import { load } from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import { z } from 'zod';

import { classifyResponse, retryAfterMs } from './classifier';
import { HttpSession } from './http';
import type { CollectorPlugin, FetchResult, HealthStatus, PluginSource, RawTender } from './plugin';
import { SiteLimiter } from './site-limiter';

/**
 * A field selector: "css" reads the element's text, "css@attr" reads an attribute,
 * "@attr" reads an attribute of the row itself. Selectors are relative to the row.
 */
const selector = z.string().trim().min(1);

/** settings of a website source (collector.md, Website plugin settings). */
export const websiteSettingsSchema = z.object({
  /** The tender list page: a path on base_url, or a full URL. */
  list_path: z.string().trim().min(1).default('/'),
  /** Must be on the page for the run to count as ok; missing means layout_changed. */
  table_selector: selector,
  /** Rows inside the table; rows without an external id or title (headers) are skipped. */
  row_selector: selector,
  fields: z.object({
    external_id: selector,
    title: selector,
    organisation: selector,
    closing_at: selector.optional(),
    detail_url: selector.optional(),
    document_urls: selector.optional(),
  }),
  /** Link to the next list page, for example "a#linkNext@href". */
  next_page_selector: selector.optional(),
  pages: z.number().int().min(1).max(20).default(1),
});

export type WebsiteSettings = z.infer<typeof websiteSettingsSchema>;

export type WebsitePluginOptions = {
  timeoutMs?: number;
  /** Shared by all plugins, so sources on one portal share its rate. Own limiter by default. */
  limiter?: SiteLimiter;
  now?: () => Date;
};

const clean = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Reads one field selector inside a row. */
function read($: CheerioAPI, row: ReturnType<CheerioAPI>, spec: string): string[] {
  const at = spec.lastIndexOf('@');
  const css = at >= 0 ? spec.slice(0, at).trim() : spec;
  const attr = at >= 0 ? spec.slice(at + 1).trim() : undefined;
  const nodes = css ? row.find(css) : row;
  return nodes
    .toArray()
    .map((node) => (attr ? ($(node).attr(attr) ?? '') : $(node).text()))
    .map(clean)
    .filter((value) => value.length > 0);
}

function absolute(url: string, base: string): string | null {
  try {
    return new URL(url, base).toString();
  } catch {
    return null;
  }
}

function parseRows($: CheerioAPI, settings: WebsiteSettings, pageUrl: string): RawTender[] {
  const { fields } = settings;
  const tenders: RawTender[] = [];
  $(settings.table_selector)
    .find(settings.row_selector)
    .each((_i, node) => {
      const row = $(node);
      const externalId = read($, row, fields.external_id)[0];
      const title = read($, row, fields.title)[0];
      if (!externalId || !title) return;
      const link = fields.detail_url ? read($, row, fields.detail_url)[0] : undefined;
      tenders.push({
        externalId,
        title,
        organisation: read($, row, fields.organisation)[0] ?? '',
        closingAt: fields.closing_at ? (read($, row, fields.closing_at)[0] ?? null) : null,
        detailUrl: link ? absolute(link, pageUrl) : null,
        documentUrls: fields.document_urls
          ? read($, row, fields.document_urls)
              .map((url) => absolute(url, pageUrl))
              .filter((url): url is string => url !== null)
          : [],
      });
    });
  return tenders;
}

/**
 * WebsiteCollector: HTML list pages read with CSS selectors from the source's settings
 * (collector.md, Plugin Interface). Every request goes through the site limiter, cookies are kept
 * for the run. If any page is not ok, the run takes that page's status and publishes nothing.
 */
export function createWebsitePlugin(options: WebsitePluginOptions = {}): CollectorPlugin {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const limiter = options.limiter ?? new SiteLimiter();
  const now = options.now ?? (() => new Date());

  async function fetchList(source: PluginSource): Promise<FetchResult> {
    const parsed = websiteSettingsSchema.safeParse(source.settings);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return {
        status: 'layout_changed',
        tenders: [],
        error:
          `settings are not valid: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim(),
      };
    }
    const settings = parsed.data;
    const session = new HttpSession({ timeoutMs });
    const seen = new Set<string>();
    const tenders: RawTender[] = [];
    let url: string | null = absolute(settings.list_path, source.baseUrl);
    let referer: string | undefined;
    let lastStatus: number | undefined;

    for (let page = 1; url && page <= settings.pages; page += 1) {
      const pageUrl: string = url;
      const slot = await limiter.run(pageUrl, () => session.get(pageUrl, referer));
      if (!slot.sent) {
        return slot.reason === 'on_hold'
          ? {
              status: 'rate_limited',
              tenders: [],
              retryAfterMs: slot.retryAfterMs,
              error: `page ${page}: site is on hold after a rate limit, no request sent`,
            }
          : { status: 'error', tenders: [], error: `page ${page}: stopped by shutdown` };
      }
      const response = slot.value;
      if (!response.ok) {
        return { status: 'error', tenders: [], error: `page ${page}: ${response.error}` };
      }
      lastStatus = response.status;
      const $ = load(response.body);
      const tableFound = $(settings.table_selector).length > 0;
      const status = classifyResponse({
        httpStatus: response.status,
        body: response.body,
        tableFound,
      });
      if (status !== 'ok') {
        const wait = retryAfterMs(response.retryAfter, now());
        if (status === 'rate_limited') limiter.rateLimited(pageUrl, wait);
        return {
          status,
          tenders: [],
          httpStatus: response.status,
          ...(wait !== undefined ? { retryAfterMs: wait } : {}),
          error: `page ${page}: ${status} (HTTP ${response.status})`,
        };
      }
      limiter.succeeded(pageUrl);
      for (const tender of parseRows($, settings, response.url)) {
        if (seen.has(tender.externalId)) continue;
        seen.add(tender.externalId);
        tenders.push(tender);
      }
      referer = response.url;
      const next = settings.next_page_selector
        ? read($, $.root(), settings.next_page_selector)[0]
        : undefined;
      url = next ? absolute(next, response.url) : null;
    }
    return {
      status: 'ok',
      tenders,
      ...(lastStatus !== undefined ? { httpStatus: lastStatus } : {}),
    };
  }

  return {
    type: 'website',
    fetch: (source) => fetchList(source),
    async health(source): Promise<HealthStatus> {
      const result = await fetchList({ ...source, settings: { ...source.settings, pages: 1 } });
      if (result.status === 'ok') return 'ok';
      return ['blocked', 'captcha', 'rate_limited'].includes(result.status) ? 'blocked' : 'down';
    },
  };
}
