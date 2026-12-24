# nivida-backend

Backend for **Nivida**, a tender alert platform: it collects government tenders from public portals, reads them and their documents with AI, matches them to the businesses they fit, and sends email alerts (WhatsApp is planned) that get better with user feedback.

This is a modular monolith in TypeScript (Node.js 22, Express 5, PostgreSQL 16 + pgvector). The web app lives in the separate repo [nivida-frontend](https://github.com/mukeshsingh1234/nivida-frontend).

## About Nivida

*Nivida* (निविदा) is the Hindi word for tender.

**The problem.** Indian government departments publish thousands of tenders every week on many portals: state e-procurement sites such as uktenders.gov.in, the Central Public Procurement Portal (CPPP), GeM and others. Each portal has its own layout and search, some ask for a CAPTCHA, and the details that decide whether a firm can bid (eligibility, EMD, completion period, site conditions) are inside long PDFs, often scanned and often in Hindi. A small contractor or supplier cannot check all of them every day, so good tenders are missed or found too late.

**Who it is for.** Small and medium businesses that bid for government work: civil contractors, electrical and plumbing firms, suppliers of goods and services, consultants. The first focus is Uttarakhand and central portals.

**What Nivida does.**

* Visits the portals on a schedule and picks up new and changed tenders.
* Downloads the tender documents, reads the text (with OCR for scanned pages and old Hindi fonts such as Kruti Dev) and asks the AI for the important fields in a fixed format: work, location, value, EMD, eligibility, dates, and a few "worth knowing" points that are special to that tender.
* Compares each tender with each business profile. A user describes the business once, in their own words, and sets simple filters (states, value range, types of work).
* Shows a ranked list with the reason for each match, and sends an email alert when a new tender fits.
* Learns from the user's answers (Relevant / Not relevant) to rank better next time.
* Tracks amendments (corrigenda): a changed closing date or value creates a new version of the tender.

## How it works

```mermaid
flowchart LR
    P["Government portals<br/>uktenders, CPPP, GeM"] --> C["collector<br/>scheduled runs,<br/>change detection"]
    C -->|"tender.collected"| R["processor<br/>documents, text, OCR,<br/>AI fields, versions"]
    R -->|"tender.created /<br/>tender.amended"| M["matcher<br/>business profile vs tender,<br/>score and reason"]
    M -->|"match.found"| N["notifier<br/>email alert with feedback<br/>and unsubscribe links"]
    N --> U["Business user"]
    M --> W["Web app<br/>dashboard"]
    W --> U
    U -->|"Relevant / Not relevant"| M
```

1. **Collect.** The collector runs each source on its own schedule, one run per source at a time, with one retry. It hashes every tender row, so only new or changed tenders go on.
2. **Process.** The processor saves the tender, downloads the documents, finds locked files, extracts text, runs OCR where needed and sends the important parts to the AI. The answer is validated; a missing field stays empty instead of guessed.
3. **Match.** The matcher scores the tender against every business profile and its filters and stores a match with a short reason.
4. **Alert.** The notifier sends one email per match, never twice, with one-tap feedback links and a one-click unsubscribe.
5. **Learn.** Feedback from the email or the dashboard changes the next ranking.

The modules talk through a queue stored in PostgreSQL. A data change and its queue job are saved in one transaction, failed jobs are retried, and a job that keeps failing goes to a dead letter list that an admin can replay.

## Features

| Area | What is there |
| :---- | :---- |
| Login | Email with a 6-digit code, session in an HttpOnly cookie, user and admin roles |
| Sources | Admin adds a portal with its schedule; website and JSON API plugins; per-site rate limit; circuit breaker that pauses a failing source; run history |
| Documents | Download to S3 storage, ZIP files, detection of password-protected and login-only files |
| Reading | PDF text, Kruti Dev to Unicode, OCR (PaddleOCR) for scanned Hindi and English pages |
| AI | Claude reads each tender into a fixed schema with confidence and page numbers; notable points must quote the document |
| Tenders | Versions and change notes for amendments; status from received to open, amended, closed |
| Matching | Business profile, filters, ranked recommendations with reasons, saved tenders |
| Feedback | Relevant / Not relevant with a reason, from the app or from the email; reset of learned preferences |
| Alerts | Email for new and changed tenders, with feedback and unsubscribe links (List-Unsubscribe header); alert channels with verification |
| Admin | Sources and runs, failed jobs with replay, summary numbers |
| Operations | Prometheus metrics and alert rules, structured logs with request IDs, health check |

## Architecture

One Node.js process runs the REST API, the scheduler and the queue dispatcher. The code is split into modules, each with the same four layers (router, middleware, service, repository), and a module never reads another module's tables. So any module can later move to its own process without a rewrite.

| Module | Owns |
| :---- | :---- |
| collector | Sources, runs, change detection, portal plugins |
| processor | Tenders, versions, documents, text, OCR, AI fields, tender status |
| matcher | Business profiles, matches, recommendations, saved tenders, feedback |
| notifier | Alerts, delivery log, unsubscribe |
| accounts | Users, login codes, sessions, alert channels |
| admin | Admin pages across modules (no tables of its own) |

The full design, with the data model, events, state machine and scaling plan, is in the [High Level Design](docs/architecture.md).

## Repository layout

```
src/
  server.ts            starts the API, scheduler and queue dispatcher
  app.ts               builds the Express apps (API and internal /metrics)
  config/              env vars, validated with zod
  database/            pool, transactions, migration runner, migrations/ (numbered SQL)
  modules/             collector, processor, matcher, notifier, accounts, admin
  shared/              queue, ai (LLM and OCR clients), storage, email, http,
                       middleware, metrics, utils (logger, errors, result)
ocr-service/           small Python service with PaddleOCR (ONNX Runtime)
ops/prometheus/        alert rules and their tests
scripts/               demo data, document checks
tests/                 unit/, integration/, fixtures/
docs/                  design documents (start with docs/README.md)
```

## Tech stack

| Part | Used |
| :---- | :---- |
| Language and API | TypeScript 5 (strict), Node.js 22, Express 5, zod, neverthrow |
| Database | PostgreSQL 16 with pgvector, plain SQL, numbered migrations |
| Queue | Queue interface on a PostgreSQL table (DbQueue); Redis can replace it later |
| AI | Claude (Haiku by default) through the Anthropic SDK, behind an LlmClient interface |
| Documents and OCR | pdfjs-dist, yauzl, PaddleOCR service; S3 storage (SeaweedFS locally) |
| Collection | cheerio, Playwright |
| Email | nodemailer over SMTP (Mailpit locally) |
| Monitoring | prom-client, Prometheus rules, winston |
| Tests | Jest, Supertest, Testcontainers, nock; GitHub Actions |

## Documents

- [Project status](docs/project-status.md): the project in short, what is built and what is left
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

Tenders are read by Claude: set `ANTHROPIC_API_KEY` in `.env` (each call costs money). Without it the app runs, but no tender is shown to users.

Check it: `curl localhost:4000/health` returns `{"status":"ok","db":"ok","version":"0.0.0-dev"}`.

Sign in locally: `POST /api/v1/auth/otp/request` with `{"email": "you@example.com"}`, read the code in Mailpit (http://localhost:8025), then `POST /api/v1/auth/otp/verify` with the email and code. To make yourself admin: `UPDATE users SET role = 'admin' WHERE email = 'you@example.com';`

| Script | What it does |
| --- | --- |
| `npm run dev` | Start the app with reload (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` / run the compiled app |
| `npm run migrate` | Apply pending SQL migrations from `src/database/migrations` |
| `npm run seed:demo` | Put 15 made-up tenders, marked DEMO, in the local database; `-- --remove` takes them out |
| `npm run lint` | ESLint (including layer and module rules) and Prettier check |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Unit tests |
| `npm run test:integration` | Integration tests on PostgreSQL in Testcontainers (needs Docker) |
| `npm run test:load` | Load test: 1,000 tenders and 10,000 alerts, about 3 minutes (needs Docker) |
| `npm run test:coverage` | Unit + integration with coverage (needs Docker) |

To run the app itself in Docker as well: `docker compose --profile app up -d --build`.

## Status

The main flow is built: login, collection, documents, OCR, AI, recommendations, feedback, email alerts and admin pages. Unit and integration tests pass in CI. It has not run on live portals or with the real AI yet, and it is not deployed. [Project status](docs/project-status.md) lists what is built, what was checked and what is left.

## Roadmap

**Before the first real users**

* One portal collected reliably (a browser plugin for portals that need a session or a CAPTCHA)
* The AI checked on real tenders, with the cost per tender measured
* Deployment: server, domain, HTTPS, email provider, storage and backups

**After that**

* WhatsApp alerts
* Matching with embeddings (pgvector), so a Hindi tender can match an English profile directly
* The same tender found on two portals shown once ([duplicate detection](docs/duplicate-detection.md))

## How we work

* Design first: a change goes into `docs/` before the code, and every pull request updates the docs it touches.
* One task, one branch, one pull request, with tests in the same pull request.
* External services (AI, email, portals) are never called in tests.
* The rules for code are in [Coding Guidelines](docs/coding-guidelines.md) and [CLAUDE.md](CLAUDE.md).
