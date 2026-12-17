import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { RazorpayBaseClient } from './razorpay-base.client';

/**
 * Razorpay Subscription Gateway (Plans, Recurring Subscriptions, Renewals).
 * Credentials: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET.
 */
@Injectable()
export class RazorpayService extends RazorpayBaseClient {
  constructor(private config: ConfigService) {
    super(
      {
        keyId: config.get<string>('RAZORPAY_KEY_ID', ''),
        keySecret: config.get<string>('RAZORPAY_KEY_SECRET', ''),
        webhookSecret: config.get<string>('RAZORPAY_WEBHOOK_SECRET', ''),
        gatewayLabel: 'Razorpay Subscriptions Gateway',
        webhookSecretEnvName: 'RAZORPAY_WEBHOOK_SECRET',
      },
      RazorpayService.name,
    );
  }

  /**
   * Create Razorpay Standard Order (legacy wallet endpoint compatibility)
   */
  async createOrder(organizationId: number, userId: number, amount: number) {
    if (!this.isConfigured) {
      throw new BadRequestException(
        'Razorpay payment gateway is not yet configured with live credentials in backend/.env. Simulated/dummy payments are strictly disabled.',
      );
    }

    const amountInPaise = Math.round(amount * 100);
    const receipt = `rcpt_${organizationId}_${Date.now()}`;

    const response = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: this.getBasicAuthHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountInPaise,
        currency: 'INR',
        receipt,
        notes: {
          organizationId: organizationId.toString(),
          userId: userId.toString(),
        },
      }),
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error?.description || 'Failed to create Razorpay order');
    }

    const order = await response.json();
    return {
      ...order,
      key: this.getKeyId(),
      isMock: false,
    };
  }

  /**
   * Create Dynamic UPI QR Code for instant scanning (legacy wallet endpoint compatibility)
   */
  async createQrCode(organizationId: number, userId: number, amount: number) {
    if (!this.isConfigured) {
      throw new BadRequestException(
        'Razorpay UPI QR gateway is not yet configured with live credentials in backend/.env. Simulated/dummy payments are strictly disabled.',
      );
    }

    const amountInPaise = Math.round(amount * 100);

    const response = await fetch('https://api.razorpay.com/v1/payments/qr_codes', {
      method: 'POST',
      headers: {
        Authorization: this.getBasicAuthHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'upi_qr',
        name: 'WhatsApp Wiz Wallet Recharge',
        usage: 'single_use',
        fixed_amount: true,
        payment_amount: amountInPaise,
        description: `Credits for Org #${organizationId}`,
        notes: {
          organizationId: organizationId.toString(),
          userId: userId.toString(),
        },
      }),
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error?.description || 'Failed to create Razorpay QR Code');
    }

    const qrData = await response.json();
    return {
      ...qrData,
      isMock: false,
    };
  }

  /**
   * Verify Razorpay Subscriptions Checkout signature:
   * HMAC_SHA256(razorpay_payment_id + "|" + razorpay_subscription_id, key_secret)
   */
  verifySubscriptionSignature(
    paymentId: string,
    subscriptionId: string,
    signature: string,
  ): boolean {
    if (!this.isConfigured || !paymentId || !subscriptionId || !signature) {
      return false;
    }
    const text = `${paymentId}|${subscriptionId}`;
    const generated = crypto
      .createHmac('sha256', this.keySecret)
      .update(text)
      .digest('hex');
    return this.safeHexEqual(generated, signature);
  }

  async createPlan(params: {
    name: string;
    period: 'monthly' | 'yearly';
    interval?: number;
    amountInPaise: number;
    description?: string;
    notes?: Record<string, string>;
  }) {
    return this.requestRazorpay<any>('POST', '/v1/plans', {
      period: params.period,
      interval: params.interval || 1,
      item: {
        name: params.name,
        amount: params.amountInPaise,
        currency: 'INR',
        description: params.description || params.name,
      },
      ...(params.notes ? { notes: params.notes } : {}),
    });
  }

  async createCustomer(params: {
    name: string;
    email?: string | null;
    contact?: string | null;
    notes?: Record<string, string>;
  }) {
    return this.requestRazorpay<any>('POST', '/v1/customers', {
      name: params.name,
      ...(params.email ? { email: params.email } : {}),
      ...(params.contact ? { contact: params.contact } : {}),
      fail_existing: '0',
      ...(params.notes ? { notes: params.notes } : {}),
    });
  }

  async createSubscription(params: {
    planId: string;
    totalCount: number;
    quantity?: number;
    customerNotify?: boolean;
    customerId?: string;
    notes?: Record<string, string>;
  }) {
    return this.requestRazorpay<any>('POST', '/v1/subscriptions', {
      plan_id: params.planId,
      total_count: params.totalCount,
      quantity: params.quantity || 1,
      customer_notify: params.customerNotify === false ? 0 : 1,
      ...(params.customerId ? { customer_id: params.customerId } : {}),
      ...(params.notes ? { notes: params.notes } : {}),
    });
  }

  async updateSubscription(
    subscriptionId: string,
    params: { planId: string; scheduleChangeAt?: 'now' | 'cycle_end' },
  ) {
    return this.requestRazorpay<any>(
      'PATCH',
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      {
        plan_id: params.planId,
        schedule_change_at: params.scheduleChangeAt || 'cycle_end',
      },
    );
  }

  async cancelSubscription(subscriptionId: string, cancelAtCycleEnd = true) {
    return this.requestRazorpay<any>(
      'POST',
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`,
      { cancel_at_cycle_end: cancelAtCycleEnd ? 1 : 0 },
    );
  }

  async fetchSubscription(subscriptionId: string) {
    return this.requestRazorpay<any>(
      'GET',
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
    );
  }

  async fetchSubscriptionInvoices(subscriptionId: string) {
    return this.requestRazorpay<{ items?: any[] }>(
      'GET',
      `/v1/invoices?subscription_id=${encodeURIComponent(subscriptionId)}`,
    );
  }
}
