import { createHash } from 'node:crypto';

import { download } from '../../../shared/http/download';
import type { DownloadOptions, DownloadResult } from '../../../shared/http/download';
import { retryAfterMs } from '../../../shared/http/retry-after';
import type { SiteLimiter } from '../../../shared/http/site-limiter';
import type { ObjectStore } from '../../../shared/storage/object-store';
import type { DocumentResult } from '../processor.types';
import { inspectFile } from './inspect-file';

export const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Longest wait for a turn at the site; after that the job's next attempt tries again. */
export const MAX_SLOT_WAIT_MS = 60_000;
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

export type DocumentFetcherDeps = {
  /** The collector's limiter: documents and list pages of a portal share one request rate. */
  limiter: SiteLimiter;
  store: ObjectStore;
  /** Only tests change it, to reach a local server. */
  allowAddress?: DownloadOptions['allowAddress'];
};

export type FetchedDocument =
  | { done: true; result: DocumentResult; reason?: string }
  /** Worth trying again later. asked is false when no request was sent to the portal. */
  | { done: false; asked: boolean; reason: string };

export type DocumentFetcher = (url: string) => Promise<FetchedDocument>;

const without = (
  protectionStatus: DocumentResult['protectionStatus'],
  reason: string,
): FetchedDocument => ({
  done: true,
  result: { protectionStatus, storagePath: null, sha256: null, sizeBytes: null },
  reason,
});

/**
 * Stage 4 (processor.md): downloads one document, inspects it and stores the original file under
 * its SHA-256, so the same file is kept once. Throws only when the storage fails.
 */
export function createDocumentFetcher(deps: DocumentFetcherDeps): DocumentFetcher {
  return async (url) => {
    if (!URL.canParse(url)) return without('failed', 'the link is not a URL');
    const slot = await deps.limiter.run(
      url,
      () =>
        download(url, {
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          maxBytes: MAX_DOCUMENT_BYTES,
          ...(deps.allowAddress ? { allowAddress: deps.allowAddress } : {}),
        }),
      { maxWaitMs: MAX_SLOT_WAIT_MS },
    );
    if (!slot.sent) {
      return { done: false, asked: false, reason: `not sent, site limiter: ${slot.reason}` };
    }

    const refused = refusal(slot.value);
    if (refused || !slot.value.ok) {
      if (slot.value.ok && slot.value.status === 429) {
        deps.limiter.rateLimited(url, retryAfterMs(slot.value.retryAfter, new Date()));
      }
      return refused ?? { done: false, asked: true, reason: 'download failed' };
    }
    deps.limiter.succeeded(url);

    const { body, contentType } = slot.value;
    const inspection = await inspectFile(body, contentType);
    if (inspection.contentType === null) {
      return without(inspection.status, inspection.reason ?? 'not a file');
    }
    const sha256 = createHash('sha256').update(body).digest('hex');
    const storagePath = `documents/${sha256}`;
    await deps.store.put(storagePath, body, inspection.contentType);
    return {
      done: true,
      result: { protectionStatus: inspection.status, storagePath, sha256, sizeBytes: body.length },
      ...(inspection.reason ? { reason: inspection.reason } : {}),
    };
  };
}

/** The outcome of a download that gave no file, or undefined when there is one. */
function refusal(response: DownloadResult): FetchedDocument | undefined {
  if (!response.ok) {
    return response.permanent
      ? without('failed', response.error)
      : { done: false, asked: true, reason: response.error };
  }
  const { status } = response;
  if (status === 200) return undefined;
  if (status === 401 || status === 403) return without('login_required', `HTTP ${status}`);
  if (status === 408 || status === 429 || status >= 500) {
    return { done: false, asked: true, reason: `HTTP ${status}` };
  }
  return without('failed', `HTTP ${status}`);
}
