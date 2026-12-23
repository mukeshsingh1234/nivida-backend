// Runs in a worker thread (see pdf.ts): opens one PDF and says whether it can be read.
// Plain .mjs because pdfjs-dist is ESM only; scripts/copy-assets.mjs copies it to dist.
import { parentPort, workerData } from 'node:worker_threads';

import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

const task = getDocument({
  data: new Uint8Array(workerData),
  verbosity: VerbosityLevel.ERRORS,
  isEvalSupported: false,
});
try {
  // Many portals encrypt PDFs with an empty password only to forbid editing: those open here.
  const pdf = await task.promise;
  parentPort.postMessage(pdf.numPages > 0 ? 'readable' : 'failed');
} catch (error) {
  parentPort.postMessage(error?.name === 'PasswordException' ? 'protected' : 'failed');
}
