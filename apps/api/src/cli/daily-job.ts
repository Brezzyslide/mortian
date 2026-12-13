/**
 * Daily arrears job, run by the scheduler as a one-off container just after midnight Lagos time.
 * Catches up any missed dates in order. Exits non-zero on failure so the scheduler alarms.
 *
 * Builds its messaging and clock exactly as the API does, so a real SMS provider and the local
 * test clock apply here too. (Locally, sandbox messages from this separate process do not reach
 * the API's Sandbox SMS inbox: use console → Test clock → Run nightly job to see them.)
 */
import { SandboxPayouts } from '@project/adapters';
import { PayoutService, RiderOnboardingService } from '@project/dispatch';
import { ArrearsService, IdentityCheckService, LendingService } from '@project/finance';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { createMessaging } from '../infra.module.js';
import { TestClock } from '../test-clock.js';

const config = loadConfig();
const pool = createPool(config, 3);
const clock = new TestClock(config.TEST_CLOCK_FILE ?? null);
const now = () => clock.now();
const messaging = createMessaging(config);
const lending = new LendingService(pool, now, {
  requireSignedContract: config.REQUIRE_SIGNED_CONTRACT,
  requireAsset: config.REQUIRE_ASSET_AT_HANDOVER,
      requireIdentityCheck: config.REQUIRE_ID_CHECK,
      requireApplication: config.REQUIRE_APPLICATION,
});
const arrears = new ArrearsService(pool, lending, messaging, now);
// Same adapters as the API: swapped for the real provider together.
const payouts = new PayoutService(pool, new SandboxPayouts(config.COLLECTIONS_WEBHOOK_SECRET), messaging, now);
const riders = new RiderOnboardingService(pool, messaging, now);
const identity = new IdentityCheckService(pool, now, messaging);

try {
  const r = await arrears.runDaily();
  console.log(JSON.stringify({ job: 'daily-arrears', ...r }));
} catch (err) {
  console.error(JSON.stringify({ job: 'daily-arrears', error: (err as Error).message }));
  process.exitCode = 1;
}
// Rider documents: expiry reminders, then suspend riders whose required items have lapsed.
try {
  const r = await riders.runDaily();
  console.log(JSON.stringify({ job: 'daily-rider-documents', ...r }));
} catch (err) {
  console.error(JSON.stringify({ job: 'daily-rider-documents', error: (err as Error).message }));
  process.exitCode = 1;
}
// Customer IDs: reminders before they expire. Running loans are not touched.
try {
  const r = await identity.runDaily();
  console.log(JSON.stringify({ job: 'daily-id-expiry', ...r }));
} catch (err) {
  console.error(JSON.stringify({ job: 'daily-id-expiry', error: (err as Error).message }));
  process.exitCode = 1;
}
// Independent of arrears: a failure in one must not stop the other. Does nothing except on the payout weekday.
try {
  const r = await payouts.runWeekly();
  console.log(JSON.stringify({ job: 'weekly-payouts', ...r }));
} catch (err) {
  console.error(JSON.stringify({ job: 'weekly-payouts', error: (err as Error).message }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
