// Runs in a worker thread (see pdf.ts). For each { file, readText } message it opens the PDF, in
// text mode posts { page } for each page, and then posts { state } once.
// Plain .mjs because pdfjs-dist is ESM only; scripts/copy-assets.mjs copies it to dist.
import { parentPort } from 'node:worker_threads';

import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

async function pageText(pdf, number) {
  try {
    const page = await pdf.getPage(number);
    const { items } = await page.getTextContent();
    page.cleanup();
    return items.map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('');
  } catch {
    return ''; // one broken page must not lose the others
  }
}

async function readFile({ file, readText }) {
  const task = getDocument({
    data: new Uint8Array(file),
    verbosity: VerbosityLevel.ERRORS,
    isEvalSupported: false,
  });
  try {
    // Many portals encrypt PDFs with an empty password only to forbid editing: those open here.
    const pdf = await task.promise;
    if (readText) {
      for (let number = 1; number <= pdf.numPages; number += 1) {
        parentPort.postMessage({ page: await pageText(pdf, number) });
      }
    }
    return pdf.numPages > 0 ? 'readable' : 'failed';
  } catch (error) {
    return error?.name === 'PasswordException' ? 'protected' : 'failed';
  } finally {
    await task.destroy();
  }
}

parentPort.on('message', async (request) => {
  parentPort.postMessage({ state: await readFile(request) });
});
