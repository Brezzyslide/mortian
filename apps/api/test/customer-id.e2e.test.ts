import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { SandboxCollections, SandboxMessaging } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { base32Decode, hotp, IdentityService, totpStep, type STAFF_ROLES } from '@project/identity';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/main.js';

/** The customer ID check over HTTP, with the check switched on as it is in staging and production. */
const messaging = new SandboxMessaging();
let db: TestDatabase;
let app: INestApplication;
let http: ReturnType<typeof request>;
const tokens: Record<string, string> = {};
const NIN = '70123456789';

const config = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL,
  AUTH_JWT_SECRET: randomBytes(32).toString('base64'),
  AUTH_OTP_PEPPER: randomBytes(32).toString('base64'),
  AUTH_FIELD_KEY: randomBytes(32).toString('base64'),
  REQUIRE_SIGNED_CONTRACT: 'false',
  REQUIRE_APPLICATION: 'false', // in-app application covered in applications.e2e
  REQUIRE_BVN: 'false',
  COLLECTIONS_WEBHOOK_SECRET: 'e2e-id-check-secret-1',
});
const bearer = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`photo ${tag}`)]);

async function staff(name: string, roles: (typeof STAFF_ROLES)[number][]) {
  const email = `${name}@example.com`;
  const password = `${name}-password-123`;
  await app.get(IdentityService).createStaffMember({ email, fullName: name, password, roles, grantedBy: null });
  const s1 = await http.post('/v1/auth/staff/login').send({ email, password });
  const s2 = await http.post('/v1/auth/staff/mfa').send({ challengeId: s1.body.challengeId, code: hotp(base32Decode(s1.body.enrolment.secret), totpStep(new Date())) });
  tokens[name] = s2.body.accessToken;
}

async function customer(name: string, local: string) {
  const r1 = await http.post('/v1/auth/otp/request').send({ phone: local });
  const code = messaging.lastTo(`+234${local.slice(1)}`)!.vars['code'];
  const r2 = await http.post('/v1/auth/otp/verify').send({ challengeId: r1.body.challengeId, code });
  tokens[name] = r2.body.accessToken;
}

const upload = (who: string, kind: string, tag: string, headers: Record<string, string> = {}) => {
  let r = http.post(`/v1/me/documents?kind=${kind}`).set(bearer(who)).set('content-type', 'image/jpeg');
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(jpeg(tag));
};
const review = (who: string, id: string, body: Record<string, unknown>) => http.post(`/v1/admin/documents/${id}/review`).set(bearer(who)).send(body);

// Everything the app writes to the console while these tests run, to prove the ID number never appears.
const output: string[] = [];
const spies: { mockRestore(): void }[] = [];

beforeAll(async () => {
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spies.push(vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void output.push(a.map(String).join(' '))));
  }
  db = await createTestDatabase();
  app = await createApp(config, { pool: db.pool, messaging, collections: new SandboxCollections(config.COLLECTIONS_WEBHOOK_SECRET) });
  await app.init();
  http = request(app.getHttpServer());
  await staff('root', ['super_admin']);
  await staff('uw', ['underwriter']);
  await staff('mgr', ['manager']);
  await customer('ada', '08051112222');
  await http.post('/v1/admin/lending/tiers/seed-placeholders').set(bearer('root')).expect(200);
  await http.post('/v1/admin/lending/products/motorcycle_ride_to_own/live').set(bearer('root')).send({ live: true }).expect(200);
  await http.post('/v1/me/profile').set(bearer('ada')).send({ fullName: 'Adaeze Okafor' }).expect(200);
});
afterAll(async () => {
  for (const s of spies) s.mockRestore();
  await app?.close();
  await db?.drop().catch(() => undefined);
});

