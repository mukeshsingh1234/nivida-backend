import { createHash } from 'node:crypto';

import type { RawTender } from './plugins/plugin';

/**
 * Query parameters and path parts that change on every page load: sessions, CSRF tokens and
 * cache busters (collector.md, Change Detection). They are removed before hashing.
 */
const VOLATILE_PARAM =
  /^(jsessionid|sessionid|session|sid|phpsessid|aspsessionid\w*|csrf\w*|_?token|xsrf\w*|_|t|ts|timestamp|nocache|rand|random)$/i;

/** A URL without the parts that change on every load; a value that is not a URL is kept as is. */
export function stableUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  url.pathname = url.pathname.replace(/;jsessionid=[^/;?]*/gi, '');
  for (const name of [...url.searchParams.keys()]) {
    if (VOLATILE_PARAM.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  url.hash = '';
  return url.toString();
}

const text = (value: string | null) => (value ?? '').replace(/\s+/g, ' ').trim();

/** SHA-256 (hex) of a tender row after cleaning: same row on two loads, same hash. */
export function rowHash(tender: RawTender): string {
  const cleaned = [
    text(tender.externalId),
    text(tender.title),
    text(tender.organisation),
    text(tender.closingAt),
    tender.detailUrl ? stableUrl(tender.detailUrl) : '',
    [...tender.documentUrls].map(stableUrl).sort().join(' '),
  ];
  return createHash('sha256').update(JSON.stringify(cleaned)).digest('hex');
}
