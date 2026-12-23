import { fromBuffer } from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';

import type { ObjectStore } from '../../../shared/storage/object-store';
import { readPdf } from './pdf';

export type ExtractedText = {
  /** Pages are separated by a form feed; an empty page is one without text, usually a scan. */
  text: string;
  pages: number;
  pagesWithoutText: number;
  /** Set when something was left out: a limit was reached or a file could not be read. */
  incomplete?: string;
};

export type TextExtractor = (storagePath: string) => Promise<ExtractedText>;

export const PAGE_BREAK = '\f';
/** For one document, all PDFs of a ZIP together. */
export const EXTRACT_TIMEOUT_MS = 120_000;
export const MAX_TEXT_CHARS = 5_000_000;
/** Limits against ZIP bombs: a small ZIP can unpack to any size. */
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_PDFS = 50;

/**
 * Stage 5 (processor.md): the text of a stored PDF, or of the PDFs in a stored ZIP. Throws only
 * when the storage fails. Scanned pages have no text until OCR is added.
 */
export function createTextExtractor(store: ObjectStore): TextExtractor {
  return async (storagePath) => extractText(await store.get(storagePath));
}

export async function extractText(
  file: Buffer,
  limits = { timeoutMs: EXTRACT_TIMEOUT_MS, maxChars: MAX_TEXT_CHARS },
): Promise<ExtractedText> {
  const deadline = Date.now() + limits.timeoutMs;
  const pages: string[] = [];
  const problems: string[] = [];
  let charsLeft = limits.maxChars;

  const addPdf = async (pdf: Buffer, name: string | null) => {
    const timeoutMs = Math.max(1, deadline - Date.now());
    const read = await readPdf(pdf, { timeoutMs, maxChars: charsLeft });
    const cleaned = read.pages.map(cleanText);
    charsLeft -= read.pages.reduce((sum, page) => sum + page.length, 0);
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

  return {
    text: pages.join(PAGE_BREAK),
    pages: pages.length,
    pagesWithoutText: pages.filter((page) => page === '').length,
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
