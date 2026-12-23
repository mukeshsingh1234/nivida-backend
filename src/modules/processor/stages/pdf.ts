import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

export type PdfState = 'readable' | 'protected' | 'failed';

const TIMEOUT_MS = 60_000;
const MAX_MEMORY_MB = 512;

/**
 * Opens a PDF in its own worker thread. The file comes from outside: a broken or hostile one may
 * use endless time or memory, and that must not stop the server. Such a file is failed.
 */
export function inspectPdf(file: Buffer, timeoutMs = TIMEOUT_MS): Promise<PdfState> {
  return new Promise((resolve) => {
    const worker = new Worker(join(__dirname, 'pdf-worker.mjs'), {
      workerData: file,
      resourceLimits: { maxOldGenerationSizeMb: MAX_MEMORY_MB },
      stdout: true, // pdf.js writes warnings about optional features
      stderr: true,
    });
    const finish = (state: PdfState) => {
      clearTimeout(timer);
      resolve(state);
      void worker.terminate();
    };
    const timer = setTimeout(() => finish('failed'), timeoutMs);
    worker.once('message', finish);
    worker.once('error', () => finish('failed'));
    worker.once('exit', () => finish('failed'));
  });
}
