// Shows what the processor reads from real tender files, without a database or storage:
//   npm run check:documents -- <file or folder> [--text] [--ocr]
// --text prints the whole text instead of its first lines. --ocr also reads scanned pages; the OCR
// service must run (docker compose --profile ocr up -d --build). Files are only read, never changed.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { createOcrClient } from '../src/shared/ai/ocr.client.ts';
import { createMetrics } from '../src/shared/metrics/metrics.ts';
import { extractText } from '../src/modules/processor/stages/extract-text.ts';
import { inspectFile } from '../src/modules/processor/stages/inspect-file.ts';

const print = (line) => process.stdout.write(`${line}\n`);
const args = process.argv.slice(2);
const wholeText = args.includes('--text');
const ocr = args.includes('--ocr')
  ? createOcrClient(
      process.env.OCR_URL || 'http://localhost:8868',
      createMetrics({ version: 'check', commit: 'check' }),
    )
  : undefined;
const paths = args.filter((arg) => !arg.startsWith('--'));

if (paths.length === 0) {
  print('Usage: npm run check:documents -- <file or folder> [--text] [--ocr]');
  process.exit(1);
}

const files = paths.flatMap((path) =>
  statSync(path).isDirectory()
    ? readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(path, entry.name))
        .sort()
    : [path],
);

for (const path of files) {
  const file = readFileSync(path);
  const { status, reason } = await inspectFile(file, '');
  print(`\n=== ${path}`);
  print(`status: ${status}${reason ? ` (${reason})` : ''}`);
  if (status !== 'readable') continue;

  const { text, pages, pagesWithoutText, pagesFromOcr, incomplete } = await extractText(file, {
    ocr,
  });
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const hindi = text.match(/\p{Script=Devanagari}/gu)?.length ?? 0;
  print(
    `pages: ${pages}, without text (scans): ${pagesWithoutText}, read with OCR: ${pagesFromOcr}`,
  );
  print(`letters: ${letters}, Hindi letters: ${hindi}`);
  if (incomplete) print(`left out: ${incomplete}`);
  print(`text: ${wholeText ? text : text.slice(0, 400)}`);
}
