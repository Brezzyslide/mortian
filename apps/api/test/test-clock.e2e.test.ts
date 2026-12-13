import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { SandboxCollections, SandboxMessaging } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { addPeriods, lagosDate } from '@project/finance';
import { base32Decode, hotp, IdentityService, totpStep, type STAFF_ROLES } from '@project/identity';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/main.js';
import { TestClock } from '../src/test-clock.js';

const messaging = new SandboxMessaging();
const dir = mkdtempSync(join(tmpdir(), 'clock-'));
const clockFile = join(dir, 'test-clock.json');
let db: TestDatabase;
let app: INestApplication;
let http: ReturnType<typeof request>;
const tokens: Record<string, string> = {};
const realToday = lagosDate(new Date());

const base = {
  DATABASE_URL: process.env.DATABASE_URL,
  AUTH_JWT_SECRET: randomBytes(32).toString('base64'),
  AUTH_OTP_PEPPER: randomBytes(32).toString('base64'),
  AUTH_FIELD_KEY: randomBytes(32).toString('base64'),
  REQUIRE_SIGNED_CONTRACT: 'false',
  REQUIRE_ID_CHECK: 'false',
  REQUIRE_APPLICATION: 'false', // in-app application covered in applications.e2e
  REQUIRE_BVN: 'false', // BVN at application is covered in bvn.e2e
  REQUIRE_ASSET_AT_HANDOVER: 'false',
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-clock-secret-1',
};
const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });

