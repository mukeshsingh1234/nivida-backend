import type { Router } from 'express';
import { Registry } from 'prom-client';
import request from 'supertest';

import { createApp } from '../../src/app';
import type { Db } from '../../src/database/db';
import { createAccountsModule } from '../../src/modules/accounts';
import { createAdminModule } from '../../src/modules/admin';
import { createCollectorModule } from '../../src/modules/collector';
import { createMatcherModule } from '../../src/modules/matcher';
import { createNotifierModule } from '../../src/modules/notifier';
import { createApiDocument } from '../../src/openapi';
import { createMetrics } from '../../src/shared/metrics/metrics';
import { signSessionToken } from '../../src/shared/utils/session-token';
import { FakeQueue } from '../helpers/fake-queue';
import { silenceLogger } from '../helpers/silence-logger';

silenceLogger();

const SECRET = 'unit-test-secret-that-is-32-chars-long';
type Operation = {
  security: object[];
  parameters?: { name: string; in: string; required: boolean }[];
  requestBody?: { required: boolean };
  responses: Record<string, { content?: Record<string, { schema: { $ref?: string } }> }>;
};
type Document = {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const document = createApiDocument('1.2.3') as unknown as Document;

/** The real routers. No request gets past the checks, so nothing reaches the database. */
const db = { query: () => Promise.reject(new Error('no database here')) } as unknown as Db;
const queue = new FakeQueue();
const unused = {} as never;
const mailer = { send: () => Promise.resolve() };
const routers: Router[] = [
  createAccountsModule(db, { mailer, jwtSecret: SECRET, registry: new Registry() }).router,
  createCollectorModule(db, {
    jwtSecret: SECRET,
    queue,
    registry: new Registry(),
    plugins: [],
  }).router,
  createMatcherModule(db, { queue, registry: new Registry(), jwtSecret: SECRET, tenders: unused })
    .router,
  createNotifierModule(db, {
    queue,
    registry: new Registry(),
    mailer,
    accounts: unused,
    tenders: unused,
    matcher: unused,
    webUrl: '',
    apiUrl: '',
    linkSecret: SECRET,
  }).router,
  createAdminModule(db, {
    jwtSecret: SECRET,
    accounts: unused,
    collector: unused,
    notifier: unused,
  }).router,
];
const app = createApp({
  env: { FRONTEND_ORIGIN: 'http://localhost:3000', JSON_BODY_LIMIT: '100kb', APP_VERSION: 't' },
  metrics: createMetrics({ version: 't', commit: 't' }),
  checkDb: () => Promise.resolve(true),
  apiRouters: routers,
  apiDocument: document,
});

const operations = Object.entries(document.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({ method, path, operation })),
);

describe('OpenAPI document', () => {
  it('has exactly the routes the API has', () => {
    const routes = routers.flatMap((router) =>
      router.stack.flatMap(({ route }) =>
        route
          ? route.stack.map(({ method }) => `${method} ${route.path.replace(/:(\w+)/g, '{$1}')}`)
          : [],
      ),
    );
    expect(operations.map(({ method, path }) => `${method} ${path}`).sort()).toEqual(
      [...new Set(routes)].sort(),
    );
  });

  it.each(operations)(
    '$method $path: says who may call it',
    async ({ method, path, operation }) => {
      const call = (cookie = '') =>
        request(app)
          [method as 'get'](`/api/v1${path.replace(/\{\w+\}/g, 'x')}`)
          .set('Cookie', cookie);
      const user = `nv_session=${signSessionToken({ id: 1, role: 'user' }, SECRET)}`;
      const needsSession = operation.security.length > 0;
      expect((await call()).status === 401).toBe(needsSession);
      expect('401' in operation.responses).toBe(needsSession);
      if (needsSession) {
        expect((await call(user)).status === 403).toBe('403' in operation.responses);
      }
    },
  );

  it('names every path parameter', () => {
    for (const { path, operation } of operations) {
      const names = (operation.parameters ?? []).filter((p) => p.in === 'path');
      expect(names.map(({ name }) => `{${name}}`)).toEqual(path.match(/\{\w+\}/g) ?? []);
      expect(names.every(({ required }) => required)).toBe(true);
    }
  });

  it('resolves every reference', () => {
    const text = JSON.stringify(document);
    expect(text).not.toContain('$defs');
    for (const [, name] of text.matchAll(/#\/components\/schemas\/(\w+)/g)) {
      expect(document.components.schemas).toHaveProperty(name!);
    }
  });

  it('describes input as it is sent and answers as they come back', () => {
    const { BusinessProfileInput, BusinessProfile, Error: error } = document.components.schemas;
    expect(BusinessProfileInput!.required).toEqual(['description', 'states']);
    expect(BusinessProfile!.required).toContain('types');
    expect(error).toMatchObject({ required: ['error'] });
    const runs = document.paths['/admin/sources/{id}/runs']!.get!;
    expect(runs.parameters).toContainEqual(
      expect.objectContaining({ name: 'limit', in: 'query', required: false }),
    );
    expect(document.paths['/f/{token}']!.post!.requestBody!.required).toBe(false);
    expect(document.paths['/feedback']!.post!.requestBody!.required).toBe(true);
  });

  it('is served without a session', async () => {
    const res = await request(app).get('/api/v1/docs/openapi.json').expect(200);
    expect(res.body).toMatchObject({ openapi: '3.1.0', info: { version: '1.2.3' } });
  });
});
