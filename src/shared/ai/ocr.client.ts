import type { Metrics } from '../metrics/metrics';

/** Reads scanned pages. */
export interface OcrClient {
  /**
   * The text of one page of a PDF (counted from 1), or null when this page cannot be read. Throws
   * OcrUnavailable when the service gives no answer, so the job is tried again.
   */
  readPage(pdf: Buffer, page: number, signal: AbortSignal): Promise<string | null>;
}

export class OcrUnavailable extends Error {
  override readonly name = 'OcrUnavailable';
}

/** The service in ocr-service/ (PaddleOCR). It reads one page at a time, so a call can wait. */
export function createOcrClient(
  baseUrl: string,
  metrics: Pick<Metrics, 'externalRequestsTotal' | 'externalRequestDuration'>,
): OcrClient {
  const count = (outcome: string) => metrics.externalRequestsTotal.inc({ target: 'ocr', outcome });

  return {
    async readPage(pdf, page, signal) {
      const url = new URL('/ocr', baseUrl);
      url.searchParams.set('page', String(page));
      const stopTimer = metrics.externalRequestDuration.startTimer({ target: 'ocr' });
      try {
        const response = await fetch(url, { method: 'POST', body: new Uint8Array(pdf), signal });
        if (response.status === 422 || response.status === 413) {
          await response.body?.cancel();
          count('unreadable');
          return null;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { text } = (await response.json()) as { text?: unknown };
        if (typeof text !== 'string') throw new Error('the answer has no text');
        count('success');
        return text;
      } catch (error) {
        count(signal.aborted ? 'timeout' : 'unavailable');
        const reason = error instanceof Error ? error.message : 'unknown error';
        throw new OcrUnavailable(`OCR service: ${reason}`, { cause: error });
      } finally {
        stopTimer();
      }
    },
  };
}
