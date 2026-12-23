import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { isOldHindiFont, textProblem } from '../../../../src/modules/processor/stages/page-quality';
import type { OcrClient } from '../../../../src/shared/ai/ocr.client';
import { cleanText, extractText } from '../../../../src/modules/processor/stages/extract-text';
import { makePdf, makeTextPdf, makeZip } from '../../../helpers/files';
// Loading pdf.js in the first worker can take seconds on a busy machine.
jest.setTimeout(30_000);

const limits = { timeoutMs: 20_000, maxChars: 10_000 };

describe('extractText', () => {
  it('reads a PDF page by page and counts pages without text', async () => {
    const pdf = makeTextPdf(['Notice  inviting tender\nEMD Rs 50000', '', 'Schedule']);
    expect(await extractText(pdf, limits)).toEqual({
      text: 'Notice inviting tender\nEMD Rs 50000\f\fSchedule',
      pages: 3,
      pagesWithoutText: 1,
      pagesFromOcr: 0,
    });
  });

  it('reads the PDFs of a ZIP and names what it left out', async () => {
    const zip = makeZip({
      'docs/notice.pdf': makeTextPdf(['Notice']),
      'boq.xls': Buffer.from('cells'),
      'locked.PDF': makePdf('secret'),
      'scope.pdf': makeTextPdf(['Scope']),
    });
    expect(await extractText(zip, limits)).toEqual({
      text: 'Notice\fScope',
      pages: 2,
      pagesWithoutText: 0,
      pagesFromOcr: 0,
      incomplete: 'boq.xls is not a PDF; locked.PDF not read to the end',
    });
  });

  it('does not unpack an entry that is too large', async () => {
    const zip = makeZip({ 'bomb.pdf': Buffer.alloc(51 * 1024 * 1024) });
    expect(zip.length).toBeLessThan(100_000);
    expect(await extractText(zip, limits)).toMatchObject({
      pages: 0,
      incomplete: 'bomb.pdf could not be unpacked',
    });
  });

  it('keeps the pages read before the text limit', async () => {
    const pdf = makeTextPdf(['first', 'second', 'third']);
    expect(await extractText(pdf, { ...limits, maxChars: 12 })).toMatchObject({
      text: 'first\fsecond',
      incomplete: 'PDF not read to the end',
    });
  });

  it.each([
    ['a broken PDF', Buffer.from('%PDF-1.4 nothing')],
    ['a broken ZIP', makeZip(['a.pdf']).subarray(0, 40)],
  ])('%s gives no text and does not throw', async (_name, file) => {
    const result = await extractText(file, limits);
    expect(result).toMatchObject({ text: '', pages: 0 });
    expect(result.incomplete).toBeDefined();
  });
});

it('cleanText removes control characters and extra space, and keeps Hindi', () => {
  expect(cleanText(' निविदा\u0000 सूचना\f \n\n\n\n  कालसी \ud800')).toBe(
    'निविदा सूचना\n\nकालसी \ufffd',
  );
});

describe('extractText with OCR', () => {
  const long = 'Notice inviting tender for the construction of a road in the village.\n'.repeat(3);
  const reader = (read: (page: number) => Promise<string | null>) => {
    const asked: number[] = [];
    const ocr: OcrClient = {
      readPage: (_pdf, page) => {
        asked.push(page);
        return read(page);
      },
    };
    return { ocr, asked };
  };

  it('reads only the pages without usable text', async () => {
    const oldFont = 'fufonk lwpuk la[;k 47 ds fy;s dk;Z dk uke lM+d dk fuekZ.k '.repeat(3);
    const pdf = makeTextPdf([long, '', 'Digitally signed', oldFont]);
    const { ocr, asked } = reader((page) => Promise.resolve(`Scanned text of page ${page}`));
    const result = await extractText(pdf, { ...limits, ocr });
    expect(asked).toEqual([2, 3, 4]);
    expect(result).toMatchObject({ pages: 4, pagesWithoutText: 0, pagesFromOcr: 3 });
    expect(result.text.split('\f').slice(1)).toEqual([
      'Scanned text of page 2',
      'Scanned text of page 3',
      'Scanned text of page 4',
    ]);
  });

  it('reads a Hindi page whose PDF does not name all letters', async () => {
    const pdf = readFileSync(join(__dirname, '../../../../ocr-service/tests/hindi.pdf'));
    const { ocr, asked } = reader(() => Promise.resolve('कार्यालय'));
    expect((await extractText(pdf, { ...limits, ocr })).text).toBe('कार्यालय');
    expect(asked).toEqual([1]);
  });

  it('keeps the text of a page that OCR cannot read', async () => {
    const { ocr } = reader(() => Promise.resolve(null));
    expect(await extractText(makeTextPdf(['Page 7', '']), { ...limits, ocr })).toMatchObject({
      text: 'Page 7\f',
      pagesFromOcr: 0,
    });
  });

  it('stops at the page limit and says so', async () => {
    const { ocr, asked } = reader(() => Promise.resolve('Scanned'));
    const result = await extractText(makeTextPdf(['', '', '']), { ...limits, ocr, maxOcrPages: 2 });
    expect(asked).toEqual([1, 2]);
    expect(result.incomplete).toBe('1 pages not read with OCR, limit reached');
  });

  it('keeps what was read when the time is over', async () => {
    const ocr: OcrClient = {
      readPage: (_pdf, page, signal) =>
        page === 1
          ? Promise.resolve('Scanned')
          : new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('aborted')));
            }),
    };
    const result = await extractText(makeTextPdf(['', '', '']), {
      ...limits,
      ocr,
      ocrTimeoutMs: 200,
    });
    expect(result.text).toBe('Scanned\f\f');
    expect(result.incomplete).toBe('2 pages not read with OCR, limit reached');
  });

  it('fails when the service is down, so the job is tried again', async () => {
    const { ocr } = reader(() => Promise.reject(new Error('down')));
    await expect(extractText(makeTextPdf(['']), { ...limits, ocr })).rejects.toThrow('down');
  });
});

describe('textProblem', () => {
  const good = 'निविदा सूचना संख्या 47 कार्य का नाम सड़क का निर्माण '.repeat(5);
  it.each([
    ['good text', good, null],
    ['one unknown sign, such as a bullet', `\uf0b7 ${good}`, null],
    ['many unknown letters', good.replaceAll('ि', '\0'), 'unreadable'],
    ['almost nothing', 'Page 7', 'short'],
    ['only unknown letters', '\0'.repeat(300), 'unreadable'],
  ])('%s', (_name, text, expected) => {
    expect(textProblem(text)).toBe(expected);
  });
});

describe('isOldHindiFont', () => {
  it.each([
    ['fufonk lwpuk ds vUrxZr dk;Z dh ykxr rFkk vof/k', true],
    ['The bidder ds submitted the list of works in the division as per rules', false],
    ['निविदा सूचना के अन्तर्गत कार्य की लागत तथा अवधि', false],
    ['', false],
  ])('%s: %s', (text, expected) => {
    expect(isOldHindiFont(text)).toBe(expected);
  });
});
