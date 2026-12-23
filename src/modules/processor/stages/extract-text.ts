import { fromBuffer } from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';

import type { OcrClient } from '../../../shared/ai/ocr.client';
import type { ObjectStore } from '../../../shared/storage/object-store';
import { textProblem } from './page-quality';
import { readPdf } from './pdf';

export type ExtractedText = {
  /** Pages are separated by a form feed; an empty page is one without text, usually a scan. */
  text: string;
  pages: number;
  pagesWithoutText: number;
  /** Pages whose text comes from OCR. */
  pagesFromOcr: number;
  /** Set when something was left out: a limit was reached or a file could not be read. */
  incomplete?: string;
};

export type TextExtractor = (storagePath: string) => Promise<ExtractedText>;

export const PAGE_BREAK = '\f';
/** For one document, all PDFs of a ZIP together, without the time for OCR. */
export const EXTRACT_TIMEOUT_MS = 120_000;
/** Also for one document. A page takes about 4 seconds, longer when several jobs use the service. */
export const OCR_TIMEOUT_MS = 150_000;
/** Notices have the important facts on their first pages. */
export const MAX_OCR_PAGES = 20;
export const MAX_TEXT_CHARS = 5_000_000;
/** Limits against ZIP bombs: a small ZIP can unpack to any size. */
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_PDFS = 50;

/**
 * Stage 5 (processor.md): the text of a stored PDF, or of the PDFs in a stored ZIP. Throws only
 * when the storage or the OCR service fails. Without `ocr` scanned pages stay empty.
 */
export function createTextExtractor(store: ObjectStore, ocr?: OcrClient): TextExtractor {
  return async (storagePath) => extractText(await store.get(storagePath), { ocr });
}

export async function extractText(
  file: Buffer,
  {
    ocr,
    timeoutMs = EXTRACT_TIMEOUT_MS,
    maxChars = MAX_TEXT_CHARS,
    ocrTimeoutMs = OCR_TIMEOUT_MS,
    maxOcrPages = MAX_OCR_PAGES,
  }: {
    ocr?: OcrClient | undefined;
    timeoutMs?: number;
    maxChars?: number;
    ocrTimeoutMs?: number;
    maxOcrPages?: number;
  } = {},
): Promise<ExtractedText> {
  let deadline = Date.now() + timeoutMs;
  const pages: string[] = [];
  const problems: string[] = [];
  let charsLeft = maxChars;
  let ocrMsLeft = ocrTimeoutMs;
  let ocrPagesLeft = maxOcrPages;
  let pagesFromOcr = 0;
  let pagesNotRead = 0;

  /** Replaces the pages of one PDF that have no usable text. */
  const addOcr = async (pdf: Buffer, raw: string[], texts: string[]) => {
    if (!ocr) return;
    for (const [index, text] of texts.entries()) {
      const problem = textProblem(raw[index] ?? '');
      if (!problem) continue;
      if (ocrPagesLeft <= 0 || ocrMsLeft <= 0) {
        pagesNotRead += 1;
        continue;
      }
      ocrPagesLeft -= 1;
      const startedAt = Date.now();
      const signal = AbortSignal.timeout(ocrMsLeft);
      let read: string | null = null;
      try {
        read = await ocr.readPage(pdf, index + 1, signal);
      } catch (error) {
        // Out of time keeps the pages read so far; with none, the job is tried again.
        if (!signal.aborted || pagesFromOcr === 0) throw error;
        pagesNotRead += 1;
      }
      const spent = Date.now() - startedAt;
      ocrMsLeft -= spent;
      deadline += spent;
      const cleaned = cleanText(read ?? '');
      if (cleaned.length > text.length || (cleaned && problem === 'unreadable')) {
        texts[index] = cleaned;
        pagesFromOcr += 1;
      }
    }
  };

  const addPdf = async (pdf: Buffer, name: string | null) => {
    const timeoutMs = Math.max(1, deadline - Date.now());
    const read = await readPdf(pdf, { timeoutMs, maxChars: charsLeft });
    const cleaned = read.pages.map(cleanText);
    charsLeft -= read.pages.reduce((sum, page) => sum + page.length, 0);
    await addOcr(pdf, read.pages, cleaned);
    pages.push(...cleaned);
    if (!read.complete) problems.push(`${name ?? 'PDF'} not read to the end`);
  };

  if (file.subarray(0, 2).toString('latin1') === 'PK') {
    await forEachPdf(file, problems, async (pdf, name) => {
      if (Date.now() >= deadline || charsLeft <= 0) {
        problems.push(`${name} skipped, limit reached`);
        return;
      }
      await addPdf(pdf, name);
    });
  } else {
    await addPdf(file, null);
  }

  if (pagesNotRead > 0) problems.unshift(`${pagesNotRead} pages not read with OCR, limit reached`);
  return {
    text: pages.join(PAGE_BREAK),
    pages: pages.length,
    pagesWithoutText: pages.filter((page) => page === '').length,
    pagesFromOcr,
    ...(problems.length > 0 ? { incomplete: problems.slice(0, 5).join('; ') } : {}),
  };
}

/** Tidies spaces and removes characters that PostgreSQL or the page separator cannot take. */
export function cleanText(text: string): string {
  return text
    .replace(/\p{Surrogate}/gu, '\ufffd') // half of a character: not valid UTF-8
    .normalize('NFC')
    .replace(/[^\P{Control}\n]/gu, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Unpacks the PDFs of a ZIP in memory, one at a time. Other files are reported, not read. */
async function forEachPdf(
  file: Buffer,
  problems: string[],
  onPdf: (pdf: Buffer, name: string) => Promise<void>,
): Promise<void> {
  let zip: ZipFile;
  try {
    zip = await openZip(file);
  } catch {
    problems.push('ZIP could not be opened');
    return;
  }
  let count = 0;
  try {
    for (;;) {
      const entry = await nextEntry(zip);
      if (!entry) return;
      const name = String(entry.fileName);
      if (name.endsWith('/')) continue;
      if (!/\.pdf$/i.test(name)) {
        problems.push(`${name} is not a PDF`);
        continue;
      }
      count += 1;
      if (count > MAX_ZIP_PDFS) {
        problems.push(`more than ${MAX_ZIP_PDFS} PDFs`);
        return;
      }
      const pdf = await unpack(zip, entry);
      if (pdf) await onPdf(pdf, name);
      else problems.push(`${name} could not be unpacked`);
    }
  } catch {
    problems.push('ZIP is broken');
  }
}

function openZip(file: Buffer): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    // Names stay as they are (decodeStrings: false): nothing is written to disk.
    fromBuffer(file, { lazyEntries: true, autoClose: false, decodeStrings: false }, (error, zip) =>
      error ? reject(error) : resolve(zip),
    );
  });
}

function nextEntry(zip: ZipFile): Promise<Entry | undefined> {
  return new Promise((resolve, reject) => {
    zip.removeAllListeners();
    zip.once('entry', resolve);
    zip.once('end', () => resolve(undefined));
    zip.once('error', reject);
    zip.readEntry();
  });
}

/** Undefined when the entry is encrypted, broken, or larger than MAX_PDF_BYTES. */
function unpack(zip: ZipFile, entry: Entry): Promise<Buffer | undefined> {
  if (entry.uncompressedSize > MAX_PDF_BYTES) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error) {
        resolve(undefined);
        return;
      }
      const chunks: Buffer[] = [];
      // yauzl stops with an error when more than the declared size comes out.
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', () => resolve(undefined));
    });
  });
}
