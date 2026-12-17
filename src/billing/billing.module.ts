import { Global, Module } from '@nestjs/common';
import { BillingService } from './billing.service';
import { BillingReconcilerService } from './billing-reconciler.service';
import { BillingController } from './billing.controller';
import { BillingAdminController } from './billing-admin.controller';
import { BillingWebhookController } from './billing-webhook.controller';
import { InvoicePdfService } from './invoice-pdf.service';
import { RazorpayOneTimeService } from './razorpay-onetime.service';
import { SubscriptionGuard } from './subscription.guard';
import { WalletModule } from '../wallet/wallet.module';
import { RealtimeModule } from '../realtime/realtime.module';

@Global()
@Module({
  imports: [WalletModule, RealtimeModule],
  controllers: [
    BillingController,
    BillingAdminController,
    BillingWebhookController,
  ],
  providers: [
    BillingService,
    BillingReconcilerService,
    RazorpayOneTimeService,
    InvoicePdfService,
    SubscriptionGuard,
  ],
  exports: [
    BillingService,
    BillingReconcilerService,
    RazorpayOneTimeService,
    InvoicePdfService,
    SubscriptionGuard,
  ],
})
export class BillingModule {}
