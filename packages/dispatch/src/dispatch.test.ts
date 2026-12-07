import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { SandboxCheckout, SandboxMessaging, SandboxRoutes } from '@project/adapters';
import { createTestDatabase, type TestDatabase } from '@project/db';
import { accountBalance, bookNet } from '@project/ledger';
import { DispatchService, dsp, fareFor, PLACEHOLDER_PRICING, QUOTE_TTL_MS } from './service.js';
import { CASH_OVERAGE, CASH_SHORTAGE, OFFICE_DEPOSITS, OfficeCashCountService, OfficeCashService } from './office-cash.js';

let db: TestDatabase;
let now = new Date('2026-12-01T09:00:00Z');
const clock = () => now;
let messaging: SandboxMessaging;
let svc: DispatchService;
const checkout = new SandboxCheckout('dispatch-test-secret');
let staff: string;
let n = 0;

// Mararaba (pickup) to Karu (drop-off), about 3 km apart; riders wait near the pickup.
const MARARABA = { lat: 9.0333, lng: 7.5833, address: 'Mararaba main market' };
const KARU = { lat: 9.0167, lng: 7.5667, address: 'Karu site, plot 12' };
const NEAR = { lat: 9.035, lng: 7.585 };
const FAR = { lat: 9.3, lng: 7.9 };

beforeAll(async () => {
  db = await createTestDatabase();
  staff = (await db.pool.query(`INSERT INTO person (email, full_name) VALUES ('ops@x.com', 'Ops') RETURNING id`)).rows[0].id;
  await db.pool.query(`UPDATE product_setting SET live = true WHERE product_code = 'dispatch'`);
});
afterAll(async () => db?.drop());
beforeEach(async () => {
  now = new Date('2026-12-01T09:00:00Z');
  messaging = new SandboxMessaging();
  svc = new DispatchService(db.pool, new SandboxRoutes(), checkout, messaging, { codePepper: randomBytes(32) }, clock);
  await svc.setPricing(PLACEHOLDER_PRICING, null, true);
});

async function person(name: string) {
  const phone = `+234809${String(++n).padStart(7, '0')}`;
  return (await db.pool.query(`INSERT INTO person (phone, full_name) VALUES ($1, $2) RETURNING id`, [phone, name])).rows[0].id as string;
}

async function activeRider(name = 'Rider') {
  const id = await person(name);
  await svc.applyAsRider(id, { kind: 'own_bike' });
  await db.pool.query(
    `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key, status, reviewed_by, reviewed_at)
     VALUES ($1, 'drivers_licence', 'image/jpeg', 10, $2, $3, 'accepted', $4, now())`,
    [id, randomBytes(32).toString('hex'), `kyc/${id}/${n}.jpg`, staff],
  );
  await svc.decideRider(id, staff, 'active', 'licence checked');
  await svc.setOnline(id, true, NEAR);
  return id;
}

async function booked(paymentMethod: 'cash' | 'in_app' = 'cash') {
  const customer = await person('Sender');
  const q = await svc.quote(customer, MARARABA, KARU);
  const job = await svc.book(customer, { quoteId: q.quoteId, paymentMethod, recipientName: 'Ada Recipient', recipientPhone: '0803 555 0101' });
  return { customer, job, quote: q };
}

function pay(reference: string, amountKobo: string, eventId = `evt-${++n}`) {
  const w = checkout.buildWebhook({ reference, amountKobo, paidAt: now.toISOString(), eventId });
  return svc.paymentReceived(w.body, w.headers);
}

