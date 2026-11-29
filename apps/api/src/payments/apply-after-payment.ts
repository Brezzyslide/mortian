import { Logger } from '@nestjs/common';
import type { IngestResult, LendingService } from '@project/finance';

const log = new Logger('Allocation');

/**
 * After a payment posts to an account, apply it through the waterfall straight away, and
 * mark a signed account 'deposit paid' once its deposit is covered.
 * A failure here never fails the webhook: the money is safely in the account's credit,
 * and the daily due-date job applies it on its next run.
 */
export async function applyAfterPayment(lending: LendingService, r: IngestResult): Promise<void> {
  if (r.outcome !== 'posted') return;
  try {
    await lending.applyCredit(r.financeAccountId, `payment:${r.eventId}`);
  } catch (err) {
    log.error(`Allocation after payment ${r.eventId} failed; daily job will retry: ${(err as Error).message}`);
  }
  await syncDeposit(lending, r.financeAccountId);
}

export async function syncDeposit(lending: LendingService, financeAccountId: string): Promise<void> {
  try {
    await lending.syncDepositStatus(financeAccountId);
  } catch (err) {
    log.error(`Deposit status for ${financeAccountId} not updated; daily job will retry: ${(err as Error).message}`);
  }
}
