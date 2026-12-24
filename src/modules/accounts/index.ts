import type { Router } from 'express';
import type { Registry } from 'prom-client';

import type { Db } from '../../database/db';
import type { Mailer } from '../../shared/email/mailer';
import { createAccountsMetrics } from './accounts.metrics';
import { AccountsRepository } from './accounts.repository';
import { createAccountsRouter } from './accounts.router';
import { AccountsService } from './accounts.service';
import type { AccountsServiceDeps } from './accounts.service';

export { accountsEndpoints } from './accounts.openapi';
export type { AccountsService, AlertChannel, UnsubscribeVia, User } from './accounts.service';

export type AccountsModuleDeps = {
  mailer: Mailer;
  jwtSecret: string;
  registry: Registry;
} & Pick<AccountsServiceDeps, 'otpHashRounds' | 'now' | 'generateCode'>;

export type AccountsModule = { router: Router; service: AccountsService };

/** Wires the accounts module: repository -> service -> router. */
export function createAccountsModule(db: Db, deps: AccountsModuleDeps): AccountsModule {
  const metrics = createAccountsMetrics(deps.registry);
  const repo = new AccountsRepository(db);
  const service = new AccountsService({
    db,
    repo,
    metrics,
    mailer: deps.mailer,
    jwtSecret: deps.jwtSecret,
    ...(deps.otpHashRounds !== undefined ? { otpHashRounds: deps.otpHashRounds } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.generateCode ? { generateCode: deps.generateCode } : {}),
  });
  const router = createAccountsRouter({
    service,
    jwtSecret: deps.jwtSecret,
    onOtpRateLimited: () => metrics.otpRequests.inc({ outcome: 'rate_limited' }),
  });
  return { router, service };
}
