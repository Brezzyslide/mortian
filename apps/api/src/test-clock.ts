import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * The date that lending, arrears, payments and payouts treat as "now".
 *
 * Real time everywhere, except in local development with TEST_CLOCK_FILE set (config refuses it
 * elsewhere): then a number of whole days, kept in that file so it survives restarts and is
 * shared with the nightly job, is added. It only moves forward, because winding it back would
 * leave schedules, penalties and job runs dated after "today".
 *
 * Sign-in, sessions and signing links always use real time, so moving the clock never logs
 * anyone out or expires a link.
 */
export class TestClock {
  constructor(private readonly file: string | null) {}

  get enabled(): boolean {
    return this.file !== null;
  }

  offsetDays(): number {
    if (!this.file || !existsSync(this.file)) return 0;
    const n = Number((JSON.parse(readFileSync(this.file, 'utf8')) as { offsetDays?: unknown }).offsetDays);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  }

  now(): Date {
    const d = this.offsetDays();
    return d === 0 ? new Date() : new Date(Date.now() + d * 86_400_000);
  }

  /** Moves forward by whole days. Returns the new offset. */
  advance(days: number): number {
    if (!this.file) throw new Error('The test clock is off');
    if (!Number.isInteger(days) || days < 1 || days > 60) throw new Error('Move forward 1 to 60 days at a time');
    const next = this.offsetDays() + days;
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify({ offsetDays: next }) + '\n');
    return next;
  }
}