async function staff(name: string, roles: (typeof STAFF_ROLES)[number][]) {
  const email = `${name}@example.com`;
  const password = `${name}-password-123`;
  await app.get(IdentityService).createStaffMember({ email, fullName: name, password, roles, grantedBy: null });
  const s1 = await http.post('/v1/auth/staff/login').send({ email, password });
  const s2 = await http
    .post('/v1/auth/staff/mfa')
    .send({ challengeId: s1.body.challengeId, code: hotp(base32Decode(s1.body.enrolment.secret), totpStep(new Date())) });
  tokens[name] = s2.body.accessToken;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const config = loadConfig({ ...base, APP_ENV: 'development', TEST_CLOCK_FILE: clockFile });
  app = await createApp(config, { pool: db.pool, messaging, collections: new SandboxCollections(base.COLLECTIONS_WEBHOOK_SECRET) });
  await app.init();
  http = request(app.getHttpServer());
  for (const [n, r] of [['root', ['super_admin']], ['uw', ['underwriter']], ['mgr', ['manager']], ['fin', ['finance']]] as const) await staff(n, [...r]);
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: '08072223333' });
  const code = messaging.lastTo('+2348072223333')!.vars['code'];
  tokens['rider'] = (await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code })).body.accessToken;
  await http.post('/v1/me/profile').set(as('rider')).send({ fullName: 'Tunde Rider' }).expect(200);
});
afterAll(async () => {
  await app?.close();
  await db?.drop().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe('test clock (local development only)', () => {
  let ref: string;
  let acct: string;

  it('is refused by config outside development', () => {
    expect(() => loadConfig({ ...base, APP_ENV: 'test', TEST_CLOCK_FILE: clockFile })).toThrow(/TEST_CLOCK_FILE/);
    expect(() => loadConfig({ ...base, APP_ENV: 'staging', TEST_CLOCK_FILE: clockFile, CONTRACTS_BUCKET: 'b', KYC_BUCKET: 'k' })).toThrow(/TEST_CLOCK_FILE/);
  });

  it('starts at today; only a super admin can see or move it; forward only', async () => {
    const c = await http.get('/v1/admin/dev/clock').set(as('root')).expect(200);
    expect(c.body).toMatchObject({ today: realToday, realToday, offsetDays: 0 });
    await http.get('/v1/admin/dev/clock').set(as('mgr')).expect(403);
    await http.post('/v1/admin/dev/clock/advance').set(as('rider')).send({ days: 1 }).expect(403);
    await http.post('/v1/admin/dev/clock/advance').set(as('root')).send({ days: 0 }).expect(400);
    await http.post('/v1/admin/dev/clock/advance').set(as('root')).send({ days: -3 }).expect(400);
    await http.post('/v1/admin/dev/clock/advance').set(as('root')).send({ days: 61 }).expect(400);
  });

  it('a missed instalment puts the loan in arrears once the clock passes the due date and grace day', async () => {
    await http.post('/v1/admin/lending/tiers/seed-placeholders').set(as('root')).expect(200);
    await http.post('/v1/admin/lending/products/motorcycle_ride_to_own/live').set(as('root')).send({ live: true }).expect(200);
    const a = await http.post('/v1/me/applications').set(as('rider')).send({ productCode: 'motorcycle_ride_to_own' }).expect(201);
    ref = a.body.reference;
    acct = a.body.repaymentAccount.accountNumber;
    await http.post(`/v1/admin/lending/accounts/${ref}/approve`).set(as('uw')).send({ tier: 'B', assetPriceKobo: '150000000' }).expect(200);
    await http.post('/v1/admin/payments/sandbox/simulate').set(as('fin')).send({ accountNumber: acct, amountKobo: '30000000' }).expect(200);
    await http.post(`/v1/admin/lending/accounts/${ref}/activate`).set(as('mgr')).send({}).expect(200);
    const first = (await http.get(`/v1/me/accounts/${ref}`).set(as('rider')).expect(200)).body.next;
    expect(first.dueDate).toBe(addPeriods(realToday, 'daily', 1)); // daily, every day

    // Three days on: the instalments due on days 1 and 2 are missed; day 2 is past the one grace day.
    const r = await http.post('/v1/admin/dev/clock/advance').set(as('root')).send({ days: 3 }).expect(200);
    expect(r.body).toMatchObject({ offsetDays: 3, today: addPeriods(realToday, 'daily', 3), realToday });
    expect(r.body.job.dates.at(-1)).toBe(addPeriods(realToday, 'daily', 3));

    const s = await http.get(`/v1/me/accounts/${ref}`).set(as('rider')).expect(200);
    expect(s.body.status).toBe('in_arrears');
    expect(s.body.missed.instalments).toBe(2);
    expect(s.body.missed.daysOverdue).toBe(2);
    expect(messaging.sent.some((m) => m.to === '+2348072223333' && m.templateId.startsWith('arrears_'))).toBe(true);
  });

  it('paying only the missed instalments leaves it in arrears; paying the quoted amount cures it', async () => {
    const s = (await http.get(`/v1/me/accounts/${ref}`).set(as('rider')).expect(200)).body;
    expect(BigInt(s.missed.toClear)).toBe(BigInt(s.missed.amount) + BigInt(s.outstanding.penalty) + BigInt(s.outstanding.fees));
    expect(s.missed.toClear).toBe(s.arrears.reactivationAmount);
    // short by the penalty: the penalty is paid first, so an instalment stays part-paid
    await http.post('/v1/admin/payments/sandbox/simulate').set(as('fin')).send({ accountNumber: acct, amountKobo: s.missed.amount }).expect(200);
    const short = (await http.get(`/v1/me/accounts/${ref}`).set(as('rider')).expect(200)).body;
    expect(short.status).toBe('in_arrears');
    expect(BigInt(short.missed.toClear)).toBeGreaterThan(0n);
    await http.post('/v1/admin/payments/sandbox/simulate').set(as('fin')).send({ accountNumber: acct, amountKobo: short.missed.toClear }).expect(200);
    await http.post('/v1/admin/dev/clock/advance').set(as('root')).send({ days: 1 }).expect(200);
    const cured = (await http.get(`/v1/me/accounts/${ref}`).set(as('rider')).expect(200)).body;
    expect(cured.status).toBe('active');
    // Daily: the day after catching up, yesterday's instalment is unpaid but inside the grace day,
    // so the account is active and no arrears notice goes out.
    expect(cured.missed.daysOverdue).toBeLessThanOrEqual(1);
    expect(new TestClock(clockFile).offsetDays()).toBe(4);
  });

  it('is off (404) when not configured', async () => {
    const off = await createApp(loadConfig({ ...base, APP_ENV: 'test' }), { pool: db.pool, messaging });
    await off.init();
    await request(off.getHttpServer()).get('/v1/admin/dev/clock').set(as('root')).expect(404);
    await off.close();
  });
});