describe('pricing', () => {
  it('charges base plus distance in whole naira, never below the minimum, with commission in kobo', () => {
    expect(fareFor(3900, PLACEHOLDER_PRICING)).toEqual({ fare: 108_500n, commission: 21_700n }); // ₦500 + 3.9km × ₦150 = ₦1,085
    expect(fareFor(100, PLACEHOLDER_PRICING).fare).toBe(100_000n); // minimum ₦1,000
    expect(fareFor(10_001, PLACEHOLDER_PRICING).fare).toBe(200_100n); // ₦2,000.15 rounds up to ₦2,001, never down
  });

  it('a quote expires after 10 minutes, belongs to one customer, and books once', async () => {
    const customer = await person('Sender');
    const q = await svc.quote(customer, MARARABA, KARU);
    expect(q.isPlaceholderPricing).toBe(true);
    const other = await person('Other');
    await expect(svc.book(other, { quoteId: q.quoteId, paymentMethod: 'cash', recipientName: 'Ada', recipientPhone: '08035550101' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(svc.book(customer, { quoteId: q.quoteId, paymentMethod: 'cash', recipientName: 'Ada', recipientPhone: '+447700900000' })).rejects.toMatchObject({ code: 'invalid_phone' });
    await svc.book(customer, { quoteId: q.quoteId, paymentMethod: 'cash', recipientName: 'Ada', recipientPhone: '08035550101' });
    await expect(svc.book(customer, { quoteId: q.quoteId, paymentMethod: 'cash', recipientName: 'Ada', recipientPhone: '08035550101' })).rejects.toMatchObject({ code: 'quote_used' });

    const q2 = await svc.quote(customer, MARARABA, KARU);
    now = new Date(now.getTime() + QUOTE_TTL_MS + 1000);
    await expect(svc.book(customer, { quoteId: q2.quoteId, paymentMethod: 'cash', recipientName: 'Ada', recipientPhone: '08035550101' })).rejects.toMatchObject({ code: 'quote_expired' });
  });

  it('a price change does not change a quote already given', async () => {
    const customer = await person('Sender');
    const before = await svc.quote(customer, MARARABA, KARU);
    await svc.setPricing({ ...PLACEHOLDER_PRICING, perKmKobo: 50_000n }, staff);
    const job = await svc.book(customer, { quoteId: before.quoteId, paymentMethod: 'cash', recipientName: 'Ada', recipientPhone: '08035550101' });
    expect(job.fareKobo).toBe(before.fareKobo);
  });
});

describe('riders', () => {
  it('need an accepted driver’s licence to be activated, by someone else', async () => {
    const id = await person('New Rider');
    await svc.applyAsRider(id, { kind: 'own_bike' });
    await expect(svc.applyAsRider(id, { kind: 'own_bike' })).rejects.toMatchObject({ code: 'already_rider' });
    await expect(svc.setOnline(id, true, NEAR)).rejects.toMatchObject({ code: 'rider_not_active' });
    await expect(svc.decideRider(id, staff, 'active', 'ok')).rejects.toMatchObject({ code: 'licence_not_accepted' });
    await expect(svc.decideRider(id, id, 'active', 'self')).rejects.toMatchObject({ code: 'same_person' });
  });

  it('a financed rider rides only while the bike is with them', async () => {
    const id = await person('Financed Rider');
    const fa = (await db.pool.query(`INSERT INTO finance_account (person_id, product_code, status) VALUES ($1, 'motorcycle_ride_to_own', 'approved') RETURNING id, reference`, [id])).rows[0];
    await expect(svc.applyAsRider(id, { kind: 'financed', financeReference: fa.reference })).rejects.toMatchObject({ code: 'finance_account_not_eligible' });
    await db.pool.query(`UPDATE finance_account SET status = 'active' WHERE id = $1`, [fa.id]);
    await svc.applyAsRider(id, { kind: 'financed', financeReference: fa.reference });
    await db.pool.query(
      `INSERT INTO customer_document (person_id, kind, content_type, size_bytes, sha256, storage_key, status, reviewed_by, reviewed_at)
       VALUES ($1, 'drivers_licence', 'image/jpeg', 10, $2, $3, 'accepted', $4, now())`,
      [id, randomBytes(32).toString('hex'), `kyc/${id}/f.jpg`, staff],
    );
    await svc.decideRider(id, staff, 'active', 'ok');
    await svc.setOnline(id, true, NEAR);
    await db.pool.query(`UPDATE finance_account SET status = 'repossessed' WHERE id = $1`, [fa.id]);
    await expect(svc.setOnline(id, true, NEAR)).rejects.toMatchObject({ code: 'finance_account_not_eligible' });
    expect((await svc.rider(id)).financeReference).toBe(fa.reference);
  });
});

describe('a cash delivery', () => {
  it('nearby riders see it; first to accept wins; codes at pickup and drop-off; the rider then owes the commission', async () => {
    const { customer, job } = await booked('cash');
    expect(job.status).toBe('searching');
    expect(job.pickupCode).toMatch(/^\d{6}$/);
    const a = await activeRider('Rider A');
    const b = await activeRider('Rider B');
    const far = await activeRider('Far Rider');
    await svc.setOnline(far, true, FAR);

    const seen = (await svc.availableJobs(a)).jobs.find((j) => j.reference === job.reference)!;
    expect(seen).toMatchObject({ paymentMethod: 'cash', fareKobo: job.fareKobo });
    expect(BigInt(seen.earningKobo)).toBe((BigInt(job.fareKobo) * 8n) / 10n);
    expect((await svc.availableJobs(far)).jobs.some((j) => j.reference === job.reference)).toBe(false);

    const race = await Promise.allSettled([svc.accept(a, job.reference), svc.accept(b, job.reference)]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rider = race[0]!.status === 'fulfilled' ? a : b;

    const view = await svc.customerView(customer, job.reference);
    expect(view.rider!.phone).toMatch(/^\+234/);

    await expect(svc.pickup(rider, job.reference, '000000', MARARABA)).rejects.toMatchObject({ code: 'code_invalid' });
    await expect(svc.deliver(rider, job.reference, view.deliveryCode!, KARU)).rejects.toMatchObject({ code: 'invalid_status' });
    await svc.pickup(rider, job.reference, view.pickupCode!, MARARABA);
    const sms = messaging.sent.find((m) => m.templateId === 'dispatch_delivery_code')!;
    expect(sms).toMatchObject({ to: '+2348035550101', vars: { reference: job.reference, code: view.deliveryCode } });
    await expect(svc.cancelByCustomer(customer, job.reference, 'changed my mind')).rejects.toMatchObject({ code: 'invalid_status' });

    const done = await svc.deliver(rider, job.reference, view.deliveryCode!, KARU);
    expect(done).toMatchObject({ status: 'delivered', collectCashKobo: job.fareKobo, flaggedFarFromDropoff: false });
    const riderRef = (await svc.rider(rider)).reference;
    const commission = BigInt(job.fareKobo) / 5n;
    expect(await accountBalance(db.pool, dsp.rider(riderRef))).toBe(commission); // rider owes it
    expect((await svc.rider(rider)).earningsBalanceKobo).toBe((-commission).toString());
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);

    const after = await svc.customerView(customer, job.reference);
    expect(after).toMatchObject({ status: 'delivered', pickupCode: null, deliveryCode: null });
    expect(after.rider!.phone).toBeNull();
    expect((await svc.jobEvents(job.reference)).map((e: { kind: string }) => e.kind)).toEqual(['booked', 'accepted', 'picked_up', 'delivered']);
  });

  it('a rider owing more than the limit gets no cash jobs until it is recovered', async () => {
    const rider = await activeRider();
    const ref = (await svc.rider(rider)).reference;
    await db.pool.query(`SELECT 1`);
    // Simulate earlier unpaid cash commissions above the ₦5,000 limit.
    const { postEntry } = await import('@project/ledger');
    await postEntry(db.pool, {
      idempotencyKey: `test-debt:${ref}`,
      source: 'system',
      actorId: 'test',
      occurredAt: now,
      description: 'earlier cash commissions',
      lines: [
        { account: dsp.rider(ref), side: 'debit', amount: 600_000n as never },
        { account: dsp.commission, side: 'credit', amount: 600_000n as never },
      ],
    });
    const cash = await booked('cash');
    const view = await svc.availableJobs(rider);
    expect(view.cashBlocked).toBe(true);
    expect(view.jobs.some((j) => j.reference === cash.job.reference)).toBe(false);
    await expect(svc.accept(rider, cash.job.reference)).rejects.toMatchObject({ code: 'cash_debt_limit' });
    expect((await svc.earnings(rider)).cashBlocked).toBe(true);
  });

  it('codes lock after 5 wrong tries; a rider cannot take their own job or two at once', async () => {
    const rider = await activeRider();
    const own = await svc.quote(rider, MARARABA, KARU);
    const ownJob = await svc.book(rider, { quoteId: own.quoteId, paymentMethod: 'cash', recipientName: 'Me', recipientPhone: '08035550101' });
    await expect(svc.accept(rider, ownJob.reference)).rejects.toMatchObject({ code: 'own_job' });

    const { customer, job } = await booked('cash');
    await svc.accept(rider, job.reference);
    const second = await booked('cash');
    await expect(svc.accept(rider, second.job.reference)).rejects.toMatchObject({ code: 'rider_busy' });
    for (let i = 0; i < 4; i++) await expect(svc.pickup(rider, job.reference, '111111', MARARABA)).rejects.toMatchObject({ code: 'code_invalid' });
    await expect(svc.pickup(rider, job.reference, '111111', MARARABA)).rejects.toMatchObject({ code: 'code_locked' });
    const right = (await svc.customerView(customer, job.reference)).pickupCode!;
    await expect(svc.pickup(rider, job.reference, right, MARARABA)).rejects.toMatchObject({ code: 'code_locked' });
    expect((await svc.jobs('accepted')).find((j: { reference: string }) => j.reference === job.reference)).toMatchObject({ codeLocked: true });
  });

  it('a delivery confirmed far from the drop-off is flagged for review, not refused', async () => {
    const { customer, job } = await booked('cash');
    const rider = await activeRider();
    await svc.accept(rider, job.reference);
    const v = await svc.customerView(customer, job.reference);
    await svc.pickup(rider, job.reference, v.pickupCode!, MARARABA);
    expect((await svc.deliver(rider, job.reference, v.deliveryCode!, MARARABA)).flaggedFarFromDropoff).toBe(true);
    expect((await svc.jobs('delivered')).find((j: { reference: string }) => j.reference === job.reference)).toMatchObject({ flagged: true });
  });
});

describe('an in-app paid delivery', () => {
  it('waits for a verified payment, then the fare is split into rider earnings and commission', async () => {
    const { customer, job } = await booked('in_app');
    expect(job).toMatchObject({ status: 'awaiting_payment', payUrl: expect.stringContaining(job.reference) });
    const rider = await activeRider();
    expect((await svc.availableJobs(rider)).jobs.some((j) => j.reference === job.reference)).toBe(false);

    // wrong amount: held in suspense, the job is not released
    expect(await pay(job.reference, '100')).toMatchObject({ outcome: 'unmatched' });
    expect((await svc.customerView(customer, job.reference)).status).toBe('awaiting_payment');

    expect(await pay(job.reference, job.fareKobo, 'evt-good')).toMatchObject({ outcome: 'paid' });
    expect(await pay(job.reference, job.fareKobo, 'evt-good')).toMatchObject({ outcome: 'duplicate' });
    // a second, different payment for the same job is not counted twice
    expect(await pay(job.reference, job.fareKobo, 'evt-second')).toMatchObject({ outcome: 'unmatched' });
    expect(await accountBalance(db.pool, dsp.prepaid(job.reference))).toBe(-BigInt(job.fareKobo));

    await svc.accept(rider, job.reference);
    const v = await svc.customerView(customer, job.reference);
    await svc.pickup(rider, job.reference, v.pickupCode!, MARARABA);
    await svc.deliver(rider, job.reference, v.deliveryCode!, KARU);
    const fare = BigInt(job.fareKobo);
    const ref = (await svc.rider(rider)).reference;
    expect(await accountBalance(db.pool, dsp.prepaid(job.reference))).toBe(0n);
    expect(-(await accountBalance(db.pool, dsp.rider(ref)))).toBe(fare - fare / 5n);
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);
    // dispatch money never touches the financing book
    const fin = await db.pool.query(`SELECT count(*)::int AS n FROM ledger_line WHERE book = 'financing' AND account_code LIKE '%DJ-%'`);
    expect(fin.rows[0].n).toBe(0);
  });

  it('cancelling a paid job before pickup turns the fare into a refund owed to the customer', async () => {
    const { customer, job } = await booked('in_app');
    await pay(job.reference, job.fareKobo);
    const r = await svc.cancelByCustomer(customer, job.reference, 'no longer needed');
    expect(r).toMatchObject({ status: 'cancelled', refundKobo: job.fareKobo });
    expect(await accountBalance(db.pool, dsp.refund(job.reference))).toBe(-BigInt(job.fareKobo));
    await expect(db.pool.query(`UPDATE dispatch_job SET status = 'searching' WHERE reference = $1`, [job.reference])).rejects.toThrow(/final/);
    // a payment arriving after cancellation is held, not applied
    expect(await pay(job.reference, job.fareKobo)).toMatchObject({ outcome: 'unmatched' });
  });

  it('rejects forged webhooks', async () => {
    const { job } = await booked('in_app');
    const w = checkout.buildWebhook({ reference: job.reference, amountKobo: job.fareKobo, paidAt: now.toISOString(), eventId: 'evt-forged' });
    await expect(svc.paymentReceived(Buffer.from(w.body.toString().replace(job.fareKobo, '1')), w.headers)).rejects.toThrow(/signature/i);
  });
});

describe('the job record', () => {
  it('fare and parties cannot be changed, and history is append-only', async () => {
    const { job } = await booked('cash');
    await expect(db.pool.query(`UPDATE dispatch_job SET fare_kobo = 1 WHERE reference = $1`, [job.reference])).rejects.toThrow(/immutable/);
    await expect(db.pool.query(`DELETE FROM dispatch_job_event`)).rejects.toThrow(/cannot be deleted/);
  });
});

describe('recovering commission owed from cash jobs', () => {
  async function owing(amount: bigint) {
    const rider = await activeRider();
    const ref = (await svc.rider(rider)).reference;
    const { postEntry } = await import('@project/ledger');
    await postEntry(db.pool, {
      idempotencyKey: `test-debt:${ref}`,
      source: 'system',
      actorId: 'test',
      occurredAt: now,
      description: 'earlier cash commissions',
      lines: [
        { account: dsp.rider(ref), side: 'debit', amount: amount as never },
        { account: dsp.commission, side: 'credit', amount: amount as never },
      ],
    });
    return { rider, ref };
  }

  it('a payment link texts the rider; the debt clears only when the payment is confirmed, and cash jobs reopen', async () => {
    const { rider, ref } = await owing(600_000n);
    expect((await svc.availableJobs(rider)).cashBlocked).toBe(true);
    const link = await svc.sendSettlementLink(rider, staff);
    expect(link.amountKobo).toBe(600_000n);
    const sms = messaging.sent.find((m) => m.templateId === 'rider_commission_link' && m.vars['reference'] === link.reference)!;
    expect(sms.vars).toMatchObject({ amount: '₦6,000.00', url: link.payUrl });
    expect((await svc.riderDebt(rider)).owedKobo).toBe(600_000n); // not before payment
    await expect(svc.sendSettlementLink(rider, staff)).rejects.toMatchObject({ code: 'link_open' });

    expect(await pay(link.reference, '600000', 'evt-settle-1')).toMatchObject({ outcome: 'settled', reference: link.reference });
    expect(await pay(link.reference, '600000', 'evt-settle-1')).toMatchObject({ outcome: 'duplicate' });
    const d = await svc.riderDebt(rider);
    expect(d.owedKobo).toBe(0n);
    expect(d.settlements[0]).toMatchObject({ reference: link.reference, status: 'paid', method: 'link' });
    expect(await accountBalance(db.pool, dsp.rider(ref))).toBe(0n);
    expect((await svc.availableJobs(rider)).cashBlocked).toBe(false);
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);
  });

  it('a wrong amount or a payment to a cancelled link is held for finance, not applied', async () => {
    const { rider } = await owing(400_000n);
    const link = await svc.sendSettlementLink(rider, staff, 100_000n);
    expect(await pay(link.reference, '99999')).toMatchObject({ outcome: 'unmatched' });
    expect((await svc.riderDebt(rider)).owedKobo).toBe(400_000n);
    await svc.cancelSettlementLink(link.reference, staff);
    await expect(svc.cancelSettlementLink(link.reference, staff)).rejects.toMatchObject({ code: 'invalid_status' });
    expect(await pay(link.reference, '100000')).toMatchObject({ outcome: 'unmatched' });
    expect((await svc.riderDebt(rider)).owedKobo).toBe(400_000n);
    // a new link can now be sent
    expect((await svc.sendSettlementLink(rider, staff)).amountKobo).toBe(400_000n);
  });

  it('refuses more than is owed, a rider who owes nothing, and staff acting on themselves', async () => {
    const { rider } = await owing(200_000n);
    await expect(svc.sendSettlementLink(rider, staff, 200_001n)).rejects.toMatchObject({ code: 'amount_too_high' });
    await expect(svc.recordOfficeCash(rider, staff, 200_001n, 'RCPT-0001')).rejects.toMatchObject({ code: 'amount_too_high' });
    await expect(svc.recordOfficeCash(rider, staff, 0n, 'RCPT-0002')).rejects.toMatchObject({ code: 'amount_too_high' });
    await expect(svc.sendSettlementLink(rider, rider)).rejects.toMatchObject({ code: 'same_person' });
    const clean = await activeRider();
    await expect(svc.sendSettlementLink(clean, staff)).rejects.toMatchObject({ code: 'nothing_owed' });
    await expect(svc.recordOfficeCash(clean, staff, 100n, 'RCPT-0003')).rejects.toMatchObject({ code: 'nothing_owed' });
  });

  it('cash handed in at the office: recorded against a receipt once, part payments leave the rest owed, records are final', async () => {
    const { rider, ref } = await owing(700_000n);
    const st = await svc.recordOfficeCash(rider, staff, 300_000n, 'RCPT-1001');
    expect(st).toMatchObject({ method: 'office_cash', status: 'paid', amountKobo: 300_000n, receiptNumber: 'RCPT-1001' });
    expect((await svc.riderDebt(rider)).owedKobo).toBe(400_000n);
    expect(await accountBalance(db.pool, dsp.officeCash)).toBeGreaterThanOrEqual(300_000n);
    await expect(svc.recordOfficeCash(rider, staff, 100_000n, 'RCPT-1001')).rejects.toMatchObject({ code: 'receipt_used' });
    await svc.recordOfficeCash(rider, staff, 400_000n, 'RCPT-1002');
    expect(await accountBalance(db.pool, dsp.rider(ref))).toBe(0n);
    await expect(db.pool.query(`UPDATE rider_settlement SET amount_kobo = 1 WHERE reference = $1`, [st.reference])).rejects.toThrow(/final/);
    await expect(db.pool.query(`DELETE FROM rider_settlement WHERE reference = $1`, [st.reference])).rejects.toThrow();
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);
  });

  it('if the payment provider fails to make a link, a new one can be sent', async () => {
    const failing = new DispatchService(
      db.pool,
      new SandboxRoutes(),
      {
        info: checkout.info,
        parseWebhook: () => null,
        parseRefundWebhook: () => null,
        refund: async () => ({ providerRefundId: 'x' }),
        createCharge: async () => {
          throw new Error('provider down');
        },
      },
      messaging,
      { codePepper: randomBytes(32) },
      clock,
    );
    const { rider } = await owing(150_000n);
    await expect(failing.sendSettlementLink(rider, staff)).rejects.toThrow('provider down');
    expect((await svc.sendSettlementLink(rider, staff)).amountKobo).toBe(150_000n);
  });
});

