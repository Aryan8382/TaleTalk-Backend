import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as crypto from 'crypto';
import request = require('supertest');
import { AppModule } from './app.module';
import { PrismaService } from './common/prisma.service';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { BillingService } from './billing/billing.service';
import { BillingReconcilerService } from './billing/billing-reconciler.service';

describe('Billing Finalization: Option A/B, AutoPay Cancellation, Debited Failure & Refunds (All 10 Scenarios)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let billing: BillingService;
  let reconciler: BillingReconcilerService;

  const originalFetch = global.fetch;
  const prevWhSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const prevOneTimeWhSecret = process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET;
  const TEST_WH_SECRET = 'whsec_final_sub_secret_777';
  const TEST_ONETIME_WH_SECRET = 'whsec_final_onetime_secret_888';

  let rzpKeySecret = '';
  let oneTimeKeySecret = '';

  const createdOrgIds: bigint[] = [];
  const createdWebhookIds: string[] = [];

  beforeAll(async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = TEST_WH_SECRET;
    process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET = TEST_ONETIME_WH_SECRET;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.useGlobalInterceptors(new TransformInterceptor());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();

    prisma = app.get(PrismaService);
    billing = app.get(BillingService);
    reconciler = app.get(BillingReconcilerService);

    const cfg = app.get(ConfigService);
    rzpKeySecret = cfg.get<string>('RAZORPAY_KEY_SECRET', '');
    oneTimeKeySecret = cfg.get<string>('RAZORPAY_ONETIME_KEY_SECRET', '');
  }, 30000);

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (prevWhSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = prevWhSecret;
    if (prevOneTimeWhSecret === undefined) {
      delete process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET;
    } else {
      process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET = prevOneTimeWhSecret;
    }
    global.fetch = originalFetch;

    if (prisma) {
      const platformPlan = await prisma.plan.findFirst({
        where: { code: 'platform_monthly' },
      });
      if (platformPlan) {
        await prisma.plan.update({
          where: { id: platformPlan.id },
          data: {
            priceInr: 1.0,
            gstRate: 18.0,
            gstInclusive: true,
            graceDays: 3,
            isActive: true,
            isDraft: false,
            razorpayPlanId: null,
          },
        });
        await prisma.platformBillingConfig
          .update({
            where: { id: 1 },
            data: {
              monthlyFeeInr: 1.0,
              gstRate: 18.0,
              gstInclusive: true,
              gracePeriodDays: 3,
              mandatoryPaymentGate: true,
              platformPlanId: platformPlan.id,
            },
          })
          .catch(() => {});
      }

      if (createdWebhookIds.length > 0) {
        await prisma.webhookEvent.deleteMany({
          where: { eventId: { in: createdWebhookIds } },
        });
      }
      for (const orgId of createdOrgIds) {
        await prisma.auditLog.deleteMany({ where: { organizationId: orgId } });
        await prisma.refund.deleteMany({ where: { organizationId: orgId } });
        await prisma.invoice.deleteMany({ where: { organizationId: orgId } });
        await prisma.paymentAttempt.deleteMany({ where: { organizationId: orgId } });
        await prisma.subscription.deleteMany({ where: { organizationId: orgId } });
        await prisma.apiKey.deleteMany({ where: { organizationId: orgId } });
        await prisma.user.deleteMany({ where: { organizationId: orgId } });
        await prisma.role.deleteMany({ where: { organizationId: orgId } });
        await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
      }
    }
    if (app) {
      await app.close();
    }
  }, 30000);

  const signHmac = (secret: string, body: string) =>
    crypto.createHmac('sha256', secret).update(body).digest('hex');

  it('verifies all 10 mandatory billing scenarios end-to-end', async () => {
    const unique = Date.now();
    await billing.adminUpdatePlatformConfig(
      { monthlyFeeInr: 1, gstRate: 18, gstInclusive: true, gracePeriodDays: 3, mandatoryPaymentGate: true },
      1,
    );
    const platformPlan = await prisma.plan.findFirst({ where: { code: 'platform_monthly' } });
    expect(platformPlan).toBeTruthy();

    // Register User A (for Option A AutoPay + cancellation + expiry)
    const regA = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'AutoPay',
        lastName: 'User',
        organizationName: `AutoPay Org ${unique}`,
        email: `autopay.${unique}@example.com`,
        password: 'Password@1234',
      })
      .expect(201);
    const orgA = BigInt(regA.body.organization.id);
    const tokenA = regA.body.accessToken as string;
    createdOrgIds.push(orgA);

    // Register User B (for Option B Pay Once + expiry + manual repurchase + failures + refunds)
    const regB = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'PayOnce',
        lastName: 'User',
        organizationName: `PayOnce Org ${unique}`,
        email: `payonce.${unique}@example.com`,
        password: 'Password@1234',
      })
      .expect(201);
    const orgB = BigInt(regB.body.organization.id);
    const tokenB = regB.body.accessToken as string;
    createdOrgIds.push(orgB);

    let seq = 0;
    const paymentBehaviors = new Map<string, any>();
    const refundBehaviors = new Map<string, any>();
    const subBehaviors = new Map<string, any>();
    const createSubscriptionCalls: string[] = [];
    const cancelSubscriptionCalls: string[] = [];

    global.fetch = jest.fn(async (url: any, init: any) => {
      const u = String(url);
      seq += 1;

      if (u.endsWith('/v1/customers')) {
        return { ok: true, status: 200, json: async () => ({ id: `cust_f_${seq}` }) } as any;
      }
      if (u.endsWith('/v1/plans')) {
        return { ok: true, status: 200, json: async () => ({ id: `plan_f_${unique}` }) } as any;
      }
      if (u.endsWith('/v1/subscriptions')) {
        const sid = `sub_f_${unique}_${seq}`;
        createSubscriptionCalls.push(sid);
        subBehaviors.set(sid, { id: sid, status: 'active' });
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: sid, short_url: 'https://rzp.io/i/mock' }),
        } as any;
      }
      if (u.includes('/v1/subscriptions/') && u.endsWith('/cancel')) {
        const sid = u.split('/').slice(-2, -1)[0]!;
        cancelSubscriptionCalls.push(sid);
        subBehaviors.set(sid, { id: sid, status: 'cancelled' });
        return { ok: true, status: 200, json: async () => ({ id: sid, status: 'cancelled' }) } as any;
      }
      if (u.includes('/v1/invoices?subscription_id=')) {
        return { ok: true, status: 200, json: async () => ({ items: [] }) } as any;
      }
      if (u.includes('/v1/subscriptions/')) {
        const sid = decodeURIComponent(u.split('/').pop()!);
        return {
          ok: true,
          status: 200,
          json: async () => subBehaviors.get(sid) || { id: sid, status: 'active' },
        } as any;
      }
      if (u.endsWith('/v1/orders')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `order_f_${unique}_${seq}`, amount: 100, currency: 'INR' }),
        } as any;
      }
      if (u.includes('/v1/payments/') && u.endsWith('/refunds')) {
        const pid = decodeURIComponent(u.split('/').slice(-2, -1)[0]!);
        const list = paymentBehaviors.get(pid)?.refundsList || [];
        return { ok: true, status: 200, json: async () => ({ items: list }) } as any;
      }
      if (u.includes('/v1/payments/') && u.endsWith('/refund')) {
        const pid = decodeURIComponent(u.split('/').slice(-2, -1)[0]!);
        const rid = `rfnd_f_${unique}_${seq}`;
        refundBehaviors.set(rid, { id: rid, payment_id: pid, amount: 100, status: 'pending' });
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: rid, payment_id: pid, amount: 100, status: 'pending' }),
        } as any;
      }
      if (u.includes('/v1/payments/')) {
        const pid = decodeURIComponent(u.split('/').pop()!);
        const mock = paymentBehaviors.get(pid) || { status: 'captured', method: 'upi' };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: pid,
            order_id: mock.order_id || '',
            subscription_id: mock.subscription_id || null,
            amount: mock.amount ?? 100,
            currency: 'INR',
            status: mock.status,
            captured: mock.status === 'captured',
            method: mock.method || 'upi',
            amount_refunded: mock.amount_refunded || 0,
            refund_status: mock.refund_status || null,
            error_code: mock.error_code || null,
            error_description: mock.error_description || null,
            acquirer_data: mock.acquirer_data || {},
            notes: mock.notes || {},
          }),
        } as any;
      }
      if (u.includes('/v1/refunds/')) {
        const rid = decodeURIComponent(u.split('/').pop()!);
        const r = refundBehaviors.get(rid) || { id: rid, amount: 100, status: 'processed' };
        return { ok: true, status: 200, json: async () => r } as any;
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    });

    // ================================================================
    // SCENARIO 1: Monthly AutoPay successful
    // ================================================================
    const subAInit = await request(app.getHttpServer())
      .post('/api/v1/billing/subscribe')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ planId: Number(platformPlan!.id), preferredMode: 'subscription' })
      .expect(201);

    const rzpSubA = subAInit.body.razorpaySubscriptionId as string;
    const payAutoA = `pay_auto_ok_${unique}`;
    paymentBehaviors.set(payAutoA, { status: 'captured', subscription_id: rzpSubA });

    await request(app.getHttpServer())
      .post('/api/v1/billing/verify')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        razorpayPaymentId: payAutoA,
        razorpaySubscriptionId: rzpSubA,
        razorpaySignature: signHmac(rzpKeySecret, `${payAutoA}|${rzpSubA}`),
      })
      .expect(201);

    const sumA1 = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(sumA1.body.access.allowed).toBe(true);
    expect(sumA1.body.access.paymentStatus).toBe('PAID');
    expect(sumA1.body.access.autoPayStatus).toBe('ACTIVE');
    expect(sumA1.body.access.accessStatus).toBe('ACTIVE');
    expect(sumA1.body.access.paidThroughAt).toBeTruthy();

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    // ================================================================
    // SCENARIO 2: AutoPay cancelled after successful payment (both API & Razorpay cancel sync!)
    // ================================================================
    const cancelResA = await request(app.getHttpServer())
      .post('/api/v1/billing/cancel')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ cancelAtPeriodEnd: true, reason: 'User stops AutoPay mandate' })
      .expect(201);

    expect(cancelSubscriptionCalls).toContain(rzpSubA);
    expect(cancelResA.body.subscription.status).toBe('cancelled');
    expect(cancelResA.body.subscription.autoPayStatus).toBe('CANCELLED');
    expect(cancelResA.body.subscription.accessStatus).toBe('ACTIVE');

    // Simulate Razorpay sending subscription.cancelled webhook AND background reconcile polling 'cancelled'
    const cancelEvtId = `evt_final_cancel_${unique}`;
    createdWebhookIds.push(cancelEvtId);
    const cancelWebhookRaw = JSON.stringify({
      event: 'subscription.cancelled',
      payload: { subscription: { entity: { id: rzpSubA } } },
    });
    await request(app.getHttpServer())
      .post('/api/v1/billing/razorpay/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signHmac(TEST_WH_SECRET, cancelWebhookRaw))
      .set('x-razorpay-event-id', cancelEvtId)
      .send(cancelWebhookRaw)
      .expect(201);

    const recCancelRes = await request(app.getHttpServer())
      .post('/api/v1/billing/reconcile')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ razorpaySubscriptionId: rzpSubA })
      .expect(201);
    expect(recCancelRes.body.access.allowed).toBe(true);
    expect(recCancelRes.body.access.autoPayStatus).toBe('CANCELLED');
    expect(recCancelRes.body.access.accessStatus).toBe('ACTIVE');

    // ================================================================
    // SCENARIO 3: Access remains active until paid-through date (then locks after paidThroughAt + grace)
    // ================================================================
    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/campaigns')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    // Move paidThroughAt + grace into the past -> must now expire automatically
    await prisma.subscription.updateMany({
      where: { organizationId: orgA },
      data: {
        paidThroughAt: new Date(Date.now() - 5 * 86400 * 1000),
        currentPeriodEnd: new Date(Date.now() - 5 * 86400 * 1000),
        graceEndsAt: new Date(Date.now() - 1 * 86400 * 1000),
      },
    });
    await reconciler.runSweep();

    const expiredSumA = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(expiredSumA.body.access.allowed).toBe(false);
    expect(expiredSumA.body.access.accessStatus).toBe('EXPIRED');
    expect(expiredSumA.body.access.autoPayStatus).toBe('CANCELLED');

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(402);

    // ================================================================
    // SCENARIO 7: Failed payment without debit (on User B before unlocking)
    // ================================================================
    const ordFailNoDebit = await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/order')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ planId: Number(platformPlan!.id), paymentMethodHint: 'upi' })
      .expect(201);

    const payFailNoDebit = `pay_fail_nodebit_${unique}`;
    paymentBehaviors.set(payFailNoDebit, {
      status: 'failed',
      order_id: ordFailNoDebit.body.orderId,
      error_code: 'GATEWAY_ERROR',
      error_description: 'Customer - Invalid Account',
      amount_refunded: 0,
      acquirer_data: { rrn: '670241954599' },
      refundsList: [],
    });

    const failNoDebitRes = await request(app.getHttpServer())
      .post('/api/v1/billing/payment-failed')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        razorpayOrderId: ordFailNoDebit.body.orderId,
        razorpayPaymentId: payFailNoDebit,
        gateway: 'razorpay_onetime',
      })
      .expect(201);

    expect(failNoDebitRes.body.status).toBe('failed');
    expect(failNoDebitRes.body.moneyDebited).toBe(false);
    expect(failNoDebitRes.body.refundStatus).toBeNull();

    // ================================================================
    // SCENARIO 8: Failed payment WITH money debited + auto-reversal tracking
    // ================================================================
    const ordFailDebit = await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/order')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ planId: Number(platformPlan!.id), paymentMethodHint: 'upi' })
      .expect(201);

    const payFailDebit = `pay_fail_debit_${unique}`;
    const autoReversalRfndId = `rfnd_auto_rev_${unique}`;
    paymentBehaviors.set(payFailDebit, {
      status: 'failed',
      order_id: ordFailDebit.body.orderId,
      error_code: 'BANK_TIMEOUT',
      error_description: 'Payment failed at issuer bank after debit',
      amount_refunded: 100,
      refund_status: null,
      acquirer_data: { rrn: '670249999888' },
      refundsList: [
        { id: autoReversalRfndId, payment_id: payFailDebit, amount: 100, status: 'pending' },
      ],
    });

    const failDebitRes = await request(app.getHttpServer())
      .post('/api/v1/billing/payment-failed')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        razorpayOrderId: ordFailDebit.body.orderId,
        razorpayPaymentId: payFailDebit,
        gateway: 'razorpay_onetime',
      })
      .expect(201);

    expect(failDebitRes.body.moneyDebited).toBe(true);
    expect(failDebitRes.body.refundStatus).toBe('PENDING');

    const debitSummary1 = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(debitSummary1.body.access.allowed).toBe(false);
    expect(debitSummary1.body.access.refundStatus).toBe('PENDING');

    // Reversal completes via Razorpay refund.processed webhook
    const revEvtId = `evt_auto_rev_${unique}`;
    createdWebhookIds.push(revEvtId);
    const revWebhookRaw = JSON.stringify({
      event: 'refund.processed',
      payload: {
        refund: { entity: { id: autoReversalRfndId, payment_id: payFailDebit, amount: 100, status: 'processed' } },
      },
    });
    await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signHmac(TEST_ONETIME_WH_SECRET, revWebhookRaw))
      .set('x-razorpay-event-id', revEvtId)
      .send(revWebhookRaw)
      .expect(201);

    const debitSummary2 = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(debitSummary2.body.access.refundStatus).toBe('PROCESSED');
    expect(debitSummary2.body.access.allowed).toBe(false);

    // ================================================================
    // SCENARIO 9: Pending payment ('authorized') keeps locked until confirmed 'captured'
    // ================================================================
    const ordPending = await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/order')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ planId: Number(platformPlan!.id) })
      .expect(201);
    const payPendingId = `pay_auth_wait_${unique}`;
    paymentBehaviors.set(payPendingId, {
      status: 'authorized',
      order_id: ordPending.body.orderId,
      method: 'card',
    });

    await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/verify')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        razorpayOrderId: ordPending.body.orderId,
        razorpayPaymentId: payPendingId,
        razorpaySignature: signHmac(oneTimeKeySecret, `${ordPending.body.orderId}|${payPendingId}`),
      })
      .expect(400);

    const pendingSum = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(pendingSum.body.access.allowed).toBe(false);
    expect(pendingSum.body.access.paymentStatus).toBe('PENDING');
    expect(pendingSum.body.access.accessStatus).toBe('LOCKED');

    // ================================================================
    // SCENARIO 4: Pay Once successful WITHOUT AutoPay (Option B - 1 Month Only)
    // ================================================================
    const subCountBeforePayOnce = createSubscriptionCalls.length;
    const ordOneMonth = await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/order')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ planId: Number(platformPlan!.id), paymentMethodHint: 'upi' })
      .expect(201);

    // Option B MUST NOT create any Razorpay subscription or AutoPay mandate
    expect(createSubscriptionCalls.length).toBe(subCountBeforePayOnce);

    const payOnceOkId = `pay_once_ok_${unique}`;
    paymentBehaviors.set(payOnceOkId, {
      status: 'captured',
      order_id: ordOneMonth.body.orderId,
      method: 'upi',
    });

    await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/verify')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        razorpayOrderId: ordOneMonth.body.orderId,
        razorpayPaymentId: payOnceOkId,
        razorpaySignature: signHmac(oneTimeKeySecret, `${ordOneMonth.body.orderId}|${payOnceOkId}`),
      })
      .expect(201);

    const oneMonthSum = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(oneMonthSum.body.access.allowed).toBe(true);
    expect(oneMonthSum.body.access.paymentStatus).toBe('PAID');
    expect(oneMonthSum.body.access.autoPayStatus).toBe('NOT_ENABLED');
    expect(oneMonthSum.body.access.accessStatus).toBe('ACTIVE');
    expect(oneMonthSum.body.access.nextBillingAt).toBeNull();

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);

    // ================================================================
    // SCENARIO 5: One-month access expires automatically (0 auto-renewal grace)
    // ================================================================
    await prisma.subscription.updateMany({
      where: { organizationId: orgB, status: 'active' },
      data: {
        paidThroughAt: new Date(Date.now() - 60 * 1000), // 1 minute past expiry
        currentPeriodEnd: new Date(Date.now() - 60 * 1000),
      },
    });
    await reconciler.runSweep();

    const expiredPayOnceSum = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(expiredPayOnceSum.body.access.allowed).toBe(false);
    expect(expiredPayOnceSum.body.access.accessStatus).toBe('EXPIRED');
    expect(expiredPayOnceSum.body.access.autoPayStatus).toBe('NOT_ENABLED');

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(402);

    // ================================================================
    // SCENARIO 6: Manual purchase after expiry restores ACTIVE access
    // ================================================================
    const ordRepurchase = await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/order')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ planId: Number(platformPlan!.id) })
      .expect(201);

    const payRepurchaseId = `pay_repurchase_ok_${unique}`;
    paymentBehaviors.set(payRepurchaseId, {
      status: 'captured',
      order_id: ordRepurchase.body.orderId,
      method: 'upi',
    });

    await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/verify')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        razorpayOrderId: ordRepurchase.body.orderId,
        razorpayPaymentId: payRepurchaseId,
        razorpaySignature: signHmac(oneTimeKeySecret, `${ordRepurchase.body.orderId}|${payRepurchaseId}`),
      })
      .expect(201);

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);

    // ================================================================
    // SCENARIO 10: Refund initiated and completed + duplicate refund prevented
    // ================================================================
    const capturedAttempt = await prisma.paymentAttempt.findFirst({
      where: { organizationId: orgB, razorpayPaymentId: payRepurchaseId },
    });
    expect(capturedAttempt).toBeTruthy();

    const superAdmin = await prisma.user.findFirst({
      where: { role: { name: 'super_admin' } },
    });
    expect(superAdmin).toBeTruthy();

    // Initiate refund (mocked Razorpay returns status = 'pending')
    const refundRec = await billing.adminRefundPayment(
      Number(capturedAttempt!.id),
      Number(superAdmin!.id),
      { amountInr: 1, reason: 'Scenario 10 customer refund' },
    );
    expect(refundRec.status).toBe('pending');
    expect(refundRec.razorpayRefundId).toBeTruthy();

    // Duplicate refund attempt MUST be rejected while pending/refunded
    await expect(
      billing.adminRefundPayment(
        Number(capturedAttempt!.id),
        Number(superAdmin!.id),
        { amountInr: 1, reason: 'Duplicate refund click' },
      ),
    ).rejects.toThrow(/already been fully refunded|pending full refund/i);

    // Sync refund status once Razorpay processes it -> completes & locks refunded subscription
    refundBehaviors.set(refundRec.razorpayRefundId!, {
      id: refundRec.razorpayRefundId,
      payment_id: payRepurchaseId,
      amount: 100,
      status: 'processed',
    });
    const syncedRefund = await billing.adminSyncRefundStatus(Number(refundRec.id));
    expect(syncedRefund?.status).toBe('processed');

    const postRefundSum = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(postRefundSum.body.access.allowed).toBe(false);
    expect(postRefundSum.body.access.paymentStatus).toBe('REFUNDED');
    expect(postRefundSum.body.access.refundStatus).toBe('PROCESSED');

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(402);
  }, 60000);
});
