import { Registry } from 'prom-client';

import type { Db, DbClient } from '../../../../src/database/db';
import { createAccountsMetrics } from '../../../../src/modules/accounts/accounts.metrics';
import type { AccountsRepository } from '../../../../src/modules/accounts/accounts.repository';
import { AccountsService } from '../../../../src/modules/accounts/accounts.service';
import type { OtpRecord, User } from '../../../../src/modules/accounts/accounts.types';
import { verifySessionToken } from '../../../../src/shared/utils/session-token';
import { FakeMailer } from '../../../helpers/fake-mailer';
import { silenceLogger } from '../../../helpers/silence-logger';

silenceLogger();

const SECRET = 'unit-test-secret-that-is-at-least-32-chars';
const EMAIL = 'owner@sharmabuilders.in';

/** In-memory users and otp_codes with the same rules as the SQL. */
class FakeRepo {
  otps = new Map<string, OtpRecord>();
  users: User[] = [];

  findOtp(email: string) {
    return Promise.resolve(this.otps.get(email));
  }
  findOtpForUpdate(_tx: DbClient, email: string) {
    return this.findOtp(email);
  }
  saveOtp(email: string, codeHash: string, expiresAt: Date) {
    const old = this.otps.get(email);
    this.otps.set(email, {
      email,
      codeHash,
      expiresAt,
      failedAttempts: old?.failedAttempts ?? 0,
      lockedUntil: old?.lockedUntil ?? null,
    });
    return Promise.resolve();
  }
  setOtpFailures(_tx: DbClient, email: string, failedAttempts: number, lockedUntil: Date | null) {
    const otp = this.otps.get(email);
    if (otp) this.otps.set(email, { ...otp, failedAttempts, lockedUntil });
    return Promise.resolve();
  }
  deleteOtp(_tx: DbClient, email: string) {
    this.otps.delete(email);
    return Promise.resolve();
  }
  findOrCreateUser(_tx: DbClient, email: string) {
    const existing = this.users.find((u) => u.email === email);
    if (existing) return Promise.resolve({ user: existing, created: false });
    const user: User = {
      id: this.users.length + 1,
      email,
      name: null,
      phone: null,
      role: 'user',
      createdAt: new Date('2026-12-18T06:10:00Z'),
    };
    this.users.push(user);
    return Promise.resolve({ user, created: true });
  }
  findUserById(id: number) {
    return Promise.resolve(this.users.find((u) => u.id === id));
  }
  updateUser(id: number, fields: { name?: string | null; phone?: string | null }) {
    const user = this.users.find((u) => u.id === id);
    if (!user) return Promise.resolve(undefined);
    if (fields.phone && this.users.some((u) => u.id !== id && u.phone === fields.phone)) {
      return Promise.resolve('phone_taken' as const);
    }
    Object.assign(user, fields);
    return Promise.resolve(user);
  }
}

/** Transactions do nothing in memory; the fake repo writes straight away. */
const fakeDb = {
  connect: () => Promise.resolve({ query: () => Promise.resolve({}), release: () => undefined }),
} as unknown as Db;

function setup() {
  const repo = new FakeRepo();
  const mailer = new FakeMailer();
  const registry = new Registry();
  let clock = new Date('2026-12-20T09:00:00Z');
  let nextCode = 100_000;
  const service = new AccountsService({
    db: fakeDb,
    repo: repo as unknown as AccountsRepository,
    mailer,
    metrics: createAccountsMetrics(registry),
    jwtSecret: SECRET,
    otpHashRounds: 4,
    now: () => clock,
    generateCode: () => String((nextCode += 1)),
  });
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };
  const metric = (name: string) => registry.getSingleMetricAsString(name);
  return { service, repo, mailer, advance, metric };
}

const MINUTE = 60_000;

