import { inspectFile } from '../../../../src/modules/processor/stages/inspect-file';
import { inspectPdf } from '../../../../src/modules/processor/stages/pdf';
import { makePdf, makeZip } from '../../../helpers/files';
// Loading pdf.js in the first worker can take seconds on a busy machine.
jest.setTimeout(30_000);

describe('inspectFile', () => {
  it.each([
    ['a PDF', makePdf(), 'readable', 'application/pdf'],
    ['a PDF that needs a password', makePdf('secret'), 'protected', 'application/pdf'],
    ['a PDF encrypted with an empty password', makePdf(''), 'readable', 'application/pdf'],
    ['a broken PDF', Buffer.from('%PDF-1.4 nothing'), 'failed', 'application/pdf'],
    ['a ZIP', makeZip(['a.pdf', 'b.xls']), 'readable', 'application/zip'],
    [
      'a ZIP with a password',
      makeZip(['a.pdf'], { encrypted: true }),
      'protected',
      'application/zip',
    ],
    ['an empty ZIP', makeZip([]), 'failed', 'application/zip'],
    ['a cut-off ZIP', makeZip(['a.pdf']).subarray(0, 40), 'failed', 'application/zip'],
    [
      'a sign-in page',
      Buffer.from('<!DOCTYPE html><form><input name="p" type="password"></form>'),
      'login_required',
      null,
    ],
    ['another web page', Buffer.from('<html>Session expired</html>'), 'failed', null],
    ['an unknown format', Buffer.from('hello'), 'failed', 'application/octet-stream'],
    ['an empty file', Buffer.alloc(0), 'failed', 'application/octet-stream'],
  ])('%s', async (_name, file, status, contentType) => {
    // The content type the portal sends is wrong on purpose: the bytes decide.
    expect(await inspectFile(file, 'application/octet-stream')).toMatchObject({
      status,
      contentType,
    });
  });
});

it('a PDF that takes too long is failed', async () => {
  expect(await inspectPdf(makePdf(), 1)).toBe('failed');
});

it('files after a failed one, and several at once, are still read', async () => {
  const files = [makePdf(), Buffer.from('%PDF-1.4 nothing'), makePdf('secret'), makePdf()];
  const states = ['readable', 'failed', 'protected', 'readable'];
  expect(await Promise.all(files.map((file) => inspectPdf(file)))).toEqual(states);
  const oneByOne: string[] = [];
  for (const file of files) oneByOne.push(await inspectPdf(file));
  expect(oneByOne).toEqual(states);
});
