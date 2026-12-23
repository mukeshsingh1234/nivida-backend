import { z } from 'zod';

import { SiteLimiter } from '../../../shared/http/site-limiter';
import { HttpSession } from './http';
import type { CollectorPlugin, FetchResult, HealthStatus, PluginSource, RawTender } from './plugin';
import { absoluteUrl, invalidSettings, requestSite } from './site-request';

const text = z.string().trim().min(1).max(2000);
/** Keys and array indexes joined by dots, for example "response.docs" or "b_bid_number.0". */
const path = text;
/** A link with {{path}} parts filled from the item, or one link per value of a field. */
const link = z.union([text, z.object({ by: path, values: z.record(z.string(), text) })]);

/** settings of an api_json source (collector.md, api_json Plugin Settings). */
export const apiJsonSettingsSchema = z.object({
  /** The list API: a path on base_url, or a full URL. */
  endpoint: text,
  method: z.enum(['GET', 'POST']).default('GET'),
  /** Query (GET) or form (POST) parameters. {{page}} and {{<session value>}} are filled in. */
  params: z.record(z.string(), z.string().max(2000)).default({}),
  /** Sent instead of the browser user agent, to say openly that this is an automated client. */
  user_agent: z
    .string()
    .regex(/^[\x20-\x7e]{1,200}$/)
    .optional(),
  /** A page opened first for its cookies and for values the API needs, such as a form token. */
  session: z
    .object({
      path: text,
      /** Each value is the text between `before` and `after` on that page. */
      values: z.record(z.string(), z.object({ before: text, after: text })).default({}),
    })
    .optional(),
  /** Where the list is in the answer. If it is not a list there, the response is not ok. */
  items_path: path,
  fields: z.object({
    external_id: path,
    /** With several paths, the first one that is not empty is used. */
    title: z.union([path, z.array(path).min(1)]),
    /** Several paths are joined with ", "; empty ones are left out. */
    organisation: z.union([path, z.array(path).min(1)]),
    closing_at: path.optional(),
    detail_url: link.optional(),
    document_urls: z.array(link).optional(),
  }),
  /** The API marks local (IST) times as UTC: drop the "Z" or offset, keep the clock time. */
  local_times: z.boolean().default(false),
  pages: z.number().int().min(1).max(20).default(1),
});

export type ApiJsonSettings = z.infer<typeof apiJsonSettingsSchema>;

export type ApiJsonPluginOptions = {
  timeoutMs?: number;
  /** Shared by all plugins, so sources on one portal share its rate. Own limiter by default. */
  limiter?: SiteLimiter;
  now?: () => Date;
};

function getPath(value: unknown, dotted: string): unknown {
  return dotted
    .split('.')
    .reduce<unknown>(
      (current, key) =>
        typeof current === 'object' && current !== null && Object.hasOwn(current, key)
          ? (current as Record<string, unknown>)[key]
          : undefined,
      value,
    );
}

/** A text or number field with spaces collapsed; anything else is null. */
function readText(item: unknown, dotted: string): string | null {
  const value = getPath(item, dotted);
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return String(value).replace(/\s+/g, ' ').trim() || null;
}

/** Fills {{name}} parts. Null when a value is missing, so no half-filled link is ever published. */
function fill(template: string, lookup: (name: string) => string | null): string | null {
  let missing = false;
  const filled = template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, name: string) => {
    const value = lookup(name);
    if (value === null) missing = true;
    return value ?? '';
  });
  return missing ? null : filled;
}

function between(body: string, before: string, after: string): string | null {
  const start = body.indexOf(before);
  if (start < 0) return null;
  const end = body.indexOf(after, start + before.length);
  return end < 0 ? null : body.slice(start + before.length, end);
}

/** The list at items_path, or undefined when the body is not JSON or has no list there. */
function parseItems(body: string, itemsPath: string): unknown[] | undefined {
  try {
    const items = getPath(JSON.parse(body), itemsPath);
    return Array.isArray(items) ? (items as unknown[]) : undefined;
  } catch {
    return undefined;
  }
}

function readLink(item: unknown, spec: z.infer<typeof link>, baseUrl: string): string | null {
  const template = typeof spec === 'string' ? spec : spec.values[readText(item, spec.by) ?? ''];
  if (!template) return null;
  const url = fill(template, (name) => {
    const value = readText(item, name);
    return value === null ? null : encodeURIComponent(value);
  });
  return url === null ? null : absoluteUrl(url, baseUrl);
}