describe('customer ID check over HTTP', () => {
  let reference: string;
  let ninId: string;
  const responses: string[] = [];

  it('the ID needs its number and the printed name; the selfie must come from the camera', async () => {
    expect((await upload('ada', 'national_id', 'n0', { 'x-document-number': NIN }).expect(422)).body.error).toBe('invalid_details');
    expect((await upload('ada', 'other', 'o0').expect(422)).body.error).toBe('invalid_details');
    expect((await upload('ada', 'id_selfie', 's0').expect(422)).body.error).toBe('camera_required');

    const nin = await upload('ada', 'national_id', 'n1', { 'x-document-number': NIN, 'x-document-name': encodeURIComponent('Ngozi Ézè') }).expect(201);
    responses.push(JSON.stringify(nin.body));
    expect(nin.body).toMatchObject({ numberLast4: '6789', nameOnDocument: 'Ngozi Ézè' });
    ninId = nin.body.id;
    const cam = { 'x-capture-at': new Date().toISOString(), 'x-capture-lat': '9.0333', 'x-capture-lng': '7.5833' };
    await upload('ada', 'id_selfie', 's1', cam).expect(201);
    await upload('ada', 'proof_of_address', 'p1').expect(201);

    const mine = await http.get('/v1/me/identity').set(bearer('ada')).expect(200);
    responses.push(JSON.stringify(mine.body));
    expect(mine.body).toMatchObject({ complete: false, idKind: 'national_id', items: { id: { state: 'submitted' }, id_back: { state: 'accepted' } } });
  });

  it('approval waits for the ID check, and staff see the names side by side', async () => {
    const a = await http.post('/v1/me/applications').set(bearer('ada')).send({ productCode: 'motorcycle_ride_to_own' }).expect(201);
    reference = a.body.reference;
    const refused = await http.post(`/v1/admin/lending/accounts/${reference}/approve`).set(bearer('uw')).send({ tier: 'B', assetPriceKobo: '150000000' }).expect(409);
    expect(refused.body).toMatchObject({ error: 'identity_incomplete', message: expect.stringMatching(/current ID/) });

    const id = await http.get(`/v1/admin/lending/accounts/${reference}/identity`).set(bearer('uw')).expect(200);
    responses.push(JSON.stringify(id.body));
    expect(id.body.names).toMatchObject({ profile: 'Adaeze Okafor', onId: 'Ngozi Ézè', idMatch: 'mismatch' });
    expect(id.body.bvnCheck).toBe('not_run');
    await http.get(`/v1/admin/lending/accounts/${reference}/identity`).set(bearer('ada')).expect(403);
  });

  it('a mismatched name is accepted only by a manager, with a reason, and the reason is kept', async () => {
    expect((await review('uw', ninId, { decision: 'accepted' }).expect(403)).body.error).toBe('name_mismatch');
    expect((await review('mgr', ninId, { decision: 'accepted' }).expect(403)).body.error).toBe('name_mismatch');
    const ok = await review('mgr', ninId, { decision: 'accepted', nameOverrideReason: 'Name changed by marriage; certificate seen in person' }).expect(200);
    responses.push(JSON.stringify(ok.body));
    expect(ok.body.nameOverrideReason).toMatch(/marriage/);

    const docs = (await http.get(`/v1/admin/lending/accounts/${reference}/documents`).set(bearer('uw')).expect(200)).body.documents as { id: string; kind: string }[];
    responses.push(JSON.stringify(docs));
    for (const d of docs.filter((x) => x.id !== ninId)) await review('uw', d.id, { decision: 'accepted' }).expect(200);

    const approved = await http.post(`/v1/admin/lending/accounts/${reference}/approve`).set(bearer('uw')).send({ tier: 'B', assetPriceKobo: '150000000' });
    expect(approved.status).toBe(200);
  });

  it('the full ID number is never in a response, the audit trail or the console', async () => {
    const audit = await db.pool.query(`SELECT details::text AS d FROM audit_event`);
    for (const text of [...responses, ...audit.rows.map((r) => r.d as string), ...output]) expect(text).not.toContain(NIN);
  });
});
