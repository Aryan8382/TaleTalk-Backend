import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { BillingService } from './billing.service';

/**
 * Periodic background reconciler & automatic expiry enforcement sweep.
 * Transitions expired paid/grace periods to locked states and pulls missing/delayed
 * Razorpay subscription invoice captures when webhooks were delayed or offline.
 */
@Injectable()
export class BillingReconcilerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(BillingReconcilerService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly billing: BillingService) {}

  onModuleInit() {
    // Avoid background intervals during Jest execution so workers exit cleanly
    if (process.env.JEST_WORKER_ID || process.env.NODE_ENV === 'test') {
      return;
    }
    this.timer = setInterval(() => void this.runSweep(), 60_000);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
    this.logger.log(
      'Platform subscription reconciler & expiry sweep started (60s interval)',
    );
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runSweep() {
    if (this.running) return null;
    this.running = true;
    try {
      return await this.billing.reconcileAllSubscriptions();
    } catch (err: any) {
      this.logger.warn(`Billing sweep failed cleanly: ${err?.message}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
