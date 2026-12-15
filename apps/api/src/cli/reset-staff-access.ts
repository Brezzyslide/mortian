/**
 * Recovers a staff sign-in when no super admin can reset it in the console (for example the only
 * super admin forgot their password or lost their authenticator). Run as a one-off task:
 *   ADMIN_EMAIL=you@company.com ADMIN_PASSWORD='...' node dist/cli/reset-staff-access.js
 * Sets that password, clears the authenticator (enrol a new one at next sign-in), unlocks the
 * account and signs them out everywhere. The password comes from the environment, never an
 * argument, and is not printed. With another super admin available, use Staff → Reset access.
 */
import { AuthError, StaffAdminService } from '@project/identity';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';

const config = loadConfig();
const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error('ADMIN_EMAIL and ADMIN_PASSWORD are required');
  process.exit(1);
}

const pool = createPool(config, 2);
try {
  const { personId } = await new StaffAdminService(pool).resetAccessByOperator(ADMIN_EMAIL, ADMIN_PASSWORD);
  console.log(`Access reset for staff member ${personId}. Sign in with the new password and enrol your authenticator again.`);
} catch (err) {
  console.error(err instanceof AuthError ? err.message : 'Reset failed');
  process.exitCode = 1;
} finally {
  await pool.end();
}
