# Nivida Backend — Coding Guidelines

These rules keep the code in this repo consistent, whoever writes it. They follow the design in `architecture.md`, `backend-lld.md` and the module documents. If a rule gets in the way, raise it in the PR instead of quietly breaking it.

## 1. TypeScript

- `strict: true`. No `any`; use `unknown` and narrow it. No `@ts-ignore` without a comment saying why.
- Prefer `type` for data shapes and `interface` for contracts that a class or plugin implements (`CollectorPlugin`, `Stage`, `AlertChannel`, `Queue`).
- Use `const` by default. No default exports; use named exports.
- Keep functions small. If a function needs a comment to explain what each half does, split it.
- Async code uses `async/await`, never `.then` chains. Never leave a promise floating; ESLint `no-floating-promises` is on.

## 2. Naming

| What | Style | Example |
| --- | --- | --- |
| Files | kebab-case with the layer as suffix | `matcher.service.ts`, `db-queue.ts` |
| Variables, functions | camelCase, verbs for functions | `getRecommendations`, `signFeedbackToken` |
| Types, interfaces, classes | PascalCase | `TenderContext`, `FetchResult` |
| Constants | UPPER_SNAKE_CASE | `MAX_RETRIES` |
| DB tables and columns | snake_case, plural table names | `tender_versions.created_at` |
| Queue topics | `<module>.<event>` in past tense | `tender.collected`, `tender.amended` |
| Error codes | UPPER_SNAKE_CASE, from api-contracts.md only | `TENDER_NOT_FOUND` |
| Metrics | `nivida_` prefix, base units, `_total` for counters | `nivida_alerts_sent_total` |

## 3. Layers and where code goes

| Layer | Put here | Never put here |
| --- | --- | --- |
| `*.router.ts` | Path, method, middleware list, call the service, send the response | Business rules, SQL, try/catch for expected errors |
| `*.middleware.ts` | Auth, admin check, zod validation, rate limit, signature checks | Business rules, SQL |
| `*.service.ts` | Use cases, rules, job handlers, transactions, publishing to the queue | SQL, `req`/`res` objects, HTTP status codes |
| `*.repository.ts` | Plain parameterised SQL, mapping rows to types | Business rules, calls to other modules |

- A module's public API is its `index.ts`. Other modules import only from there.
- Each module exports a `create<Module>Module(db, queue, ...)` function that wires repository, service and router. Tests use it to pass fakes.
- Shared code goes in `src/shared/` only when at least two modules need it.

## 4. Errors

- Services return `Result<T, AppError>` (neverthrow). Throw only for bugs, never for expected cases like "not found" or "invalid OTP".
- Error types live in `src/shared/utils/errors.ts`. Each one has a `code` from the error code table in `api-contracts.md` and maps to one HTTP status.
- Routers pass errors to the error middleware. Only the error middleware builds error responses.
- Error messages are written for the user and come from `api-contracts.md`. Internal details go to the log, never to the response.

```ts
// matcher.service.ts
async giveFeedback(userId: number, input: FeedbackInput): Promise<Result<FeedbackResult, AppError>> {
  const tender = await this.repo.findTender(input.tender_id);
  if (!tender) return err(new NotFoundError('TENDER_NOT_FOUND'));
  ...
}

// matcher.router.ts
router.post('/feedback', auth, validate(feedbackSchema), async (req, res, next) => {
  const result = await service.giveFeedback(req.user.id, req.body);
  result.match((data) => res.status(201).json(data), next);
});
```

## 5. Validation

- Every request body, query and path param is validated with a zod schema in the `validate` middleware. Services trust their input types.
- Schemas live next to the router, in `<module>.schemas.ts`. This holds for request and response schemas. The OpenAPI document is generated from them, so a schema change is an API change: update `api-contracts.md` in the same PR. A new endpoint is also added to `<module>.openapi.ts`; a test fails when it is missing.
- Validate env vars in `config/env.ts` at start-up and fail fast.

## 6. Database

- Plain SQL with `pg` parameters (`$1, $2`). Never build SQL with string concatenation.
- One transaction per request or job, using the helper in `database/db.ts`. A data change and its `queue_jobs` row commit together.
- Every new table or column comes in a new numbered migration in `database/migrations/`. Never edit a merged migration.
- Add an index with the query that needs it, and say in the PR which query it is for.

## 7. Queue jobs

- Publish only through the `Queue` interface.
- Job handlers must be idempotent: running the same job twice must not send two alerts or create two rows. Use the idempotency keys from the LLD.
- Payloads carry IDs, not whole objects, plus a `correlation_id` for logs.
- A handler either succeeds, returns a retryable error, or a permanent error that sends the job to the DLQ. Never swallow an error.

## 8. Logging and metrics

- Use the winston logger from `shared/utils/logger.ts`, never `console.log`.
- Log in JSON with `request_id` or `correlation_id`. Log levels: `error` needs action, `warn` is unusual but handled, `info` for important business events, `debug` for development.
- Never log OTPs, tokens, cookies, phone numbers, full emails or document contents.
- Add metrics only from `metrics-and-alerts.md`, with the same names and labels.

## 9. Security

- Auth is the JWT in the `nv_session` HttpOnly cookie. Admin routes always use the admin middleware.
- Webhooks and feedback links are checked with HMAC signatures before anything else.
- OTPs are stored hashed (bcryptjs). Secrets come only from env vars.
- Rate limits on auth and feedback routes as in `api-contracts.md`.

## 10. Tests

| Level | Location | What | Rules |
| --- | --- | --- | --- |
| Unit | `tests/unit/` | Services, middleware, plugins, stages | Fake repository, queue and clients; no network, no DB; fast |
| Integration | `tests/integration/` | Repositories, migrations, routes with a real DB, queue retry/DLQ | Testcontainers PostgreSQL + pgvector, Supertest, nock |
| E2E | `tests/e2e/` | Main journeys on the docker stack | Fake portal and fake AI |

- Test file name matches the file under test: `matcher.service.test.ts`.
- Test names describe behaviour: `it('returns TENDER_NOT_FOUND when the tender does not exist')`.
- Use builder functions for test data (`aTender({ status: 'open' })`) and saved portal pages in `tests/fixtures/`.
- Every bug fix comes with a test that fails without the fix.
- Coverage: at least 85% for services and middleware, 75% overall. A PR may not lower it.

## 11. Formatting and lint

- Prettier (2 spaces, single quotes, semicolons, 100 columns) and ESLint run in CI and on commit.
- ESLint import rules enforce the layer and module boundaries. Do not disable them in a file to make an import work.

## 12. Git and pull requests

- Branch from `main`: `feat/<short-name>`, `fix/<short-name>`, `docs/<short-name>`, `chore/<short-name>`.
- Commit messages: `type(scope): what changed`, for example `feat(matcher): add feedback endpoint` or `fix(queue): retry after restart`. Types: feat, fix, docs, test, refactor, chore.
- One PR = one task. Describe what changed, how it was tested, and link the LLD section.
- CI (lint, typecheck, unit, integration) must be green, and one review is needed before merge.
- Never commit `.env`, keys, dumps or real user data.

## 13. Pull request checklist

- [ ] Follows the layer and module rules
- [ ] Error codes and messages match `api-contracts.md`
- [ ] New env vars added to `.env.example`
- [ ] Migration added for any DB change
- [ ] Tests added or updated, all passing
- [ ] Docs updated if the design or API changed