describe('refunding a cancelled paid delivery', () => {
  async function paidJob() {
    const b = await booked('in_app');
    expect(await pay(b.job.reference, b.job.fareKobo)).toMatchObject({ outcome: 'paid' });
    return b;
  }
  const refundOf = async (jobRef: string) =>
    (await db.pool.query(`SELECT f.* FROM dispatch_refund f JOIN dispatch_job j ON j.id = f.job_id WHERE j.reference = $1`, [jobRef])).rows[0];
  function refundEvent(providerRefundId: string, status: 'processed' | 'failed', amountKobo: string, eventId = `evt-${++n}`) {
    const w = checkout.buildRefundWebhook({ providerRefundId, status, amountKobo, eventId, reason: status === 'failed' ? 'card closed' : undefined });
    return svc.paymentReceived(w.body, w.headers);
  }

  it('is asked for as soon as the customer cancels, and moves the books only when the provider confirms, once', async () => {
    const { customer, job } = await paidJob();
    const before = checkout.refunds.length;
    const c = await svc.cancelByCustomer(customer, job.reference, 'changed my mind');
    expect(c).toMatchObject({ status: 'cancelled', refundKobo: job.fareKobo, refundStatus: 'processing' });
    expect(checkout.refunds).toHaveLength(before + 1);
    const sent = checkout.refunds.at(-1)!;
    expect(sent).toMatchObject({ chargeReference: job.reference, amount: BigInt(job.fareKobo), refundReference: `${c.refundReference}-1` });
    expect(await accountBalance(db.pool, dsp.refund(job.reference))).toBe(-BigInt(job.fareKobo)); // owed to the customer
    expect((await svc.customerView(customer, job.reference)).refund).toMatchObject({ status: 'in_progress', amountKobo: job.fareKobo });

    expect(await refundEvent(sent.providerRefundId, 'processed', job.fareKobo, 'evt-rf-1')).toMatchObject({ outcome: 'refunded' });
    expect(await refundEvent(sent.providerRefundId, 'processed', job.fareKobo, 'evt-rf-1')).toMatchObject({ outcome: 'duplicate' });
    expect(await accountBalance(db.pool, dsp.refund(job.reference))).toBe(0n);
    expect((await svc.customerView(customer, job.reference)).refund).toMatchObject({ status: 'refunded' });
    expect(checkout.refunds).toHaveLength(before + 1);
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);
  });

  it('an unpaid job has nothing to refund', async () => {
    const { customer, job } = await booked('in_app');
    const c = await svc.cancelByCustomer(customer, job.reference, 'no longer needed');
    expect(c.refundReference).toBeNull();
    expect(await refundOf(job.reference)).toBeUndefined();
    expect((await svc.customerView(customer, job.reference)).refund).toBeNull();
  });

  it('a definite refusal waits as pending and can be retried; the retry uses a new reference', async () => {
    const { job } = await paidJob();
    checkout.failNextRefund('rejected');
    const c = await svc.cancelByStaff(job.reference, staff, 'rider shortage');
    expect(c.refundStatus).toBe('pending');
    const r = await refundOf(job.reference);
    expect(r).toMatchObject({ status: 'pending', attempts: 1 });
    expect(r.last_error).toMatch(/^Refused/);
    const before = checkout.refunds.length;
    expect(await svc.requestRefund(r.reference, staff)).toMatchObject({ status: 'processing', attempts: 2 });
    expect(checkout.refunds).toHaveLength(before + 1);
    expect(checkout.refunds.at(-1)!.refundReference).toBe(`${r.reference}-2`);
  });

  it('an unknown outcome is never retried automatically; a manager resolves it after checking the provider', async () => {
    const { job } = await paidJob();
    checkout.failNextRefund('unknown');
    await svc.cancelByStaff(job.reference, staff, 'customer unreachable');
    const r = await refundOf(job.reference);
    expect(r.status).toBe('requesting');
    expect(r.last_error).toMatch(/Outcome unknown/);
    const before = checkout.refunds.length;
    expect(await svc.requestRefund(r.reference, staff)).toMatchObject({ status: 'requesting' }); // no-op
    expect(checkout.refunds).toHaveLength(before); // nothing sent again
    // The provider dashboard shows the refund was made: record its id.
    const made = checkout.refunds.at(-1)!.providerRefundId;
    expect(await svc.resolveUnknownRefund(r.reference, staff, made, 'seen on provider dashboard')).toMatchObject({ status: 'processing' });
    expect(await refundEvent(made, 'processed', job.fareKobo)).toMatchObject({ outcome: 'refunded' });
    await expect(svc.resolveUnknownRefund(r.reference, staff, null, 'again')).rejects.toMatchObject({ code: 'invalid_status' });
  });

  it('if the provider has no record of it, it goes back to pending and is asked again', async () => {
    const { job } = await paidJob();
    checkout.failNextRefund('unknown');
    await svc.cancelByStaff(job.reference, staff, 'customer unreachable');
    const r = await refundOf(job.reference);
    expect(await svc.resolveUnknownRefund(r.reference, staff, null, 'not on provider dashboard')).toMatchObject({ status: 'pending' });
    expect(await svc.requestRefund(r.reference, staff)).toMatchObject({ status: 'processing', attempts: 2 });
  });

  it('a failed refund is shown to finance and can be retried; a wrong amount is not booked', async () => {
    const { job } = await paidJob();
    const c = await svc.cancelByStaff(job.reference, staff, 'out of area');
    const first = checkout.refunds.at(-1)!.providerRefundId;
    expect(await refundEvent(first, 'processed', '1')).toMatchObject({ outcome: 'unmatched' });
    expect(await accountBalance(db.pool, dsp.refund(job.reference))).toBe(-BigInt(job.fareKobo));
    expect(await refundEvent(first, 'failed', job.fareKobo)).toMatchObject({ outcome: 'refund_failed' });
    const open = (await svc.refunds()).find((x) => x.reference === c.refundReference)!;
    expect(open).toMatchObject({ status: 'failed', jobReference: job.reference });
    expect(open.lastError).toContain('card closed');
    await svc.requestRefund(c.refundReference!, staff);
    const second = checkout.refunds.at(-1)!.providerRefundId;
    expect(second).not.toBe(first);
    expect(await refundEvent(first, 'processed', job.fareKobo)).toMatchObject({ outcome: 'ignored' }); // the old attempt
    expect(await refundEvent(second, 'processed', job.fareKobo)).toMatchObject({ outcome: 'refunded' });
    expect((await svc.refunds()).some((x) => x.reference === c.refundReference)).toBe(false);
  });

  it('two retries at the same moment send one request', async () => {
    const { job } = await paidJob();
    checkout.failNextRefund('rejected');
    const c = await svc.cancelByStaff(job.reference, staff, 'duplicate booking');
    const before = checkout.refunds.length;
    await Promise.allSettled([svc.requestRefund(c.refundReference!, staff), svc.requestRefund(c.refundReference!, staff)]);
    expect(checkout.refunds).toHaveLength(before + 1);
  });

  it('the database refuses changing a processed refund or skipping steps', async () => {
    const { customer, job } = await paidJob();
    const c = await svc.cancelByCustomer(customer, job.reference, 'test');
    await refundEvent(checkout.refunds.at(-1)!.providerRefundId, 'processed', job.fareKobo);
    await expect(db.pool.query(`UPDATE dispatch_refund SET status = 'failed' WHERE reference = $1`, [c.refundReference])).rejects.toThrow(/cannot go from processed|final/);
    await expect(db.pool.query(`UPDATE dispatch_refund SET amount_kobo = 1 WHERE reference = $1`, [c.refundReference])).rejects.toThrow(/fixed/);
    const other = await paidJob();
    checkout.failNextRefund('rejected');
    const p = await svc.cancelByStaff(other.job.reference, staff, 'test');
    await expect(db.pool.query(`UPDATE dispatch_refund SET status = 'processed' WHERE reference = $1`, [p.refundReference])).rejects.toThrow(/cannot go from pending/);
  });
});

