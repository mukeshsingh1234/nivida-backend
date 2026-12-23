import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

export type PdfState = 'readable' | 'protected' | 'failed';

export type PdfText = {
  /** The text of each page read, in order; an empty string for a page without text. */
  pages: string[];
  /** False when reading stopped early: time, memory, too much text, or a broken file. */
  complete: boolean;
};

type WorkerMessage = { page: string } | { state: PdfState };

const TIMEOUT_MS = 60_000;
const MAX_MEMORY_MB = 512;

/** Whether a PDF can be opened without a password. */
export function inspectPdf(file: Buffer, timeoutMs = TIMEOUT_MS): Promise<PdfState> {
  return runWorker(file, timeoutMs);
}

/** The text of a PDF. When it is not read to the end, the pages read so far are kept. */
export async function readPdf(
  file: Buffer,
  limits: { timeoutMs: number; maxChars: number },
): Promise<PdfText> {
  const pages: string[] = [];
  let chars = 0;
  const state = await runWorker(file, limits.timeoutMs, (page) => {
    chars += page.length;
    if (chars > limits.maxChars) return false;
    pages.push(page);
    return true;
  });
  return { pages, complete: state === 'readable' };
}

/** Loading pdf.js takes about a second, a PDF only milliseconds: idle workers wait for the next. */
const idle: Worker[] = [];
const MAX_IDLE = 2;

function takeWorker(): Worker {
  const worker =
    idle.pop() ??
    new Worker(join(__dirname, 'pdf-worker.mjs'), {
      resourceLimits: { maxOldGenerationSizeMb: MAX_MEMORY_MB },
      stdout: true, // pdf.js writes warnings about optional features
      stderr: true,
    });
  worker.removeAllListeners();
  worker.ref();
  return worker;
}

/** Keeps a healthy worker for the next PDF. An idle worker does not keep the process alive. */
function giveBack(worker: Worker): void {
  worker.removeAllListeners();
  if (idle.length >= MAX_IDLE) {
    void worker.terminate();
    return;
  }
  const drop = () => {
    const at = idle.indexOf(worker);
    if (at >= 0) idle.splice(at, 1);
  };
  worker.once('error', drop);
  worker.once('exit', drop);
  worker.unref();
  idle.push(worker);
}

/**
 * Opens a PDF in a worker thread. The file comes from outside: a broken or hostile one may use
 * endless time or memory, and that must not stop the server. Such a file is failed, and its worker
 * is ended, never used again. With onPage the text is read too; returning false stops the reading.
 */
function runWorker(
  file: Buffer,
  timeoutMs: number,
  onPage?: (text: string) => boolean,
): Promise<PdfState> {
  return new Promise((resolve) => {
    const worker = takeWorker();
    const finish = (state: PdfState) => {
      clearTimeout(timer);
      if (state === 'failed') {
        worker.removeAllListeners();
        worker.on('error', () => undefined); // it may still fail while it ends
        void worker.terminate();
      } else {
        giveBack(worker);
      }
      resolve(state);
    };
    const timer = setTimeout(() => finish('failed'), timeoutMs);
    worker.on('message', (message: WorkerMessage) => {
      if ('state' in message) finish(message.state);
      else if (!onPage?.(message.page)) finish('failed');
    });
    worker.once('error', () => finish('failed'));
    worker.once('exit', () => finish('failed'));
    worker.postMessage({ file, readText: onPage !== undefined });
  });
}