describe('AccountsService.requestOtp', () => {
  it('emails a 6-digit code valid for 600 seconds', async () => {
    const { service, mailer } = setup();
    const result = await service.requestOtp(EMAIL);
    expect(result._unsafeUnwrap()).toEqual({ expiresIn: 600 });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: EMAIL, subject: 'Your Nivida sign-in code' });
    expect(mailer.lastCodeFor(EMAIL)).toMatch(/^\d{6}$/);
  });

  it('stores only a bcrypt hash of the code', async () => {
    const { service, repo, mailer } = setup();
    await service.requestOtp(EMAIL);
    const stored = repo.otps.get(EMAIL);
    expect(stored?.codeHash).toMatch(/^\$2[aby]\$/);
    expect(stored?.codeHash).not.toContain(mailer.lastCodeFor(EMAIL));
  });

  it('sends no new code while the email is locked, but answers the same', async () => {
    const { service, mailer, repo } = setup();
    await service.requestOtp(EMAIL);
    repo.otps.get(EMAIL)!.lockedUntil = new Date('2026-12-20T09:10:00Z');
    const result = await service.requestOtp(EMAIL);
    expect(result._unsafeUnwrap()).toEqual({ expiresIn: 600 });
    expect(mailer.sent).toHaveLength(1);
  });

  it('counts sent codes in nivida_otp_requests_total', async () => {
    const { service, metric } = setup();
    await service.requestOtp(EMAIL);
    expect(await metric('nivida_otp_requests_total')).toContain('outcome="sent"} 1');
  });
});

describe('AccountsService.verifyOtp', () => {
  it('creates the user on the first login and returns a session token', async () => {
    const { service, mailer, repo, metric } = setup();
    await service.requestOtp(EMAIL);
    const result = await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL));
    const login = result._unsafeUnwrap();
    expect(login.isNew).toBe(true);
    expect(login.user).toMatchObject({ id: 1, email: EMAIL, role: 'user' });
    expect(verifySessionToken(login.token, SECRET)).toEqual({ id: 1, role: 'user' });
    expect(repo.otps.has(EMAIL)).toBe(false);
    expect(await metric('nivida_logins_total')).toContain('outcome="success"} 1');
  });

  it('says is_new = false for a returning user', async () => {
    const { service, mailer } = setup();
    await service.requestOtp(EMAIL);
    await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL));
    await service.requestOtp(EMAIL);
    const login = (await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL)))._unsafeUnwrap();
    expect(login.isNew).toBe(false);
    expect(login.user.id).toBe(1);
  });

  it('cannot use the same code twice', async () => {
    const { service, mailer } = setup();
    await service.requestOtp(EMAIL);
    const code = mailer.lastCodeFor(EMAIL);
    await service.verifyOtp(EMAIL, code);
    expect((await service.verifyOtp(EMAIL, code))._unsafeUnwrapErr().code).toBe('OTP_INVALID');
  });

  it('returns OTP_INVALID for a wrong code', async () => {
    const { service, metric } = setup();
    await service.requestOtp(EMAIL);
    const error = (await service.verifyOtp(EMAIL, '000000'))._unsafeUnwrapErr();
    expect(error).toMatchObject({ code: 'OTP_INVALID', status: 400 });
    expect(await metric('nivida_logins_total')).toContain('outcome="invalid"} 1');
  });

  it('returns OTP_INVALID when no code was requested', async () => {
    const { service } = setup();
    expect((await service.verifyOtp(EMAIL, '123456'))._unsafeUnwrapErr().code).toBe('OTP_INVALID');
  });

  it('returns OTP_INVALID for a right code older than 10 minutes', async () => {
    const { service, mailer, advance } = setup();
    await service.requestOtp(EMAIL);
    advance(10 * MINUTE);
    const error = (await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL)))._unsafeUnwrapErr();
    expect(error.code).toBe('OTP_INVALID');
  });

  it('only accepts the newest code', async () => {
    const { service, mailer } = setup();
    await service.requestOtp(EMAIL);
    const first = mailer.lastCodeFor(EMAIL);
    await service.requestOtp(EMAIL);
    expect((await service.verifyOtp(EMAIL, first))._unsafeUnwrapErr().code).toBe('OTP_INVALID');
    expect((await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL))).isOk()).toBe(true);
  });

  it('locks the email for 15 minutes on the 5th wrong code in a row', async () => {
    const { service, mailer, metric } = setup();
    await service.requestOtp(EMAIL);
    const codes = [];
    for (let i = 0; i < 5; i += 1) {
      codes.push((await service.verifyOtp(EMAIL, '000000'))._unsafeUnwrapErr().code);
    }
    expect(codes).toEqual([
      'OTP_INVALID',
      'OTP_INVALID',
      'OTP_INVALID',
      'OTP_INVALID',
      'OTP_LOCKED',
    ]);
    // Even the right code is refused while locked.
    const locked = (await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL)))._unsafeUnwrapErr();
    expect(locked).toMatchObject({
      code: 'OTP_LOCKED',
      status: 429,
      message: 'Too many wrong codes. Try again in 15 minutes.',
    });
    expect(await metric('nivida_logins_total')).toContain('outcome="locked"} 2');
  });

  it('keeps counting wrong codes across new code requests', async () => {
    const { service } = setup();
    await service.requestOtp(EMAIL);
    for (let i = 0; i < 4; i += 1) await service.verifyOtp(EMAIL, '000000');
    await service.requestOtp(EMAIL);
    expect((await service.verifyOtp(EMAIL, '000000'))._unsafeUnwrapErr().code).toBe('OTP_LOCKED');
  });

  it('lets the user sign in again after the 15 minutes', async () => {
    const { service, mailer, advance } = setup();
    await service.requestOtp(EMAIL);
    for (let i = 0; i < 5; i += 1) await service.verifyOtp(EMAIL, '000000');
    advance(15 * MINUTE);
    await service.requestOtp(EMAIL);
    // A fresh count: one wrong code is not a lock any more.
    expect((await service.verifyOtp(EMAIL, '000000'))._unsafeUnwrapErr().code).toBe('OTP_INVALID');
    expect((await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL))).isOk()).toBe(true);
  });

  it('resets the count after a successful login', async () => {
    const { service, mailer } = setup();
    await service.requestOtp(EMAIL);
    for (let i = 0; i < 4; i += 1) await service.verifyOtp(EMAIL, '000000');
    await service.verifyOtp(EMAIL, mailer.lastCodeFor(EMAIL));
    await service.requestOtp(EMAIL);
    expect((await service.verifyOtp(EMAIL, '000000'))._unsafeUnwrapErr().code).toBe('OTP_INVALID');
  });
});

