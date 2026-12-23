# nivida-backend

Backend for **Nivida**, a tender alert platform: it collects government tenders from public portals, reads them and their documents with AI, matches them to the businesses they fit, and sends alerts on WhatsApp and email that get better with user feedback.

This is a modular monolith in TypeScript (Node.js 22, Express 5, PostgreSQL 16 + pgvector). The web app lives in the separate repo `nivida-frontend`.

## Documents

- [High Level Design](docs/architecture.md): root document, the whole system
- [Backend Low Level Design](docs/backend-lld.md): how this repo is built
- Modules: [collector](docs/modules/collector.md), [processor](docs/modules/processor.md), [matcher](docs/modules/matcher.md), [notifier](docs/modules/notifier.md), [accounts](docs/modules/accounts.md)
- [API contracts](docs/api-contracts.md), [metrics and alerts](docs/metrics-and-alerts.md), [duplicate detection](docs/duplicate-detection.md)
- [Coding Guidelines](docs/coding-guidelines.md)
- [CLAUDE.md](CLAUDE.md): short guide for Claude Code

## Getting started

Needs Node.js 22 (`nvm use`) and Docker.

```
cp .env.example .env
docker compose up -d          # postgres (pgvector) :5432, storage (SeaweedFS, S3 API) :8333, mailpit :1025/:8025
npm install
npm run migrate
npm run dev                   # API on http://localhost:4000, metrics on http://localhost:9100/metrics
```

Scanned pages are read by the OCR service. Start it with `docker compose --profile ocr up -d --build` (the first build downloads about 500 MB; it may use up to 2 GB of memory) and set `OCR_URL=http://localhost:8868` in `.env`.

Check it: `curl localhost:4000/health` returns `{"status":"ok","db":"ok","version":"0.0.0-dev"}`.

Sign in locally: `POST /api/v1/auth/otp/request` with `{"email": "you@example.com"}`, read the code in Mailpit (http://localhost:8025), then `POST /api/v1/auth/otp/verify` with the email and code. To make yourself admin: `UPDATE users SET role = 'admin' WHERE email = 'you@example.com';`

| Script | What it does |
| --- | --- |
| `npm run dev` | Start the app with reload (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` / run the compiled app |
| `npm run migrate` | Apply pending SQL migrations from `src/database/migrations` |
| `npm run lint` | ESLint (including layer and module rules) and Prettier check |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit tests |
| `npm run test:integration` | Integration tests on PostgreSQL in Testcontainers (needs Docker) |
| `npm run test:coverage` | Unit + integration with coverage (needs Docker) |

To run the app itself in Docker as well: `docker compose --profile app up -d --build`.

## Status

Phase 1 — Foundation: done and approved (project setup, queue, accounts). Now: Phase 2 — Collection.
