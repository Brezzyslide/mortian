# Ownam

Ownam by Mortian Innovative Consulting: asset finance (ride-to-own and more) and deliveries, Mararaba, Nasarawa and Abuja.

Integrated asset finance, dispatch and in-app contract execution platform. Launch zone: Mararaba (Nasarawa) with FCT service zones.

`PROJECT_NAME` is a placeholder. Brand name, the registered company name used in agreements (`legalName`), colours, domains and copy live in `packages/domain/src/brand.ts` and must never be hard-coded elsewhere.

## Layout

```
apps/
  api/        NestJS API (modular monolith) + worker entrypoint
  mobile/     Android and iOS apps: the customer/rider app (apps/web) in a Capacitor shell
  web/        customer app (React + Vite), served at /app/
  console/    staff console (React + Vite), served at /console/
  sign/       signer / guarantor web flow (React + Vite), served at /sign/
packages/
  domain/     money (kobo), brand config, shared types and state machines
  db/         SQL migrations, migration runner, test database helper
  ledger/     double-entry posting rules, posting service and allocation engine
  identity/   phone OTP, staff password + TOTP, sessions, audit log
  finance/    accounts, collections, tiers, term snapshots, schedules, waterfall, fees, approvals, asset register
  adapters/   provider ports + sandbox implementations
  contracts/  contract templates, guarantors, ordered signing, agreement PDF
  dispatch/   riders, pricing, quotes, delivery jobs, dispatch-book postings
infra/        AWS CDK stacks
docs/         PRD pointer, ADRs, integration matrix
```

## Commands

```sh
corepack enable
docker compose up -d db
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/project_dev
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm synth        # CDK synth, no AWS credentials needed
```

## Status

Phase 1 money engine and AWS stacks; Phase 2 contracts, signing and the customer app (`docs/customer-app.md`). See `docs/integrations.md` for what is live, simulated or blocked. Paystack checkout, payouts and loan repayment accounts are built (`docs/paystack.md`) and stay off until keys are set; everything else is simulated.

## Run it on your computer

`pnpm local:setup` once, then `pnpm local`. See [docs/local.md](docs/local.md).