describe('AccountsService /me', () => {
  async function signedIn() {
    const ctx = setup();
    await ctx.service.requestOtp(EMAIL);
    await ctx.service.verifyOtp(EMAIL, ctx.mailer.lastCodeFor(EMAIL));
    return ctx;
  }

  it('returns the user', async () => {
    const { service } = await signedIn();
    expect((await service.getMe(1))._unsafeUnwrap()).toMatchObject({ id: 1, email: EMAIL });
  });

  it('treats a deleted account as signed out', async () => {
    const { service } = await signedIn();
    expect((await service.getMe(99))._unsafeUnwrapErr().code).toBe('UNAUTHENTICATED');
  });

  it('updates only the given fields and clears a field set to null', async () => {
    const { service } = await signedIn();
    await service.updateMe(1, { name: 'Rakesh Sharma', phone: '+919876543210' });
    const user = (await service.updateMe(1, { phone: null }))._unsafeUnwrap();
    expect(user).toMatchObject({ name: 'Rakesh Sharma', phone: null });
  });

  it('returns PHONE_TAKEN when another user has the number', async () => {
    const { service, repo } = await signedIn();
    repo.users.push({ ...repo.users[0]!, id: 2, email: 'b@example.com', phone: '+919876543210' });
    const error = (await service.updateMe(1, { phone: '+919876543210' }))._unsafeUnwrapErr();
    expect(error).toMatchObject({ code: 'PHONE_TAKEN', status: 409 });
  });
});
