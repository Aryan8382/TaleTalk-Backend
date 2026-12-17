import { BadRequestException, Logger } from '@nestjs/common';
import * as crypto from 'crypto';

export interface RazorpayClientConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  gatewayLabel: string;
  webhookSecretEnvName: string;
}

export interface RazorpayFetchedPayment {
  id: string;
  orderId: string;
  amount: number;
  amountPaise?: number;
  currency?: string;
  status: string;
  captured?: boolean;
  method?: string;
  amountRefunded?: number;
  amountRefundedPaise?: number;
  refundStatus?: string | null;
  errorCode?: string | null;
  errorDescription?: string | null;
  errorReason?: string | null;
  errorSource?: string | null;
  acquirerData?: Record<string, any>;
  bankRrn?: string | null;
  subscriptionId?: string | null;
  notes?: Record<string, any>;
}

/**
 * Shared Razorpay REST & timing-safe HMAC verification client.
 * Subclasses supply completely independent credentials (e.g. Subscription vs One-Time).
 */
export class RazorpayBaseClient {
  protected readonly logger: Logger;
  protected readonly keyId: string;
  protected readonly keySecret: string;
  protected readonly webhookSecret: string;
  protected readonly isConfigured: boolean;
  protected readonly mode: 'live' | 'test' | 'unconfigured';
  private readonly gatewayLabel: string;
  private readonly webhookSecretEnvName: string;

  constructor(cfg: RazorpayClientConfig, loggerName: string) {
    this.logger = new Logger(loggerName);
    this.keyId = (cfg.keyId || '').trim();
    this.keySecret = (cfg.keySecret || '').trim();
    this.webhookSecret = (cfg.webhookSecret || '').trim();
    this.gatewayLabel = cfg.gatewayLabel;
    this.webhookSecretEnvName = cfg.webhookSecretEnvName;

    if (
      this.keyId &&
      this.keySecret &&
      !this.keyId.includes('placeholder') &&
      !this.keySecret.includes('placeholder')
    ) {
      this.isConfigured = true;
      this.mode = this.keyId.startsWith('rzp_live_') ? 'live' : 'test';
      this.logger.log(
        `${this.gatewayLabel} initialized in ${this.mode.toUpperCase()} mode.`,
      );
    } else {
      this.isConfigured = false;
      this.mode = 'unconfigured';
      this.logger.warn(
        `${this.gatewayLabel} credentials not configured in .env. Gateway disabled.`,
      );
    }
  }

  isLive(): boolean {
    return this.isConfigured;
  }

  getMode(): 'live' | 'test' | 'unconfigured' {
    return this.mode;
  }

  hasWebhookSecret(): boolean {
    return Boolean(
      this.webhookSecret && !this.webhookSecret.includes('placeholder'),
    );
  }

  getKeyId(): string {
    return this.keyId || '';
  }

  protected getBasicAuthHeader(): string {
    const auth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString(
      'base64',
    );
    return `Basic ${auth}`;
  }

  protected safeHexEqual(expectedHex: string, receivedHex: string): boolean {
    if (!expectedHex || !receivedHex) return false;
    try {
      const trimmed = receivedHex.trim();
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const receivedBuf = Buffer.from(trimmed, 'hex');
      if (
        expectedBuf.length === 0 ||
        expectedBuf.length !== receivedBuf.length ||
        expectedBuf.length * 2 !== trimmed.length
      ) {
        return false;
      }
      return crypto.timingSafeEqual(expectedBuf, receivedBuf);
    } catch {
      return false;
    }
  }

  /**
   * Verify Razorpay Order checkout signature:
   * HMAC_SHA256(razorpay_order_id + "|" + razorpay_payment_id, key_secret)
   */
  verifyPaymentSignature(
    orderId: string,
    paymentId: string,
    signature: string,
  ): boolean {
    if (!this.isConfigured || !orderId || !paymentId || !signature) {
      return false;
    }
    const text = `${orderId}|${paymentId}`;
    const generated = crypto
      .createHmac('sha256', this.keySecret)
      .update(text)
      .digest('hex');
    return this.safeHexEqual(generated, signature);
  }

  /**
   * Verify Razorpay Webhook signature using raw request bytes (fail-closed)
   */
  verifyWebhookSignature(
    rawBody: Buffer | string,
    signature: string,
  ): boolean {
    if (!this.isConfigured || !this.hasWebhookSecret()) {
      this.logger.warn(
        `${this.gatewayLabel} or ${this.webhookSecretEnvName} is not configured. Rejecting webhook (fail-closed).`,
      );
      return false;
    }
    if (
      !rawBody ||
      !signature ||
      (Buffer.isBuffer(rawBody) && rawBody.length === 0)
    ) {
      return false;
    }
    const generated = crypto
      .createHmac('sha256', this.webhookSecret)
      .update(rawBody)
      .digest('hex');
    return this.safeHexEqual(generated, signature);
  }

