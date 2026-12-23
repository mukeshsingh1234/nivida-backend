// Copies files that tsc does not handle next to the compiled code: the SQL migrations, so
// `npm run migrate:prod` finds them, and the PDF worker (plain ESM).
import { cpSync } from 'node:fs';

cpSync('src/database/migrations', 'dist/database/migrations', { recursive: true });
cpSync(
  'src/modules/processor/stages/pdf-worker.mjs',
  'dist/modules/processor/stages/pdf-worker.mjs',
);
