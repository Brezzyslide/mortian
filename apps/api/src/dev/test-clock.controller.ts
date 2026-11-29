import { BadRequestException, Body, Controller, Get, HttpCode, Inject, NotFoundException, Post } from '@nestjs/common';
import { z } from 'zod';
import { ArrearsService } from '@project/finance';
import { StaffRoles } from '../auth/decorators.js';
import { parseBody } from '../http.js';
import { TEST_CLOCK } from '../infra.module.js';
import type { TestClock } from '../test-clock.js';

const lagosDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(d);

/**
 * Local development only (404 unless TEST_CLOCK_FILE is set, which config refuses outside
 * development): see and move the date that lending, arrears and payments use.
 */
@Controller('admin/dev/clock')
export class TestClockController {
  constructor(
    @Inject(TEST_CLOCK) private readonly clock: TestClock,
    @Inject(ArrearsService) private readonly arrears: ArrearsService,
  ) {}

  private state() {
    return { today: lagosDay(this.clock.now()), realToday: lagosDay(new Date()), offsetDays: this.clock.offsetDays() };
  }

  @StaffRoles('super_admin')
  @Get()
  get() {
    if (!this.clock.enabled) throw new NotFoundException();
    return this.state();
  }

  /** Moves forward, then runs the nightly job for every day passed, as the scheduler would have. */
  @StaffRoles('super_admin')
  @Post('advance')
  @HttpCode(200)
  async advance(@Body() body: unknown) {
    if (!this.clock.enabled) throw new NotFoundException();
    const { days } = parseBody(z.object({ days: z.number().int().min(1).max(60) }), body);
    try {
      this.clock.advance(days);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
    const job = await this.arrears.runDaily(undefined, 61);
    return { ...this.state(), job };
  }
}
