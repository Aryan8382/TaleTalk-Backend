import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RazorpayBaseClient } from '../wallet/razorpay-base.client';

/**
 * Dedicated One-Time Customer Payment Gateway ("RocayPay" / Razorpay Live Mode).
 * Strictly isolated from subscription credentials so one-time orders, verification,
 * webhooks, and refunds never mix with recurring subscription keys.
 *
 * Credentials: RAZORPAY_ONETIME_KEY_ID, RAZORPAY_ONETIME_KEY_SECRET, RAZORPAY_ONETIME_WEBHOOK_SECRET.
 */
@Injectable()
export class RazorpayOneTimeService extends RazorpayBaseClient {
  constructor(private config: ConfigService) {
    super(
      {
        keyId: config.get<string>('RAZORPAY_ONETIME_KEY_ID', ''),
        keySecret: config.get<string>('RAZORPAY_ONETIME_KEY_SECRET', ''),
        webhookSecret: config.get<string>(
          'RAZORPAY_ONETIME_WEBHOOK_SECRET',
          '',
        ),
        gatewayLabel: 'One-Time Payment Gateway (Razorpay)',
        webhookSecretEnvName: 'RAZORPAY_ONETIME_WEBHOOK_SECRET',
      },
      RazorpayOneTimeService.name,
    );
  }
}
