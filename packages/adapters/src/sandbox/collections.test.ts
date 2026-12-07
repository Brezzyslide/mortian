import { describe, expect, it } from 'vitest';
import { InvalidWebhookPayloadError, InvalidWebhookSignatureError } from '../ports.js';
import { SANDBOX_SIGNATURE_HEADER, SandboxCollections } from './collections.js';

const adapter = new SandboxCollections('test-webhook-secret-123');
const event = { reference: 'PAY-1', accountNumber: '9912345678', amountKobo: '500000', paidAt: '2026-11-23T08:00:00Z' };

describe('SandboxCollections.parseWebhook', () => {
  it('accepts a correctly signed payment and parses amount as exact kobo', () => {
    const { body, headers } = adapter.buildWebhook(event);
    const p = adapter.parseWebhook(body, headers)!;
    expect(p.amount).toBe(500000n);
    expect(p.virtualAccountNumber).toBe('9912345678');
    expect(p.paidAt.toISOString()).toBe('2026-11-23T08:00:00.000Z');
  });

  it('rejects a missing, malformed or wrong signature', () => {
    const { body } = adapter.buildWebhook(event);
    expect(() => adapter.parseWebhook(body, {})).toThrow(InvalidWebhookSignatureError);
    expect(() => adapter.parseWebhook(body, { [SANDBOX_SIGNATURE_HEADER]: 'abc' })).toThrow(InvalidWebhookSignatureError);
    const other = new SandboxCollections('a-different-secret-456');
    expect(() => adapter.parseWebhook(body, other.buildWebhook(event).headers)).toThrow(InvalidWebhookSignatureError);
  });

  it('rejects a body altered after signing, even by one byte', () => {
    const { body, headers } = adapter.buildWebhook(event);
    const tampered = Buffer.from(body.toString().replace('500000', '900000'));
    expect(() => adapter.parseWebhook(tampered, headers)).toThrow(InvalidWebhookSignatureError);
  });

  it.each([
    ['amountKobo', '0'],
    ['amountKobo', '-5'],
    ['amountKobo', '12.50'],
    ['accountNumber', '123'],
    ['reference', 'has spaces'],
    ['paidAt', 'yesterday'],
  ])('rejects bad %s = %s', (field, value) => {
    const { body, headers } = adapter.buildWebhook({ ...event, [field]: value });
    expect(() => adapter.parseWebhook(body, headers)).toThrow(InvalidWebhookPayloadError);
  });

  it('ignores non-payment events', () => {
    const body = Buffer.from(JSON.stringify({ event: 'account.updated' }));
    expect(adapter.parseWebhook(body, { [SANDBOX_SIGNATURE_HEADER]: adapter.sign(body) })).toBeNull();
  });

  it('issues sandbox account numbers in the 99 range', async () => {
    const r = await adapter.createVirtualAccount('FA-000001', { fullName: 'Test', phone: null, bvn: null });
    if (r.status !== 'active') throw new Error('sandbox opens at once');
    const va = r.account;
    expect(va.accountNumber).toMatch(/^99\d{8}$/);
  });

});

describe('sandbox payouts on the local run', () => {
  it('resolves any well-formed account only when asked to', async () => {
    const { SandboxPayouts } = await import('./payouts.js');
    await expect(new SandboxPayouts('sandbox-secret-12345').resolveAccount('999', '0123456789')).rejects.toThrow();
    expect(await new SandboxPayouts('sandbox-secret-12345', { anyAccountName: 'SANDBOX ACCOUNT HOLDER' }).resolveAccount('999', '0123456789')).toEqual({ accountName: 'SANDBOX ACCOUNT HOLDER' });
    await expect(new SandboxPayouts('sandbox-secret-12345', { anyAccountName: 'X' }).resolveAccount('999', '123')).rejects.toThrow();
  });
});
