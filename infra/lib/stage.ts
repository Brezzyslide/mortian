/** Sizing and safety settings per environment. Production is deliberately stricter. */
export interface StageSettings {
  readonly stage: 'staging' | 'prod';
  readonly appEnv: 'staging' | 'production';
  readonly natGateways: number;
  readonly dbInstance: string;
  readonly dbMultiAz: boolean;
  readonly dbBackupDays: number;
  readonly dbDeletionProtection: boolean;
  readonly taskCpu: number;
  readonly taskMemoryMiB: number;
  readonly desiredCount: number;
  readonly maxCount: number;
  readonly logRetentionDays: number;
  /**
   * Checkout and rider payouts. 'paystack' needs the PaystackSecretKey secret set to the real key
   * first (sk_test_… for staging, sk_live_… for production); see docs/payments.md.
   */
  readonly paymentsProvider: 'sandbox' | 'paystack';
  /** Loan repayment accounts. 'paystack' needs the same secret, and Paystack's go-live for dedicated accounts. */
  readonly collectionsProvider: 'sandbox' | 'paystack';
  /**
   * Check Paystack webhooks with the dashboard's signing secret (whsec_…) instead of the secret key.
   * Turn on only after the PaystackWebhookSecrets secret holds the real whsec_ value: the API refuses
   * to start with anything else in it.
   */
  readonly paystackWebhookSigning: boolean;
  /**
   * Push to the phone apps through Firebase. Turn on only after the FcmServiceAccount secret holds the
   * real service-account JSON: the API refuses to start with anything else in it.
   */
  readonly fcmPush: boolean;
}

export const STAGES: Record<'staging' | 'prod', StageSettings> = {
  staging: {
    stage: 'staging',
    appEnv: 'staging',
    natGateways: 1,
    dbInstance: 't4g.micro',
    dbMultiAz: false,
    dbBackupDays: 7,
    dbDeletionProtection: false,
    taskCpu: 256,
    taskMemoryMiB: 512,
    desiredCount: 1,
    maxCount: 2,
    logRetentionDays: 30,
    // Test mode: the PaystackSecretKey secret holds sk_test_… (docs/paystack.md).
    paymentsProvider: 'paystack',
    collectionsProvider: 'sandbox',
    paystackWebhookSigning: false,
    // The FcmServiceAccount secret holds the Ownam project's key (saved 21 Dec 2026).
    fcmPush: true,
  },
  prod: {
    stage: 'prod',
    appEnv: 'production',
    natGateways: 2,
    dbInstance: 't4g.small',
    dbMultiAz: true,
    dbBackupDays: 30,
    dbDeletionProtection: true,
    taskCpu: 512,
    taskMemoryMiB: 1024,
    desiredCount: 2,
    maxCount: 6,
    logRetentionDays: 365,
    paymentsProvider: 'sandbox',
    collectionsProvider: 'sandbox',
    paystackWebhookSigning: false,
    fcmPush: false,
  },
};
