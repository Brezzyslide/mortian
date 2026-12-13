import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const keys = {
  // What AWS Secrets Manager generates: long alphanumeric strings.
  AUTH_JWT_SECRET: 'a'.repeat(32) + 'B'.repeat(32),
  AUTH_OTP_PEPPER: 'c'.repeat(64),
  AUTH_FIELD_KEY: 'D'.repeat(64),
  COLLECTIONS_WEBHOOK_SECRET: 'x'.repeat(32),
};

describe('loadConfig', () => {
  it('accepts database parts instead of a URL, and Secrets Manager style keys', () => {
    const c = loadConfig({
      ...keys,
      APP_ENV: 'staging',
      DB_HOST: 'db.internal',
      DB_NAME: 'app',
      DB_USER: 'app',
      DB_PASSWORD: 'p',
      DB_SSL_CA_FILE: '/etc/rds/global-bundle.pem',
      CONTRACTS_BUCKET: 'contracts-archive',
      KYC_BUCKET: 'customer-documents',
    });
    expect(c.DB_PORT).toBe(5432);
    expect(c.REQUIRE_SIGNED_CONTRACT).toBe(true);
    expect(c.AUTH_FIELD_KEY).toHaveLength(32);
  });

  it('uses a 32-byte base64 field key unchanged', () => {
    const raw = Buffer.alloc(32, 7);
    const c = loadConfig({ ...keys, AUTH_FIELD_KEY: raw.toString('base64'), DATABASE_URL: 'postgres://x' });
    expect(c.AUTH_FIELD_KEY.equals(raw)).toBe(true);
  });

  it('requires verified TLS to the database in staging and production', () => {
    expect(() =>
      loadConfig({ ...keys, APP_ENV: 'staging', DB_HOST: 'h', DB_NAME: 'n', DB_USER: 'u', DB_PASSWORD: 'p' }),
    ).toThrow(/DB_SSL_CA_FILE/);
  });

  it('takes the phone apps\' origins as scheme://host only', () => {
    expect(loadConfig({ ...keys, DATABASE_URL: 'postgres://x' }).NATIVE_APP_ORIGINS).toEqual(['https://localhost', 'capacitor://localhost']);
    expect(() => loadConfig({ ...keys, DATABASE_URL: 'postgres://x', NATIVE_APP_ORIGINS: '*' })).toThrow(/NATIVE_APP_ORIGINS/);
    expect(() => loadConfig({ ...keys, DATABASE_URL: 'postgres://x', NATIVE_APP_ORIGINS: 'http://localhost:8080' })).toThrow(/NATIVE_APP_ORIGINS/);
  });

  it('Paystack needs its key and an email domain; live keys only in production, test keys never there', () => {
    const base = { ...keys, DATABASE_URL: 'postgres://x', PAYMENTS_PROVIDER: 'paystack' };
    expect(() => loadConfig(base)).toThrow(/PAYSTACK_SECRET_KEY/);
    expect(() => loadConfig({ ...base, PAYSTACK_SECRET_KEY: 'sk_test_abc' })).toThrow(/PAYSTACK_CUSTOMER_EMAIL_DOMAIN/);
    const ok = loadConfig({ ...base, PAYSTACK_SECRET_KEY: 'sk_test_abc', PAYSTACK_CUSTOMER_EMAIL_DOMAIN: 'customers.example.ng', PAYSTACK_WEBHOOK_SECRETS: 'whsec_a, whsec_b' });
    expect(ok.PAYSTACK_WEBHOOK_SECRETS).toEqual(['whsec_a', 'whsec_b']);
    expect(() => loadConfig({ ...base, PAYSTACK_SECRET_KEY: 'pk_test_abc', PAYSTACK_CUSTOMER_EMAIL_DOMAIN: 'customers.example.ng' })).toThrow(/PAYSTACK_SECRET_KEY/);
    expect(() => loadConfig({ ...base, PAYSTACK_SECRET_KEY: 'sk_live_abc', PAYSTACK_CUSTOMER_EMAIL_DOMAIN: 'customers.example.ng' })).toThrow(/only production/);
    expect(() => loadConfig({ ...base, PAYSTACK_SECRET_KEY: 'sk_test_abc', PAYSTACK_CUSTOMER_EMAIL_DOMAIN: 'customers.example.ng', PAYSTACK_WEBHOOK_SECRETS: 'not-a-secret' })).toThrow(/whsec_/);
    expect(() => loadConfig({ ...base, PAYSTACK_SECRET_KEY: 'sk_test_abc', PAYSTACK_CUSTOMER_EMAIL_DOMAIN: 'customers.example.ng', PAYSTACK_CALLBACK_BASE_URL: 'http://app.example.ng/app/' })).toThrow(/https/);
  });

  it('BVN at application can only be turned off in development or test; Paystack repayments need the key', () => {
    expect(loadConfig({ ...keys, DATABASE_URL: 'postgres://x' }).REQUIRE_BVN).toBe(true);
    expect(loadConfig({ ...keys, DATABASE_URL: 'postgres://x', REQUIRE_BVN: 'false' }).REQUIRE_BVN).toBe(false);
    expect(() => loadConfig({ ...keys, DATABASE_URL: 'postgres://x', APP_ENV: 'staging', REQUIRE_BVN: 'false' })).toThrow(/REQUIRE_BVN/);
    expect(() => loadConfig({ ...keys, DATABASE_URL: 'postgres://x', COLLECTIONS_PROVIDER: 'paystack' })).toThrow(/PAYSTACK_SECRET_KEY/);
  });

  it('requires some way to reach the database', () => {
    expect(() => loadConfig({ ...keys })).toThrow(/DATABASE_URL/);
  });

  it('refuses short keys and sandbox providers in production', () => {
    expect(() => loadConfig({ ...keys, AUTH_JWT_SECRET: 'short', DATABASE_URL: 'postgres://x' })).toThrow(/AUTH_JWT_SECRET/);
    expect(() =>
      loadConfig({ ...keys, APP_ENV: 'production', DATABASE_URL: 'postgres://x', DB_SSL_CA_FILE: '/ca.pem' }),
    ).toThrow(/sandbox/);
  });

  it('staging needs both buckets and cannot skip signed contracts or assets at handover', () => {
    const staging = { ...keys, APP_ENV: 'staging', DATABASE_URL: 'postgres://x', DB_SSL_CA_FILE: '/ca.pem' };
    expect(() => loadConfig(staging)).toThrow(/CONTRACTS_BUCKET/);
    expect(() => loadConfig({ ...staging, CONTRACTS_BUCKET: 'b', REQUIRE_SIGNED_CONTRACT: 'false' })).toThrow(/REQUIRE_SIGNED_CONTRACT/);
    expect(() => loadConfig(staging)).toThrow(/KYC_BUCKET/);
    expect(() => loadConfig({ ...staging, CONTRACTS_BUCKET: 'b', KYC_BUCKET: 'k', REQUIRE_ASSET_AT_HANDOVER: 'false' })).toThrow(/REQUIRE_ASSET_AT_HANDOVER/);
    expect(() => loadConfig({ ...staging, CONTRACTS_BUCKET: 'b', KYC_BUCKET: 'k', REQUIRE_ID_CHECK: 'false' })).toThrow(/REQUIRE_ID_CHECK/);
    expect(() => loadConfig({ ...staging, CONTRACTS_BUCKET: 'b', KYC_BUCKET: 'k', REQUIRE_APPLICATION: 'false' })).toThrow(/REQUIRE_APPLICATION/);
    expect(() => loadConfig({ ...staging, CONTRACTS_BUCKET: 'b', KYC_BUCKET: 'k', LOCAL_DOCUMENTS_DIR: '/tmp/docs' })).toThrow(/LOCAL_DOCUMENTS_DIR/);
  });
});