function toTender(item: unknown, settings: ApiJsonSettings, baseUrl: string): RawTender | null {
  const { fields } = settings;
  const externalId = readText(item, fields.external_id);
  const title = [fields.title]
    .flat()
    .map((name) => readText(item, name))
    .find((name) => name !== null);
  if (!externalId || !title) return null;
  const closingAt = fields.closing_at ? readText(item, fields.closing_at) : null;
  return {
    externalId,
    title,
    organisation: [fields.organisation]
      .flat()
      .map((name) => readText(item, name))
      .filter((name) => name !== null)
      .join(', '),
    closingAt:
      closingAt && settings.local_times
        ? closingAt.replace(/(T\d{2}:\d{2}.*?)(Z|[+-]\d{2}:?\d{2})$/, '$1')
        : closingAt,
    detailUrl: fields.detail_url ? readLink(item, fields.detail_url, baseUrl) : null,
    documentUrls: (fields.document_urls ?? [])
      .map((spec) => readLink(item, spec, baseUrl))
      .filter((url) => url !== null),
  };
}

/**
 * ApiJsonCollector: JSON list APIs read with paths from the source's settings (collector.md,
 * Plugin Interface). Every request goes through the site limiter. If any page is not ok, the run
 * takes that page's status and publishes nothing.
 */
export function createApiJsonPlugin(options: ApiJsonPluginOptions = {}): CollectorPlugin {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const limiter = options.limiter ?? new SiteLimiter();
  const now = options.now ?? (() => new Date());

  async function fetchList(source: PluginSource): Promise<FetchResult> {
    const parsed = apiJsonSettingsSchema.safeParse(source.settings);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return invalidSettings(`${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
    }
    const settings = parsed.data;
    const url = absoluteUrl(settings.endpoint, source.baseUrl);
    if (!url) return invalidSettings('endpoint is not a URL');
    const sessionNames = Object.keys(settings.session?.values ?? {});
    for (const [name, template] of Object.entries(settings.params)) {
      const known = fill(template, (part) =>
        part === 'page' || sessionNames.includes(part) ? '' : null,
      );
      if (known === null) return invalidSettings(`params.${name} uses an unknown value`);
    }

    const http = new HttpSession({
      timeoutMs,
      ...(settings.user_agent ? { userAgent: settings.user_agent } : {}),
    });
    const values = new Map<string, string>();
    let referer: string | undefined;

    if (settings.session) {
      const { session } = settings;
      const sessionUrl = absoluteUrl(session.path, source.baseUrl);
      if (!sessionUrl) return invalidSettings('session.path is not a URL');
      const opened = await requestSite({
        limiter,
        url: sessionUrl,
        label: 'session page',
        send: () => http.get(sessionUrl),
        isExpected: (body) =>
          Object.values(session.values).every((v) => between(body, v.before, v.after) !== null),
        now,
      });
      if (!opened.ok) return opened.result;
      for (const [name, v] of Object.entries(session.values)) {
        values.set(name, between(opened.response.body, v.before, v.after)!);
      }
      referer = opened.response.url;
    }

    const tenders = new Map<string, RawTender>();
    let httpStatus: number | undefined;
    for (let page = 1; page <= settings.pages; page += 1) {
      const params = Object.fromEntries(
        Object.entries(settings.params).map(([name, template]) => [
          name,
          fill(template, (part) => (part === 'page' ? String(page) : (values.get(part) ?? null)))!,
        ]),
      );
      let items: unknown[] | undefined;
      const answer = await requestSite({
        limiter,
        url,
        label: `page ${page}`,
        send: () => http.api(url, { method: settings.method, params }, referer),
        isExpected: (body) => {
          items = parseItems(body, settings.items_path);
          return items !== undefined;
        },
        now,
      });
      if (!answer.ok) return answer.result;
      httpStatus = answer.response.status;
      if (!items || items.length === 0) break;

      const read = items
        .map((item) => toTender(item, settings, source.baseUrl))
        .filter((tender) => tender !== null);
      if (read.length === 0) {
        return {
          status: 'layout_changed',
          tenders: [],
          httpStatus,
          error: `page ${page}: no item has an external id and a title`,
        };
      }
      for (const tender of read) {
        if (!tenders.has(tender.externalId)) tenders.set(tender.externalId, tender);
      }
    }
    return {
      status: 'ok',
      tenders: [...tenders.values()],
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    };
  }

  return {
    type: 'api_json',
    fetch: (source) => fetchList(source),
    async health(source): Promise<HealthStatus> {
      const result = await fetchList({ ...source, settings: { ...source.settings, pages: 1 } });
      if (result.status === 'ok') return 'ok';
      return ['blocked', 'captcha', 'rate_limited'].includes(result.status) ? 'blocked' : 'down';
    },
  };
}