describe('rider earnings totals', () => {
  async function deliverOne() {
    const { customer, job } = await booked('cash');
    const rider = await activeRider();
    await svc.accept(rider, job.reference);
    const v = await svc.customerView(customer, job.reference);
    await svc.pickup(rider, job.reference, v.pickupCode!, MARARABA);
    await svc.deliver(rider, job.reference, v.deliveryCode!, KARU);
    return { rider, job };
  }

  it('counts what the rider earned today and this week (Lagos days), cash or in-app', async () => {
    const saved = now;
    try {
      now = new Date('2026-12-02T09:00:00Z'); // Wednesday in Lagos
      const { rider, job } = await deliverOne();
      const earned = BigInt(job.fareKobo) - BigInt(job.fareKobo) / 5n;
      let e = await svc.earnings(rider);
      expect(e.today).toEqual({ earnedKobo: earned.toString(), trips: 1 });
      expect(e.thisWeek).toEqual({ earnedKobo: earned.toString(), trips: 1 });

      now = new Date('2026-12-03T23:30:00Z'); // already Friday 00:30 in Lagos
      e = await svc.earnings(rider);
      expect(e.today).toEqual({ earnedKobo: '0', trips: 0 });
      expect(e.thisWeek.trips).toBe(1);

      now = new Date('2026-12-07T08:00:00Z'); // next Monday: a new week
      e = await svc.earnings(rider);
      expect(e.thisWeek).toEqual({ earnedKobo: '0', trips: 0 });
    } finally {
      now = saved;
    }
  });
});

