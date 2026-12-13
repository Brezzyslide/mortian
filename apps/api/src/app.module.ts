import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AdminController } from './admin/admin.controller.js';
import { StaffController, StaffSelfController } from './admin/staff.controller.js';
import { AuthController } from './auth/auth.controller.js';
import { AuthGuard } from './auth/auth.guard.js';
import { BigIntInterceptor } from './bigint.interceptor.js';
import type { AppConfig } from './config.js';
import { HealthController } from './health/health.controller.js';
import { AuthErrorFilter } from './http.js';
import { AssetErrorFilter, AssetsController, LendingErrorFilter } from './assets/assets.controller.js';
import { DispatchController, DispatchErrorFilter, ParcelErrorFilter } from './dispatch/dispatch.controller.js';
import { OnboardingErrorFilter, RiderOnboardingController } from './dispatch/rider-onboarding.controller.js';
import { ZoneErrorFilter, ZonesController } from './dispatch/zones.controller.js';
import { PayoutErrorFilter, PayoutsController } from './dispatch/payouts.controller.js';
import { CustomersController } from './customers/customers.controller.js';
import { TestClockController } from './dev/test-clock.controller.js';
import { DocumentErrorFilter, DocumentsController, IdentityCheckErrorFilter } from './documents/documents.controller.js';
import { BvnErrorFilter, KycController } from './customers/kyc.controller.js';
import { ContractErrorFilter, ContractsAdminController, SigningController } from './contracts/contracts.controller.js';
import { InfraModule, type InfraOverrides } from './infra.module.js';
import { ArrearsAdminController } from './lending/arrears-admin.controller.js';
import { LendingAdminController } from './lending/lending-admin.controller.js';
import { MeAccountsController, PublicProductsController } from './lending/me-accounts.controller.js';
import { PushController } from './notifications/push.controller.js';
import { SchoolFeeErrorFilter, SchoolFeesController } from './lending/school-fees.controller.js';
import { ApplicationErrorFilter, ApplicationsController } from './lending/applications.controller.js';
import { OfficeCashController, OfficeCashErrorFilter } from './dispatch/office-cash.controller.js';
import { PaymentsAdminController } from './payments/payments-admin.controller.js';
import { WebhooksController } from './payments/webhooks.controller.js';

/**
 * Root module. Further domain modules (finance, contracts, dispatch, payments, notifications)
 * are added here, each exposing only its public service to the others.
 */
@Module({})
export class AppModule {
  static forRoot(config: AppConfig, overrides: InfraOverrides = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [InfraModule.forRoot(config, overrides)],
      controllers: [
        AssetsController,
        DocumentsController,
        CustomersController,
        KycController,
        TestClockController,
        DispatchController,
        RiderOnboardingController,
        ZonesController,
        PayoutsController,
        HealthController,
        AuthController,
        AdminController,
        StaffController,
        StaffSelfController,
        WebhooksController,
        PaymentsAdminController,
        LendingAdminController,
        ArrearsAdminController,
        MeAccountsController,
        PublicProductsController,
        PushController,
        SchoolFeesController,
        ApplicationsController,
        OfficeCashController,
        ContractsAdminController,
        SigningController,
      ],
      providers: [
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_FILTER, useClass: AuthErrorFilter },
        { provide: APP_FILTER, useClass: ContractErrorFilter },
        { provide: APP_FILTER, useClass: AssetErrorFilter },
        { provide: APP_FILTER, useClass: LendingErrorFilter },
        { provide: APP_FILTER, useClass: SchoolFeeErrorFilter },
        { provide: APP_FILTER, useClass: ApplicationErrorFilter },
        { provide: APP_FILTER, useClass: OfficeCashErrorFilter },
        { provide: APP_FILTER, useClass: DocumentErrorFilter },
        { provide: APP_FILTER, useClass: IdentityCheckErrorFilter },
        { provide: APP_FILTER, useClass: OnboardingErrorFilter },
        { provide: APP_FILTER, useClass: ZoneErrorFilter },
        { provide: APP_FILTER, useClass: BvnErrorFilter },
        { provide: APP_FILTER, useClass: DispatchErrorFilter },
        { provide: APP_FILTER, useClass: ParcelErrorFilter },
        { provide: APP_FILTER, useClass: PayoutErrorFilter },
        { provide: APP_INTERCEPTOR, useClass: BigIntInterceptor },
      ],
    };
  }
}