  protected async requestRazorpay<T = any>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: any,
  ): Promise<T> {
    if (!this.isConfigured) {
      throw new BadRequestException(
        `${this.gatewayLabel} is not configured with credentials in backend/.env.`,
      );
    }
    const res = await fetch(`https://api.razorpay.com${path}`, {
      method,
      headers: {
        Authorization: this.getBasicAuthHeader(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json?.error) {
      const desc =
        json?.error?.description ||
        json?.error?.reason ||
        `${this.gatewayLabel} API ${method} ${path} failed (${res.status})`;
      throw new BadRequestException(desc);
    }
    return json as T;
  }

  /**
   * Fetch payment details directly from Razorpay API to verify status and captured amount
   */
  async fetchPayment(paymentId: string): Promise<RazorpayFetchedPayment | null> {
    if (!this.isConfigured) {
      return null;
    }
    try {
      const response = await fetch(
        `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
        {
          method: 'GET',
          headers: {
            Authorization: this.getBasicAuthHeader(),
            'Content-Type': 'application/json',
          },
        },
      );
      if (!response.ok) {
        this.logger.error(
          `${this.gatewayLabel} fetchPayment failed: HTTP ${response.status}`,
        );
        return null;
      }
      const payment = await response.json();
      const acquirerData = payment.acquirer_data || {};
      const amountRefundedPaise = Number(payment.amount_refunded || 0);
      return {
        id: payment.id,
        orderId: payment.order_id,
        amount: Number(payment.amount || 0) / 100,
        amountPaise: Number(payment.amount || 0),
        currency: payment.currency,
        status: payment.status,
        captured: Boolean(payment.captured),
        method: payment.method,
        amountRefunded: amountRefundedPaise / 100,
        amountRefundedPaise,
        refundStatus: payment.refund_status || null,
        errorCode: payment.error_code || null,
        errorDescription: payment.error_description || null,
        errorReason: payment.error_reason || null,
        errorSource: payment.error_source || null,
        acquirerData,
        bankRrn:
          acquirerData.rrn ||
          acquirerData.upi_transaction_id ||
          acquirerData.bank_transaction_id ||
          acquirerData.auth_code ||
          null,
        subscriptionId: payment.subscription_id || null,
        notes: payment.notes || {},
      };
    } catch (err: any) {
      this.logger.error(
        `${this.gatewayLabel} fetchPayment exception: ${err?.message}`,
      );
      return null;
    }
  }

  async createSaaSOrder(params: {
    amountInPaise: number;
    receipt: string;
    notes: Record<string, string>;
  }) {
    return this.requestRazorpay<any>('POST', '/v1/orders', {
      amount: params.amountInPaise,
      currency: 'INR',
      receipt: params.receipt,
      notes: params.notes,
    });
  }

  async createRefund(
    paymentId: string,
    amountInPaise?: number,
    notes?: Record<string, string>,
  ) {
    return this.requestRazorpay<any>(
      'POST',
      `/v1/payments/${encodeURIComponent(paymentId)}/refund`,
      {
        ...(amountInPaise ? { amount: amountInPaise } : {}),
        ...(notes ? { notes } : {}),
      },
    );
  }

  async fetchOrderPayments(orderId: string) {
    return this.requestRazorpay<{ items?: any[] }>(
      'GET',
      `/v1/orders/${encodeURIComponent(orderId)}/payments`,
    );
  }

  async fetchPaymentRefunds(
    paymentId: string,
  ): Promise<{ items?: any[] } | null> {
    if (!this.isConfigured || !paymentId) {
      return null;
    }
    return this.requestRazorpay<{ items?: any[] }>(
      'GET',
      `/v1/payments/${encodeURIComponent(paymentId)}/refunds`,
    ).catch((err) => {
      this.logger.warn(
        `${this.gatewayLabel} fetchPaymentRefunds failed (${paymentId}): ${err?.message}`,
      );
      return null;
    });
  }

  async fetchRefund(refundId: string): Promise<any | null> {
    if (!this.isConfigured || !refundId) {
      return null;
    }
    return this.requestRazorpay<any>(
      'GET',
      `/v1/refunds/${encodeURIComponent(refundId)}`,
    ).catch((err) => {
      this.logger.warn(
        `${this.gatewayLabel} fetchRefund failed (${refundId}): ${err?.message}`,
      );
      return null;
    });
  }
}
