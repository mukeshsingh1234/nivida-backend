import { lookup as dnsLookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';

export type DownloadResult =
  | {
      ok: true;
      status: number;
      contentType: string;
      retryAfter: string | null;
      /** Empty unless the status is 200. */
      body: Buffer;
    }
  /** permanent: trying again cannot help (bad or forbidden address, file too large). */
  | { ok: false; permanent: boolean; error: string };

export type DownloadOptions = {
  /** For the whole download, redirects included. */
  timeoutMs: number;
  maxBytes: number;
  /** Which IP addresses may be contacted. Only tests change it, to reach a local server. */
  allowAddress?: (address: string) => boolean;
};

const MAX_REDIRECTS = 5;
const USER_AGENT = 'Mozilla/5.0 (compatible; tender-collector/1.0)';

/** Addresses that are not on the public internet: our own network, the host, cloud metadata. */
const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  PRIVATE.addSubnet(network, prefix, 'ipv4');
}
/** Public IPv6 is 2000::/3; inside it 2002::/16 (6to4) can wrap a private IPv4 address. */
const PUBLIC_V6 = new BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
const WRAPPED_V4 = new BlockList();
WRAPPED_V4.addSubnet('2002::', 16, 'ipv6');
WRAPPED_V4.addSubnet('2001::', 32, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !PRIVATE.check(address, 'ipv4');
  if (family === 6) return PUBLIC_V6.check(address, 'ipv6') && !WRAPPED_V4.check(address, 'ipv6');
  return false;
}

class ForbiddenAddress extends Error {}
class TooLarge extends Error {}

/**
 * Downloads a file from a link that was read on a portal. The link is not trusted: only http(s) to
 * public addresses is allowed. The address is checked when the connection is made, after DNS and on
 * every redirect, so a name cannot point to one address for the check and another for the request.
 */
export async function download(url: string, options: DownloadOptions): Promise<DownloadResult> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let current = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = await open(current, options.allowAddress ?? isPublicAddress, signal);
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        response.destroy();
        current = new URL(location, current).toString();
        continue;
      }
      return {
        ok: true,
        status,
        contentType: response.headers['content-type'] ?? '',
        retryAfter: response.headers['retry-after'] ?? null,
        body: status === 200 ? await readBody(response, options.maxBytes) : discard(response),
      };
    }
    return { ok: false, permanent: true, error: 'too many redirects' };
  } catch (error) {
    const permanent =
      error instanceof ForbiddenAddress ||
      error instanceof TooLarge ||
      (error as { code?: string }).code === 'ERR_INVALID_URL';
    const message = error instanceof Error ? error.message : 'download failed';
    return { ok: false, permanent, error: signal.aborted ? 'timed out' : message };
  }
}

function open(
  url: string,
  allowAddress: (address: string) => boolean,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new ForbiddenAddress(`${target.protocol} links are not allowed`);
  }
  // Node does not call lookup for a host that is an IP address already.
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !allowAddress(host)) {
    throw new ForbiddenAddress('the link points to a private address');
  }
  const lookup: LookupFunction = (hostname, lookupOptions, callback) => {
    dnsLookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error) return callback(error, '');
      if (!addresses.every(({ address }) => allowAddress(address))) {
        return callback(new ForbiddenAddress('the link points to a private address'), '');
      }
      if (lookupOptions.all) return callback(null, addresses);
      const first = addresses[0]!;
      return callback(null, first.address, first.family);
    });
  };
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    send(
      target,
      { lookup, signal, agent: false, headers: { 'User-Agent': USER_AGENT, Accept: '*/*' } },
      resolve,
    )
      .on('error', reject)
      .end();
  });
}

async function readBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new TooLarge(`the file is larger than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function discard(response: IncomingMessage): Buffer {
  response.destroy();
  return Buffer.alloc(0);
}
