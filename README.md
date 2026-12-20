# nivida-backend

Backend for **Nivida**, a tender alert platform: it collects government tenders from public portals, reads them and their documents with AI, matches them to the businesses they fit, and sends alerts on WhatsApp and email that get better with user feedback.

This is a modular monolith in TypeScript (Node.js 22, Express 5, PostgreSQL 16 + pgvector). The web app lives in the separate repo `nivida-frontend`.

## Documents

- [Architecture Document](docs/architecture.md): the whole system
- [Backend Low Level Design](docs/backend-lld.md): how this repo is built, API contracts, metrics, duplicate detection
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
