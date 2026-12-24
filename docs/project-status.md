# Project Status

What Nivida is, what is built, what was checked and what is left. State of `main` on 23 December 2026. The web app has its own page in the `nivida-frontend` repository (docs/project-status.md).

## The project in short

Government tenders are spread over many portals, in long PDFs, in English and Hindi. A small contractor cannot read them all. Nivida collects tenders, reads them with AI, shows each business the ones that fit, and sends an email when a new one appears. The user's answers (relevant or not relevant) improve the next recommendations.

There are two repositories: **nivida-backend** (this one: REST API and background work) and **nivida-frontend** (the web app).

## How a tender reaches a user

```mermaid
flowchart LR
    P["Tender portal"] --> C["collector<br/>reads the list"]
    C --> R["processor<br/>documents, text, OCR, AI"]
    R --> M["matcher<br/>score for each user"]
    M --> N["notifier<br/>email"]
    M --> W["Web app<br/>dashboard"]
    W -->|"feedback"| M
    N -->|"feedback link"| M
```

The modules talk through a queue in PostgreSQL. A failed job is tried again; after the last try it goes to the dead letter queue, where an admin can replay it.

## Technology

| Part | Used |
| :---- | :---- |
| Language and API | TypeScript, Node.js 22, Express 5, zod |
| Database | PostgreSQL 16 (pgvector image), plain SQL, numbered migrations 001 to 012 |
| AI | Claude Haiku 5.5 through the Anthropic SDK |
| OCR | Python service with PaddleOCR and ONNX Runtime (`ocr-service/`) |
| Documents | S3 API; SeaweedFS locally |
| Email | SMTP; Mailpit locally |
| Monitoring | Prometheus metrics, 19 alert rules with runbooks (no Prometheus server yet), winston logs |
| Tests | Jest, Supertest, Testcontainers, GitHub Actions |

## What is built

| Module | Built |
| :---- | :---- |
| accounts | Login with an email code, sessions, name and phone, email alert channels with a verification code |
| collector | Sources managed by an admin, scheduler, website and JSON API plugins, change detection, rate limit per site, circuit breaker, daily purge |
| processor | Saves tenders and their history, downloads documents, detects locked files, reads text, converts Kruti Dev, OCR for scanned pages, AI summary and fields with a cache of the answers, new versions when a tender changes, hourly closing of expired tenders |
| matcher | Business profile, ranked recommendations with reasons, tender page, saved tenders, feedback and reset |
| notifier | Email alerts for new and for changed tenders, at once or in one email a day, with feedback and unsubscribe links; an alert is not sent twice |
| admin | Failed jobs with replay, summary numbers |

Every endpoint in [api-contracts.md](api-contracts.md) exists, except the two provider webhooks. The OpenAPI document at /api/v1/docs/openapi.json is generated from the code.

## What was checked

| Check | Result |
| :---- | :---- |
| Lint, types, build | Pass |
| Unit tests | 500 pass |
| Integration tests on a real PostgreSQL | 168 pass |
| Web app against this backend | 20 browser tests pass |
| Load test (`npm run test:load`), developer machine with 4 cores | 1,000 tenders ready at once, 1,000 users: 10,000 emails, none twice, the last one after 146 s (target 30 minutes). API at the same time: p95 71 ms, no errors |
| Compiled server on an empty database | Migrations, login and business profile work; the server stops cleanly |

**Not checked on real data:**

- **AI:** the real Claude API has never been called. Tests use a stand-in.
- **OCR:** measured only on pages we made and blurred ourselves (wrong characters: Hindi 2 to 3%, English under 1%), not on real tenders.
- **Portals:** no portal is collected reliably yet. The NIC portals and CPPP did not give their lists to our plugins, uktenders.gov.in asks for a CAPTCHA, and live runs against GeM end with errors. See [collector.md](modules/collector.md#tables-and-build-status).
- **Load of the first stages:** the load test starts at tenders that the AI has read. Portals, documents, OCR and the AI were not put under load.

## What is left

**Needed before real users**

| Work | Why |
| :---- | :---- |
| A portal that is collected reliably | Without one there are no tenders. It needs a browser plugin or agreed access from a portal |
| `ANTHROPIC_API_KEY`, and a check on real tenders | A tender the AI has not read stays hidden from users |
| Deployment | Runs only on a developer machine: server, domain, HTTPS, email provider, storage and backups are not set up |
| Package warnings | `npm audit` reports 8 high and 1 moderate, all through cheerio, which reads portal pages. Most are about pages that use too much CPU. The fix npm offers is a downgrade to an old version, so wait for a new cheerio release |

**Later**

- WhatsApp alerts and the provider webhooks (needs a provider and approved templates)
- Matching with embeddings. Today words are compared, so a Hindi tender matches an English profile only through the AI's English keywords
- A fallback channel
- Finding the same tender on two portals ([duplicate-detection.md](duplicate-detection.md))
- LGD codes for places, fonts other than Kruti Dev
- Grants, auctions and private RFPs

## Run it

See [Getting started](../README.md#getting-started), then start the web app from its own repository. A new database has no tenders, so the dashboard is empty until a source is active and the AI key is set. To show the app without them, run `npm run seed:demo`: it adds 15 made-up tenders marked DEMO.