describe('banking office cash', () => {
  async function cashIn(amount: bigint, receipt: string) {
    const rider = await activeRider();
    const ref = (await svc.rider(rider)).reference;
    const { postEntry } = await import('@project/ledger');
    await postEntry(db.pool, {
      idempotencyKey: `test-debt:${ref}`,
      source: 'system',
      actorId: 'test',
      occurredAt: now,
      description: 'earlier cash commissions',
      lines: [
        { account: dsp.rider(ref), side: 'debit', amount: amount as never },
        { account: dsp.commission, side: 'credit', amount: amount as never },
      ],
    });
    await svc.recordOfficeCash(rider, staff, amount, receipt);
  }

  it('finance banks what the office holds, never more; slips are used once; another manager confirms', async () => {
    const office = new OfficeCashService(db.pool, clock);
    const manager = await person('Manager');
    const startHeld = await accountBalance(db.pool, dsp.officeCash);
    await cashIn(500_000n, 'RCPT-BANK-1');
    await cashIn(250_000n, 'RCPT-BANK-2');
    const held = startHeld + 750_000n;
    expect(BigInt((await office.summary()).heldKobo)).toBe(held);

    await expect(office.recordDeposit(staff, { amountKobo: held + 1n, depositSlip: 'SLIP-001', bankName: 'Sandbox Bank', bankedOn: '2026-12-01' })).rejects.toMatchObject({ code: 'more_than_held' });
    await expect(office.recordDeposit(staff, { amountKobo: 0n, depositSlip: 'SLIP-001', bankName: 'Sandbox Bank', bankedOn: '2026-12-01' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(office.recordDeposit(staff, { amountKobo: 1n, depositSlip: 'SLIP-001', bankName: 'Sandbox Bank', bankedOn: '2026-12-02' })).rejects.toMatchObject({ code: 'invalid_input' }); // future (Lagos)
    await expect(office.recordDeposit(staff, { amountKobo: 1n, depositSlip: 'SLIP-001', bankName: 'Sandbox Bank', bankedOn: '2026-10-01' })).rejects.toMatchObject({ code: 'invalid_input' }); // too old
    await expect(office.recordDeposit(staff, { amountKobo: 1n, depositSlip: 'x', bankName: 'Sandbox Bank', bankedOn: '2026-12-01' })).rejects.toMatchObject({ code: 'invalid_input' });

    const d = await office.recordDeposit(staff, { amountKobo: 700_000n, depositSlip: 'SLIP-001', bankName: ' Sandbox  Bank ', bankedOn: '2026-12-01' });
    expect(d).toMatchObject({ amountKobo: '700000', depositSlip: 'SLIP-001', bankName: 'Sandbox Bank', bankedOn: '2026-12-01', confirmedAt: null });
    expect(await accountBalance(db.pool, dsp.officeCash)).toBe(held - 700_000n);
    expect(await accountBalance(db.pool, OFFICE_DEPOSITS)).toBeGreaterThanOrEqual(700_000n);
    await expect(office.recordDeposit(staff, { amountKobo: 1n, depositSlip: 'SLIP-001', bankName: 'Sandbox Bank', bankedOn: '2026-12-01' })).rejects.toMatchObject({ code: 'slip_used' });

    const s1 = await office.summary();
    expect(s1.unconfirmed.count).toBeGreaterThanOrEqual(1);
    expect(s1.receipts.map((r) => r.receiptNumber)).toEqual(expect.arrayContaining(['RCPT-BANK-1', 'RCPT-BANK-2']));

    await expect(office.confirmDeposit(staff, d.reference)).rejects.toMatchObject({ code: 'same_person' });
    const ok = await office.confirmDeposit(manager, d.reference);
    expect(ok.confirmedBy).toBe(manager);
    await expect(office.confirmDeposit(manager, d.reference)).rejects.toMatchObject({ code: 'already_confirmed' });
    await expect(office.confirmDeposit(manager, 'OD-999999')).rejects.toMatchObject({ code: 'not_found' });

    // fixed in the database too
    await expect(db.pool.query(`UPDATE office_cash_deposit SET amount_kobo = 1 WHERE reference = $1`, [d.reference])).rejects.toThrow(/fixed/);
    await expect(db.pool.query(`DELETE FROM office_cash_deposit WHERE reference = $1`, [d.reference])).rejects.toThrow(/cannot be deleted/);
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);
  });

  it('two deposits at once cannot together take more than is held', async () => {
    const office = new OfficeCashService(db.pool, clock);
    await cashIn(300_000n, 'RCPT-RACE-1');
    const held = await accountBalance(db.pool, dsp.officeCash);
    const half = held / 2n + 1n;
    const results = await Promise.allSettled([
      office.recordDeposit(staff, { amountKobo: half, depositSlip: 'SLIP-RACE-A', bankName: 'Sandbox Bank', bankedOn: '2026-12-01' }),
      office.recordDeposit(staff, { amountKobo: half, depositSlip: 'SLIP-RACE-B', bankName: 'Sandbox Bank', bankedOn: '2026-12-01' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(['more_than_held']);
    expect(await accountBalance(db.pool, dsp.officeCash)).toBeGreaterThanOrEqual(0n);
  });
});

describe('counting the office cash', () => {
  it('a match closes at once; a shortage needs a reason and another manager, and is posted on approval', async () => {
    const counts = new OfficeCashCountService(db.pool, clock);
    const manager = await person('Manager');
    const held = await accountBalance(db.pool, dsp.officeCash);

    const ok = await counts.record(staff, held, null);
    expect(ok).toMatchObject({ status: 'matched', differenceKobo: '0' });

    await expect(counts.record(staff, held - 50_000n, null)).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(counts.record(staff, -1n, 'negative count')).rejects.toMatchObject({ code: 'invalid_input' });
    const short = await counts.record(staff, held - 50_000n, 'One ₦500 note missing from the bag');
    expect(short).toMatchObject({ status: 'pending', differenceKobo: '-50000', bookKobo: held.toString() });
    // one open count at a time
    await expect(counts.record(staff, held - 10_000n, 'second count meanwhile')).rejects.toMatchObject({ code: 'count_open' });

    await expect(counts.decide(staff, short.reference, 'approved', null)).rejects.toMatchObject({ code: 'same_person' });
    await expect(counts.decide(manager, short.reference, 'rejected', '  ')).rejects.toMatchObject({ code: 'invalid_input' });
    const shortageBefore = await accountBalance(db.pool, CASH_SHORTAGE);
    const approved = await counts.decide(manager, short.reference, 'approved', 'Checked the CCTV');
    expect(approved.status).toBe('approved');
    expect(await accountBalance(db.pool, dsp.officeCash)).toBe(held - 50_000n);
    expect((await accountBalance(db.pool, CASH_SHORTAGE)) - shortageBefore).toBe(50_000n);
    await expect(counts.decide(manager, short.reference, 'approved', null)).rejects.toMatchObject({ code: 'not_pending' });
    await expect(db.pool.query(`UPDATE office_cash_count SET counted_kobo = 0 WHERE reference = $1`, [short.reference])).rejects.toThrow(/final/);
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);
  });

  it('an overage is posted as income; a rejected count posts nothing and frees the next count', async () => {
    const counts = new OfficeCashCountService(db.pool, clock);
    const manager = await person('Manager 2');
    const held = await accountBalance(db.pool, dsp.officeCash);
    const over = await counts.record(staff, held + 20_000n, 'Extra ₦200 found in the drawer');
    const rejected = await counts.decide(manager, over.reference, 'rejected', 'Recount with a witness');
    expect(rejected).toMatchObject({ status: 'rejected', decisionNote: 'Recount with a witness' });
    expect(await accountBalance(db.pool, dsp.officeCash)).toBe(held);

    const again = await counts.record(staff, held + 20_000n, 'Recounted with a witness: ₦200 extra');
    const overageBefore = await accountBalance(db.pool, CASH_OVERAGE);
    await counts.decide(manager, again.reference, 'approved', null);
    expect(await accountBalance(db.pool, dsp.officeCash)).toBe(held + 20_000n);
    expect(overageBefore - (await accountBalance(db.pool, CASH_OVERAGE))).toBe(20_000n); // income: a credit balance
    expect((await counts.counts()).map((c) => c.status).slice(0, 2)).toEqual(['approved', 'rejected']);
  });
});

describe('buy and deliver: deliveries the company books', () => {
  async function account(product = 'purchase_and_deliver', status = 'active') {
    const customer = await person('Buyer');
    const fa = (await db.pool.query(`INSERT INTO finance_account (person_id, product_code, status) VALUES ($1, $2, $3) RETURNING id, reference`, [customer, product, status])).rows[0];
    return { customer, ref: fa.reference as string, id: fa.id as string };
  }

  it('staff book it; the customer is the recipient and cannot cancel; staff give the pickup code; the company pays the fare', async () => {
    const { customer, ref } = await account();
    const d = await svc.bookCompanyDelivery(staff, ref, MARARABA, KARU);
    expect(d).toMatchObject({ status: 'searching', pickupCode: expect.stringMatching(/^\d{6}$/) });
    await expect(svc.bookCompanyDelivery(staff, ref, MARARABA, KARU)).rejects.toMatchObject({ code: 'already_booked' });

    // the customer sees it among their parcels: delivery code yes, pickup code no
    const mine = await svc.customerView(customer, d.reference);
    expect(mine).toMatchObject({ paymentMethod: 'company', pickupCode: null, deliveryCode: expect.stringMatching(/^\d{6}$/) });
    await expect(svc.cancelByCustomer(customer, d.reference, 'changed my mind')).rejects.toMatchObject({ code: 'invalid_status' });

    // no cash changes hands: the company pays the fare
    const rider = await activeRider();
    await svc.accept(rider, d.reference);
    const staffView = await svc.companyDeliveryFor(ref);
    await svc.pickup(rider, d.reference, staffView!.pickupCode!, MARARABA);
    const done = await svc.deliver(rider, d.reference, mine.deliveryCode!, KARU);
    expect(done.collectCashKobo).toBe('0');

    const fare = BigInt(d.fareKobo);
    const riderRef = (await svc.rider(rider)).reference;
    expect(await accountBalance(db.pool, dsp.companyDeliveries)).toBeGreaterThanOrEqual(fare);
    expect(await accountBalance(db.pool, dsp.rider(riderRef))).toBe(-(fare - fare / 5n)); // credit: we owe the rider
    expect(await bookNet(db.pool, 'dispatch')).toBe(0n);
    expect((await svc.companyDeliveryFor(ref))!.pickupCode).toBeNull();
  });

  it('only for buy-and-deliver accounts that have started', async () => {
    const bike = await account('motorcycle_ride_to_own');
    await expect(svc.bookCompanyDelivery(staff, bike.ref, MARARABA, KARU)).rejects.toMatchObject({ code: 'not_buy_and_deliver' });
    const early = await account('purchase_and_deliver', 'contracted');
    await expect(svc.bookCompanyDelivery(staff, early.ref, MARARABA, KARU)).rejects.toMatchObject({ code: 'invalid_status' });
    await expect(svc.bookCompanyDelivery(staff, 'FA-999999', MARARABA, KARU)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('staff can cancel it and book again; nothing is posted for a cancelled company job', async () => {
    const { ref } = await account();
    const d = await svc.bookCompanyDelivery(staff, ref, MARARABA, KARU);
    await svc.cancelByStaff(d.reference, staff, 'supplier out of stock');
    const again = await svc.bookCompanyDelivery(staff, ref, MARARABA, KARU);
    expect(again.reference).not.toBe(d.reference);
    expect((await svc.companyDeliveryFor(ref))!.reference).toBe(again.reference);
  });
});

describe('push notifications', () => {
  const pushesTo = (personId: string) => messaging.sent.filter((m) => m.channel === 'push' && m.to === personId).map((m) => m.templateId);
  const settle = () => new Promise((r) => setTimeout(r, 50));

  it('nearby online riders hear about a new job; far riders and the sender do not; the sender hears each step', async () => {
    const near = await activeRider('Near');
    const far = await activeRider('Far');
    await svc.updateLocation(far, FAR);
    const { customer, job } = await booked('cash');
    await settle();
    expect(pushesTo(near)).toContain('push_job_nearby');
    expect(pushesTo(far)).not.toContain('push_job_nearby');
    expect(pushesTo(customer)).not.toContain('push_job_nearby');
    const nearby = messaging.sent.find((m) => m.to === near && m.templateId === 'push_job_nearby')!;
    expect(nearby.vars).toMatchObject({ reference: job.reference, pickup: MARARABA.address, earning: expect.stringMatching(/^₦/) });

    await svc.accept(near, job.reference);
    const v = await svc.customerView(customer, job.reference);
    await svc.pickup(near, job.reference, v.pickupCode!, MARARABA);
    await svc.deliver(near, job.reference, v.deliveryCode!, KARU);
    await settle();
    expect(pushesTo(customer)).toEqual(['push_job_accepted', 'push_job_picked_up', 'push_job_delivered']);
  });

  it('a delivery staff book for a buy-and-deliver customer reaches nearby riders at once', async () => {
    const near = await activeRider('Near company');
    const buyer = await person('Buyer pushed');
    const fa = (await db.pool.query(`INSERT INTO finance_account (person_id, product_code, status) VALUES ($1, 'purchase_and_deliver', 'active') RETURNING reference`, [buyer])).rows[0];
    const d = await svc.bookCompanyDelivery(staff, fa.reference, MARARABA, KARU);
    await settle();
    const alert = messaging.sent.find((m) => m.to === near && m.templateId === 'push_job_nearby' && m.vars['reference'] === d.reference);
    expect(alert?.vars).toMatchObject({ pickup: MARARABA.address, earning: expect.stringMatching(/^₦/) });
    expect(pushesTo(buyer)).not.toContain('push_job_nearby');
  });

  it('a failing push never fails the work', async () => {
    const broken = { info: messaging.info, sent: [], send: async (channel: string) => { if (channel === 'push') throw new Error('push service down'); return { id: 'x' }; } };
    const s2 = new DispatchService(db.pool, new SandboxRoutes(), checkout, broken as never, { codePepper: randomBytes(32) }, clock);
    const rider = await activeRider();
    const customer = await person('Sender');
    const q = await s2.quote(customer, MARARABA, KARU);
    const job = await s2.book(customer, { quoteId: q.quoteId, paymentMethod: 'cash', recipientName: 'Ada', recipientPhone: '0803 555 0101' });
    await expect(s2.accept(rider, job.reference)).resolves.toMatchObject({ status: 'accepted' });
  });
});
