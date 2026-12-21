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

Setup steps will be added in Phase 1 (Foundation). The plan is:

```
cp .env.example .env
docker compose up -d
npm install
npm run migrate
npm run dev
```

## Status

Phase 1 — Foundation, not started.
