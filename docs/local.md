# Running everything on your computer

Local staging while the platform is being built and tested. Every provider is a sandbox, so no real SMS, payments, payouts or AWS are used, and none cost anything.

## One-time install (Mac)

1. **Docker Desktop**: docker.com/products/docker-desktop. Open it once and leave it running.
2. **Node 22 LTS**: nodejs.org (the macOS installer).
3. **Git**: run `git --version` in Terminal. If it is missing, macOS offers to install it.

## First run

Install pnpm once. Node 25 and newer no longer bundle corepack, so install it with npm:

```sh
sudo npm install -g corepack
corepack enable
```

Then:

```sh
git clone https://github.com/Brezzyslide/mortian.git
cd mortian
pnpm local:setup
```

Setup does the following:

- writes `.env` with fresh random secrets (never commit it)
- starts Postgres in Docker
- builds the code
- creates the tables
- asks for your console admin email, name and password
- loads the placeholder test data: tiers A–C, the contract template, delivery prices and payout rules, with motorcycle ride-to-own and dispatch switched on

It is safe to run again: it skips what already exists.

## Every day

```sh
pnpm local
```

Each start installs any new dependencies, rebuilds what changed and applies new database migrations, so after `git pull` just run `pnpm local` again.

| App | Address |
| --- | --- |
| Customer app | http://localhost:5173/app/ |
| Staff console | http://localhost:5174/console/ |
| Signing page | http://localhost:5175/sign/ |
| API health | http://localhost:3000/v1/health |

- **Ctrl+C** stops everything. Data stays in the database between runs.
- **Console login:** the first login asks you to scan a QR code with an authenticator app (Google Authenticator, 1Password, etc.).
- **SMS codes and signing links:** customers sign in with a phone number and a code sent by SMS. Locally, nothing is sent. Open **console → Sandbox SMS** to see every message, including login codes, signing links and delivery codes. The inbox empties when the API restarts.
- **Payments:** sandbox collections, checkout and payouts accept the test flows described in `docs/integrations.md`. No money moves.

## Maps (sending a parcel)

The customer app's *Send a parcel* screens use Google Maps when a key is set. Add your browser key (restricted in Google Cloud to `http://localhost:5173/*`) to `.env`:

```sh
echo 'VITE_GOOGLE_MAPS_KEY=your-key-here' >> .env
```

Then restart `pnpm local`. Without a key the screens still work: "Use my location" and a typed address, no map.

On a phone over your Wi-Fi (`LOCAL_NETWORK=1`), the map only loads if that address (e.g. `http://192.168.1.20:5173/*`) is also allowed on the key, and phones block "Use my location" on plain `http://` pages. Test booking on a phone properly on staging (HTTPS).

## Testing arrears: the test clock

Console → **Test clock** (super admin, local run only) moves "today" forward by 1, 7, 14 or 30 days. Each move runs the nightly job for every day skipped, so instalments fall due, penalty interest accrues and arrears notices appear in **Sandbox SMS**, exactly as they would over real days.

A typical run: hand over a bike, then **+7 days** (first instalment due), **+1 day** (grace day ends, the loan is in arrears and the customer and guarantor are texted), pay what the customer app says to catch up (console → Payment exceptions → simulate a payment), then **+1 day** to see the account back to active. Keep going (+14 days) to reach repossession review.

- It only goes forward and survives restarts. `pnpm local:reset` takes you back to the real date with empty data.
- Loans, arrears, payments and payouts use the test date. Sign-in and signing links keep real time.
- It does not exist outside a local run: the API refuses the setting unless `APP_ENV=development`.

## Other commands

| Command | What it does |
| --- | --- |
| `pnpm local:daily` | Runs the nightly job now in a separate process. Its texts are not in the console's Sandbox SMS inbox: to test arrears, use the test clock below. |
| `pnpm local:test` | Runs every check GitHub runs (build, typecheck, all tests, `pnpm synth`) against a separate `project_test` database, so your local data is never touched. Run it before merging. |
| `pnpm local:reset` | Deletes all local data (asks first). Run `pnpm local:setup` afterwards. |
| `LOCAL_NETWORK=1 pnpm local` | Lets phones on the same Wi-Fi open the apps at `http://<your-Mac's-IP>:5173/app/`. Find the IP in System Settings → Wi-Fi → Details. Only do this on a network you trust. |

After pulling new code, run `pnpm local:setup` again. It rebuilds and applies new migrations.

## What this does not test

- CloudFront, WAF, the S3 contract archive and Object Lock. Locally, contract PDFs and ID uploads are plain files in `.local-data/documents`: they are write-once but not tamper-proof and not backed up.
- Real SMS and Paystack. These are AWS staging concerns: see `docs/deploy.md` when you are ready to pay for it.
