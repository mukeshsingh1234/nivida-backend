import { fromBuffer } from 'yauzl';

import { inspectPdf } from './pdf';

/** What a downloaded file is (processor.md, Password-Protected and Login-Only Documents). */
export type Inspection = {
  status: 'readable' | 'protected' | 'login_required' | 'failed';
  /** Null for a web page: it is not the document, so it is not stored. */
  contentType: string | null;
  /** Why the file is not readable, for the log. */
  reason?: string;
};

const PDF = 'application/pdf';
const ZIP = 'application/zip';

export async function inspectFile(file: Buffer, contentType: string): Promise<Inspection> {
  // Portals often send the wrong content type, so the first bytes decide.
  const head = file.subarray(0, 1024).toString('latin1');
  if (head.includes('%PDF-')) {
    const status = await inspectPdf(file);
    return {
      status,
      contentType: PDF,
      ...(status === 'readable' ? {} : { reason: `PDF ${status}` }),
    };
  }
  if (head.startsWith('PK\x03\x04') || head.startsWith('PK\x05\x06')) {
    const status = await inspectZip(file);
    return {
      status,
      contentType: ZIP,
      ...(status === 'readable' ? {} : { reason: `ZIP ${status}` }),
    };
  }
  if (/^\s*(?:<!--|<!doctype html|<html)/i.test(head) || /text\/html/i.test(contentType)) {
    return /<input[^>]+type\s*=\s*["']?password/i.test(file.toString('latin1'))
      ? { status: 'login_required', contentType: null, reason: 'sign-in page instead of a file' }
      : { status: 'failed', contentType: null, reason: 'web page instead of a file' };
  }
  return {
    status: 'failed',
    contentType: 'application/octet-stream',
    reason: file.length === 0 ? 'empty file' : 'file format not supported',
  };
}

/** Reads only the list of entries; nothing is unpacked. */
function inspectZip(file: Buffer): Promise<'readable' | 'protected' | 'failed'> {
  return new Promise((resolve) => {
    fromBuffer(file, { lazyEntries: true, decodeStrings: false }, (error, zip) => {
      if (error) {
        resolve('failed');
        return;
      }
      if (zip.entryCount === 0) {
        resolve('failed');
        return;
      }
      zip.on('entry', (entry: { generalPurposeBitFlag: number }) => {
        if (entry.generalPurposeBitFlag & 1) resolve('protected');
        else zip.readEntry();
      });
      zip.on('end', () => resolve('readable'));
      zip.on('error', () => resolve('failed'));
      zip.readEntry();
    });
  });
}
