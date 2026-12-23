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
