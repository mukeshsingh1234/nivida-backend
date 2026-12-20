// Copies the SQL migration files next to the compiled runner, so `npm run migrate:prod` finds them.
import { cpSync } from 'node:fs';

cpSync('src/database/migrations', 'dist/database/migrations', { recursive: true });
