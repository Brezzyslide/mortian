import { FcmSender, parseServiceAccount } from './notifications/fcm.js';
import { TestClock } from './test-clock.js';
import { join } from 'node:path';
import { Global, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { createHash } from 'node:crypto';
import pg from 'pg';
import {
  FolderDocumentStore,
  MemoryDocumentStore,
  PaystackCheckout,
  PaystackClient,
  PaystackCollections,
  PaystackPayouts,
  S3DocumentStore,
  SandboxCheckout,
  SandboxCollections,
  SandboxPayouts,
  SandboxRoutes,
  SandboxMessaging,
  type Checkout,
  type Collections,
  type DocumentStore,
  type Messaging,
  type Payouts,
  type Routes,
} from '@project/adapters';
import { ContractsService } from '@project/contracts';
import { DispatchService, OfficeCashCountService, OfficeCashService, PayoutService } from '@project/dispatch';
import { ArrearsService, AssetService, BvnService, CollectionsService, ApplicationService, CustomerDocumentService, IdentityCheckService, LendingService, SchoolFeeService } from '@project/finance';
import { IdentityService, StaffAdminService } from '@project/identity';
import { APP_CONFIG, type AppConfig } from './config.js';
import { PushMessaging, vapidSender } from './notifications/push.js';
import { createPool } from './db.js';

export const PG_POOL = Symbol('PG_POOL');
export const MESSAGING = Symbol('MESSAGING');
export const COLLECTIONS = Symbol('COLLECTIONS');
export const CHECKOUT = Symbol('CHECKOUT');
export const PAYOUTS = Symbol('PAYOUTS');

export interface InfraOverrides {
  pool?: pg.Pool;
  messaging?: Messaging;
  collections?: Collections;
  documents?: DocumentStore;
  kycDocuments?: DocumentStore;
  checkout?: Checkout;
  routes?: Routes;
  payouts?: Payouts;
  clock?: TestClock;
}

export const DOCUMENTS = Symbol('DOCUMENTS');
export const TEST_CLOCK = Symbol('TEST_CLOCK');
export const APPLICATIONS = Symbol('APPLICATIONS');
export const KYC_DOCUMENTS = Symbol('KYC_DOCUMENTS');

/**
 * Process-wide infrastructure: config, database pool, provider adapters, domain services.
 * Build with InfraModule.forRoot(config) so tests can supply their own pool and adapters.
 */
/**
 * The SMS / messaging adapter for this config. One place, so the API and the nightly job
 * always send through the same provider (the job used to build its own sandbox).
 */
export function createMessaging(config: AppConfig): Messaging {
  switch (config.MESSAGING_PROVIDER) {
    case 'sandbox':
      return new SandboxMessaging();
  }
}

/** Loan repayment accounts for this config: our sandbox, or Paystack dedicated virtual accounts. */
export function createCollections(config: AppConfig, now: () => Date = () => new Date()): Collections {
  switch (config.COLLECTIONS_PROVIDER) {
    case 'sandbox':
      return new SandboxCollections(config.COLLECTIONS_WEBHOOK_SECRET);
    case 'paystack': {
      const key = config.PAYSTACK_SECRET_KEY!;
      return new PaystackCollections(new PaystackClient(key), { secretKey: key, signingSecrets: config.PAYSTACK_WEBHOOK_SECRETS, now }, {
        emailDomain: config.PAYSTACK_CUSTOMER_EMAIL_DOMAIN!,
        preferredBank: config.PAYSTACK_DVA_BANK,
      });
    }
  }
}

/** Checkout and payouts for this config: our sandbox, or Paystack. */
export function createPayments(config: AppConfig, now: () => Date = () => new Date()): { checkout: Checkout; payouts: Payouts } {
  switch (config.PAYMENTS_PROVIDER) {
    case 'sandbox':
      // The sandbox signs every webhook with one secret, as Paystack signs with one key.
      return {
        checkout: new SandboxCheckout(config.COLLECTIONS_WEBHOOK_SECRET),
        // On your Mac any account number "exists", so the BVN and payout forms can be tried end to end.
        payouts: new SandboxPayouts(config.COLLECTIONS_WEBHOOK_SECRET, config.APP_ENV === 'development' ? { anyAccountName: 'SANDBOX ACCOUNT HOLDER' } : {}),
      };
    case 'paystack': {
      const key = config.PAYSTACK_SECRET_KEY!;
      const client = new PaystackClient(key);
      const keys = { secretKey: key, signingSecrets: config.PAYSTACK_WEBHOOK_SECRETS, now };
      const domain = config.PAYSTACK_CUSTOMER_EMAIL_DOMAIN!;
      const base = config.PAYSTACK_CALLBACK_BASE_URL;
      return {
        checkout: new PaystackCheckout(client, keys, {
          customerEmail: (phone) => `${phone.replace(/\D/g, '')}@${domain}`,
          ...(base ? { callbackUrl: (ref: string) => (/^DJ-\d+$/.test(ref) ? `${base}deliveries/${ref}` : base) } : {}),
        }),
        payouts: new PaystackPayouts(client, keys),
      };
    }
  }
}

@Global()
@Module({})
export class InfraModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  static forRoot(config: AppConfig, overrides: InfraOverrides = {}) {
    const pool = overrides.pool ?? createPool(config);
    const clock = overrides.clock ?? new TestClock(config.TEST_CLOCK_FILE ?? null);
    const now = () => clock.now();
    // Push goes out over Web Push when VAPID keys are configured, and to the phone apps through Firebase when
    // its service-account key is; it is always recorded by the inner provider and kept in the person's inbox.
    const messaging =
      overrides.messaging ??
      new PushMessaging(
        createMessaging(config),
        pool,
        config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY ? vapidSender(config.VAPID_PUBLIC_KEY, config.VAPID_PRIVATE_KEY, config.VAPID_SUBJECT) : null,
        config.FCM_SERVICE_ACCOUNT ? new FcmSender(parseServiceAccount(config.FCM_SERVICE_ACCOUNT)) : null,
      );
    const collections = overrides.collections ?? createCollections(config, now);
    const bvn = new BvnService(pool, config.AUTH_FIELD_KEY, now);
    const payments = createPayments(config, now);
    const checkout = overrides.checkout ?? payments.checkout;
    const payouts = overrides.payouts ?? payments.payouts;
    const localStore = (sub: string) =>
      config.LOCAL_DOCUMENTS_DIR ? new FolderDocumentStore(join(config.LOCAL_DOCUMENTS_DIR, sub)) : new MemoryDocumentStore();
    const kycDocuments =
      overrides.kycDocuments ?? (config.KYC_BUCKET ? new S3DocumentStore(config.KYC_BUCKET) : localStore('kyc'));
    const dispatch = new DispatchService(pool, overrides.routes ?? new SandboxRoutes(), checkout, messaging, {
      // A key of its own, derived so no new secret is needed: delivery codes never reuse the OTP pepper directly.
      codePepper: createHash('sha256').update('dispatch-codes:').update(config.AUTH_OTP_PEPPER).digest(),
      // Pickup and drop-off photos live in the KYC bucket under kyc/jobs/ (the API may only write under kyc/).
      photos: kycDocuments,
    });
    const lending = new LendingService(pool, now, {
      requireSignedContract: config.REQUIRE_SIGNED_CONTRACT,
      requireAsset: config.REQUIRE_ASSET_AT_HANDOVER,
      requireIdentityCheck: config.REQUIRE_ID_CHECK,
      requireApplication: config.REQUIRE_APPLICATION,
    });
    const documents =
      overrides.documents ?? (config.CONTRACTS_BUCKET ? new S3DocumentStore(config.CONTRACTS_BUCKET) : localStore('contracts'));
    const contracts = new ContractsService(pool, messaging, documents, {
      otpPepper: config.AUTH_OTP_PEPPER,
      signingBaseUrl: config.SIGNING_BASE_URL ?? null,
    });
    return {
      module: InfraModule,
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: PG_POOL, useValue: pool },
        { provide: MESSAGING, useValue: messaging },
        { provide: COLLECTIONS, useValue: collections },
        { provide: CHECKOUT, useValue: checkout },
        { provide: DispatchService, useValue: dispatch },
        { provide: PAYOUTS, useValue: payouts },
        { provide: PayoutService, useValue: new PayoutService(pool, payouts, messaging, now) },
        {
          provide: IdentityService,
          useValue: new IdentityService(pool, messaging, {
            issuer: config.AUTH_ISSUER,
            jwtSecret: config.AUTH_JWT_SECRET,
            otpPepper: config.AUTH_OTP_PEPPER,
            fieldKey: config.AUTH_FIELD_KEY,
          }),
        },
        { provide: StaffAdminService, useValue: new StaffAdminService(pool) },
        { provide: CollectionsService, useValue: new CollectionsService(pool, collections, messaging, bvn, now) },
        { provide: BvnService, useValue: bvn },
        { provide: LendingService, useValue: lending },
        { provide: DOCUMENTS, useValue: documents },
        { provide: KYC_DOCUMENTS, useValue: kycDocuments },
        { provide: CustomerDocumentService, useValue: new CustomerDocumentService(pool, kycDocuments, now, config.AUTH_FIELD_KEY) },
        { provide: IdentityCheckService, useValue: new IdentityCheckService(pool, now, messaging) },
        { provide: APPLICATIONS, useValue: new ApplicationService(pool, now) },
        { provide: ContractsService, useValue: contracts },
        { provide: ArrearsService, useValue: new ArrearsService(pool, lending, messaging, now) },
        { provide: TEST_CLOCK, useValue: clock },
        { provide: AssetService, useValue: new AssetService(pool) },
        { provide: SchoolFeeService, useValue: new SchoolFeeService(pool, now) },
        { provide: OfficeCashService, useValue: new OfficeCashService(pool, now) },
        { provide: OfficeCashCountService, useValue: new OfficeCashCountService(pool, now) },
      ],
      exports: [TEST_CLOCK, APP_CONFIG, PG_POOL, MESSAGING, COLLECTIONS, IdentityService, StaffAdminService, CollectionsService, BvnService, LendingService, ArrearsService, AssetService, SchoolFeeService, OfficeCashService, OfficeCashCountService, ContractsService, CustomerDocumentService, IdentityCheckService, APPLICATIONS, DispatchService, PayoutService, CHECKOUT, PAYOUTS, DOCUMENTS, KYC_DOCUMENTS],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end().catch(() => undefined);
  }
}
