import {
  BadRequestException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as crypto from 'crypto';
import request from 'supertest';
import { AppModule } from './app.module';
import { PrismaService } from './common/prisma.service';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { RazorpayService } from './wallet/razorpay.service';
import { RazorpayOneTimeService } from './billing/razorpay-onetime.service';
import { BillingService } from './billing/billing.service';

const makeConfig = (values: Record<string, string>) =>
  ({
    get: (k: string, def = '') =>
      Object.prototype.hasOwnProperty.call(values, k) ? values[k] : def,
  }) as unknown as ConfigService;

describe('Separated Dual Razorpay Gateways (One-Time Live vs Subscription Test)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('1. Independent Service Credential Isolation & Cross-Secret Rejection', () => {
    const ONETIME_KEY_ID = 'rzp_live_U6lMQfWz39ln6W';
    const ONETIME_KEY_SECRET = 'H76NBrfR0vpUeiLe05h3IjZZ';
    const ONETIME_WH_SECRET = 'onetime_wh_secret_isolated_1';

    const SUB_KEY_ID = 'rzp_test_U2ofyke51kFNQn';
    const SUB_KEY_SECRET = 'TfoIjRVHPLMdJG9Ih7EZGFM0';
    const SUB_WH_SECRET = 'sub_wh_secret_isolated_2';

    const makeIsolatedClients = () => {
      const oneTime = new RazorpayOneTimeService(
        makeConfig({
          RAZORPAY_ONETIME_KEY_ID: ONETIME_KEY_ID,
          RAZORPAY_ONETIME_KEY_SECRET: ONETIME_KEY_SECRET,
          RAZORPAY_ONETIME_WEBHOOK_SECRET: ONETIME_WH_SECRET,
          RAZORPAY_KEY_ID: SUB_KEY_ID,
          RAZORPAY_KEY_SECRET: SUB_KEY_SECRET,
          RAZORPAY_WEBHOOK_SECRET: SUB_WH_SECRET,
        }),
      );
      const subGateway = new RazorpayService(
        makeConfig({
          RAZORPAY_ONETIME_KEY_ID: ONETIME_KEY_ID,
          RAZORPAY_ONETIME_KEY_SECRET: ONETIME_KEY_SECRET,
          RAZORPAY_ONETIME_WEBHOOK_SECRET: ONETIME_WH_SECRET,
          RAZORPAY_KEY_ID: SUB_KEY_ID,
          RAZORPAY_KEY_SECRET: SUB_KEY_SECRET,
          RAZORPAY_WEBHOOK_SECRET: SUB_WH_SECRET,
        }),
      );
      return { oneTime, subGateway };
    };

    it('initializes distinct modes/keys and blocks subscription methods on One-Time service', () => {
      const { oneTime, subGateway } = makeIsolatedClients();

      expect(oneTime.getKeyId()).toBe(ONETIME_KEY_ID);
      expect(oneTime.getMode()).toBe('live');
      expect(oneTime.hasWebhookSecret()).toBe(true);

      expect(subGateway.getKeyId()).toBe(SUB_KEY_ID);
      expect(subGateway.getMode()).toBe('test');
      expect(subGateway.hasWebhookSecret()).toBe(true);

      // Type-level & runtime safeguard: one-time gateway never exposes recurring subscription APIs
      expect((oneTime as any).createPlan).toBeUndefined();
      expect((oneTime as any).createSubscription).toBeUndefined();
      expect((oneTime as any).verifySubscriptionSignature).toBeUndefined();
    });

    it('uses strictly separated Basic Auth headers on outbound Razorpay HTTP calls', async () => {
      const { oneTime, subGateway } = makeIsolatedClients();
      const recordedCalls: Array<{ url: string; auth: string }> = [];

      global.fetch = jest.fn(async (url: any, init: any) => {
        recordedCalls.push({
          url: String(url),
          auth: String(init?.headers?.Authorization || ''),
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: String(url).includes('/subscriptions') ? 'sub_mock_1' : 'order_mock_1',
            status: 'created',
          }),
        } as any;
      });

      await oneTime.createSaaSOrder({
        amountInPaise: 58882,
        receipt: 'rcpt_iso_1',
        notes: { type: 'saas_subscription' },
      });
      await subGateway.createSubscription({
        planId: 'plan_mock_1',
        totalCount: 12,
      });

      const expectedOneTimeAuth = `Basic ${Buffer.from(`${ONETIME_KEY_ID}:${ONETIME_KEY_SECRET}`).toString('base64')}`;
      const expectedSubAuth = `Basic ${Buffer.from(`${SUB_KEY_ID}:${SUB_KEY_SECRET}`).toString('base64')}`;

      expect(recordedCalls).toHaveLength(2);
      expect(recordedCalls[0].url).toContain('/v1/orders');
      expect(recordedCalls[0].auth).toBe(expectedOneTimeAuth);
      expect(recordedCalls[0].auth).not.toBe(expectedSubAuth);

      expect(recordedCalls[1].url).toContain('/v1/subscriptions');
      expect(recordedCalls[1].auth).toBe(expectedSubAuth);
      expect(recordedCalls[1].auth).not.toBe(expectedOneTimeAuth);
    });

    it('rejects cross-gateway HMAC payment and webhook signatures (fail-closed)', async () => {
      const { oneTime, subGateway } = makeIsolatedClients();

      const orderSigWithOneTime = crypto
        .createHmac('sha256', ONETIME_KEY_SECRET)
        .update('order_1|pay_1')
        .digest('hex');
      const orderSigWithSub = crypto
        .createHmac('sha256', SUB_KEY_SECRET)
        .update('order_1|pay_1')
        .digest('hex');

      expect(oneTime.verifyPaymentSignature('order_1', 'pay_1', orderSigWithOneTime)).toBe(true);
      expect(oneTime.verifyPaymentSignature('order_1', 'pay_1', orderSigWithSub)).toBe(false);
      expect(subGateway.verifyPaymentSignature('order_1', 'pay_1', orderSigWithOneTime)).toBe(false);

      const subSig = crypto
        .createHmac('sha256', SUB_KEY_SECRET)
        .update('pay_sub_1|sub_1')
        .digest('hex');
      const subSigWrongKey = crypto
        .createHmac('sha256', ONETIME_KEY_SECRET)
        .update('pay_sub_1|sub_1')
        .digest('hex');

      expect(subGateway.verifySubscriptionSignature('pay_sub_1', 'sub_1', subSig)).toBe(true);
      expect(subGateway.verifySubscriptionSignature('pay_sub_1', 'sub_1', subSigWrongKey)).toBe(false);

      const raw = Buffer.from(JSON.stringify({ event: 'payment.captured' }), 'utf8');
      const oneTimeWhSig = crypto.createHmac('sha256', ONETIME_WH_SECRET).update(raw).digest('hex');
      const subWhSig = crypto.createHmac('sha256', SUB_WH_SECRET).update(raw).digest('hex');

      expect(oneTime.verifyWebhookSignature(raw, oneTimeWhSig)).toBe(true);
      expect(oneTime.verifyWebhookSignature(raw, subWhSig)).toBe(false);
      expect(subGateway.verifyWebhookSignature(raw, subWhSig)).toBe(true);
      expect(subGateway.verifyWebhookSignature(raw, oneTimeWhSig)).toBe(false);

      // Fail-closed when unconfigured
      const unconfigured = new RazorpayOneTimeService(makeConfig({}));
      expect(unconfigured.getMode()).toBe('unconfigured');
      expect(unconfigured.verifyWebhookSignature(raw, oneTimeWhSig)).toBe(false);
      await expect(
        unconfigured.createSaaSOrder({ amountInPaise: 1000, receipt: 'r', notes: {} }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('2. Independent End-to-End Flows on Nest App + Local MySQL (Mocked External Razorpay HTTP)', () => {
    let app: INestApplication;
    let prisma: PrismaService;
    let billingSvc: BillingService;

    const prevSubWh = process.env.RAZORPAY_WEBHOOK_SECRET;
    const prevOneTimeWh = process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET;
    const TEST_SUB_WH = 'e2e_test_sub_webhook_secret_123';
    const TEST_ONETIME_WH = 'e2e_test_onetime_webhook_secret_456';

    const createdOrgIds: bigint[] = [];
    const createdWebhookIds: string[] = [];
    let tempPlanId: bigint | null = null;
    let liveKeyId = '';
    let liveKeySecret = '';
    let subKeyId = '';
    let subKeySecret = '';

    beforeAll(async () => {
      process.env.RAZORPAY_WEBHOOK_SECRET = TEST_SUB_WH;
      process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET = TEST_ONETIME_WH;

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
      billingSvc = app.get(BillingService);

      const cfg = app.get(ConfigService);
      liveKeyId = cfg.get<string>('RAZORPAY_ONETIME_KEY_ID', '');
      liveKeySecret = cfg.get<string>('RAZORPAY_ONETIME_KEY_SECRET', '');
      subKeyId = cfg.get<string>('RAZORPAY_KEY_ID', '');
      subKeySecret = cfg.get<string>('RAZORPAY_KEY_SECRET', '');
    }, 30000);

    afterAll(async () => {
      if (prevSubWh === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
      else process.env.RAZORPAY_WEBHOOK_SECRET = prevSubWh;
      if (prevOneTimeWh === undefined) delete process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET;
      else process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET = prevOneTimeWh;
      global.fetch = originalFetch;

      if (prisma) {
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
          await prisma.organization.delete({ where: { id: orgId } }).catch(() => { });
        }
        if (tempPlanId) {
          await prisma.plan.delete({ where: { id: tempPlanId } }).catch(() => { });
        }
      }
      if (app) {
        await app.close();
      }
    }, 30000);

    it('runs One-Time Live flow & Subscription Test flow independently end-to-end with GST invoices, failures, webhooks & refund routing', async () => {
      const unique = Date.now();

      // Create an isolated active plan strictly for this test (leaving seeded draft plans untouched)
      const plan = await prisma.plan.create({
        data: {
          code: `dual_gw_test_${unique}`,
          name: `Dual Gateway Test ${unique}`,
          description: 'Temporary E2E dual gateway verification plan',
          priceInr: 1000,
          gstRate: 18,
          gstInclusive: false,
          billingInterval: 'monthly',
          trialDays: 7,
          graceDays: 3,
          isActive: true,
          isDraft: false,
          sortOrder: 99,
        },
      });
      tempPlanId = plan.id;

      // Register isolated org A (One-Time flow) and org B (Subscription flow)
      const regA = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          firstName: 'OneTime',
          lastName: 'Buyer',
          organizationName: `OneTime Org ${unique}`,
          email: `onetime.${unique}@example.com`,
          password: 'Password@1234',
          phone: '+919876500111',
          gstin: '27AAACV1111A1Z5',
        })
        .expect(201);
      const tokenA = regA.body.accessToken;
      const orgA = BigInt(regA.body.organization.id);
      createdOrgIds.push(orgA);

      const regB = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          firstName: 'Sub',
          lastName: 'Buyer',
          organizationName: `Sub Org ${unique}`,
          email: `sub.${unique}@example.com`,
          password: 'Password@1234',
          phone: '+919876500222',
          gstin: '27AAACV2222A1Z5',
        })
        .expect(201);
      const tokenB = regB.body.accessToken;
      const orgB = BigInt(regB.body.organization.id);
      createdOrgIds.push(orgB);

      // Summary exposes both modes safely without leaking secrets
      const summaryRes = await request(app.getHttpServer())
        .get('/api/v1/billing/summary')
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      expect(summaryRes.body.oneTimeGatewayMode).toBe('live');
      expect(summaryRes.body.oneTimeGatewayKeyId).toBe(liveKeyId);
      expect(summaryRes.body.subscriptionGatewayMode).toBe(
        subKeyId.startsWith('rzp_live_') ? 'live' : 'test',
      );
      expect(summaryRes.body.subscriptionGatewayKeyId).toBe(subKeyId);
      expect(JSON.stringify(summaryRes.body)).not.toContain(liveKeySecret);
      expect(JSON.stringify(summaryRes.body)).not.toContain(subKeySecret);

      // Mock outbound Razorpay HTTP calls and capture Basic Auth used per endpoint
      const fetchAudit: Array<{ url: string; auth: string }> = [];
      const expectedLiveAuth = `Basic ${Buffer.from(`${liveKeyId}:${liveKeySecret}`).toString('base64')}`;
      const expectedSubAuth = `Basic ${Buffer.from(`${subKeyId}:${subKeySecret}`).toString('base64')}`;
      const expectedPaise = 118000; // 1000 + 18% GST = 1180 INR = 118000 paise

      let orderSeq = 0;
      let subSeq = 0;
      let refundSeq = 0;
      let otOrderFailId = '';

      global.fetch = jest.fn(async (url: any, init: any) => {
        const u = String(url);
        const auth = String(init?.headers?.Authorization || '');
        fetchAudit.push({ url: u, auth });

        if (u.endsWith('/v1/orders')) {
          orderSeq += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: `order_live_${unique}_${orderSeq}`,
              amount: expectedPaise,
              currency: 'INR',
              status: 'created',
            }),
          } as any;
        }
        if (u.includes('/v1/payments/') && u.endsWith('/refund')) {
          refundSeq += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: `rfnd_${unique}_${refundSeq}`,
              status: 'processed',
            }),
          } as any;
        }
        if (u.includes('/v1/payments/') && u.endsWith('/refunds')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ items: [] }),
          } as any;
        }
        if (u.includes('/v1/payments/pay_live_fail_')) {
          const payId = u.split('/').pop()!;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: payId,
              order_id: otOrderFailId || `order_live_${unique}_2`,
              amount: expectedPaise,
              currency: 'INR',
              status: 'failed',
              error_code: 'GATEWAY_ERROR',
              error_description: 'UPI collect timed out',
              amount_refunded: 0,
              notes: { organizationId: String(orgA) },
            }),
          } as any;
        }
        if (u.includes('/v1/payments/pay_live_')) {
          const payId = u.split('/').pop()!;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: payId,
              order_id: `order_live_${unique}_1`,
              amount: expectedPaise,
              currency: 'INR',
              status: 'captured',
              method: 'upi',
              notes: { organizationId: String(orgA) },
            }),
          } as any;
        }
        if (u.includes('/v1/payments/pay_sub_')) {
          const payId = u.split('/').pop()!;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: payId,
              order_id: `order_sub_${unique}_1`,
              amount: expectedPaise,
              currency: 'INR',
              status: 'captured',
              method: 'card',
              notes: { organizationId: String(orgB) },
            }),
          } as any;
        }
        if (u.endsWith('/v1/plans')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ id: `plan_test_${unique}` }),
          } as any;
        }
        if (u.endsWith('/v1/subscriptions')) {
          subSeq += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: `sub_test_${unique}_${subSeq}`,
              short_url: 'https://rzp.io/i/mock',
            }),
          } as any;
        }
        throw new Error(`Unexpected external fetch URL: ${u}`);
      });

      // ================================================================
      // FLOW A: ONE-TIME CUSTOMER PAYMENT FLOW (Live Credentials)
      // ================================================================
      const otOrderRes = await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/order')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ planId: Number(plan.id), paymentMethodHint: 'upi' })
        .expect(201);

      expect(otOrderRes.body.flow).toBe('order');
      expect(otOrderRes.body.gateway).toBe('razorpay_onetime');
      expect(otOrderRes.body.keyId).toBe(liveKeyId);
      expect(otOrderRes.body.razorpayMode).toBe('live');
      const liveOrderId = otOrderRes.body.orderId;
      expect(fetchAudit[fetchAudit.length - 1].auth).toBe(expectedLiveAuth);

      const livePayId = `pay_live_${unique}_1`;
      const badOneTimeSignKey =
        subKeySecret && subKeySecret !== liveKeySecret
          ? subKeySecret
          : 'invalid_onetime_signature_secret';
      const wrongSecretSig = crypto
        .createHmac('sha256', badOneTimeSignKey)
        .update(`${liveOrderId}|${livePayId}`)
        .digest('hex');

      // Cross-secret signature MUST fail
      await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/verify')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          razorpayOrderId: liveOrderId,
          razorpayPaymentId: livePayId,
          razorpaySignature: wrongSecretSig,
        })
        .expect(400);

      // Valid Live one-time signature verifies, fetches via Live Auth, creates GST invoice
      const validOneTimeSig = crypto
        .createHmac('sha256', liveKeySecret)
        .update(`${liveOrderId}|${livePayId}`)
        .digest('hex');

      const otVerifyRes = await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/verify')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          razorpayOrderId: liveOrderId,
          razorpayPaymentId: livePayId,
          razorpaySignature: validOneTimeSig,
        })
        .expect(201);

      expect(otVerifyRes.body.success).toBe(true);
      expect(otVerifyRes.body.attempt.gateway).toBe('razorpay_onetime');
      expect(otVerifyRes.body.attempt.status).toBe('captured');
      expect(Number(otVerifyRes.body.invoice.total)).toBe(1180);
      expect(fetchAudit[fetchAudit.length - 1].auth).toBe(expectedLiveAuth);

      // Client-side failure logging for One-Time Order #2
      const otOrderFail = await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/order')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ planId: Number(plan.id) })
        .expect(201);
      otOrderFailId = otOrderFail.body.orderId;

      const clientFailRes = await request(app.getHttpServer())
        .post('/api/v1/billing/payment-failed')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          razorpayOrderId: otOrderFail.body.orderId,
          razorpayPaymentId: `pay_live_fail_${unique}`,
          failureCode: 'GATEWAY_ERROR',
          failureReason: 'UPI collect timed out',
          gateway: 'razorpay_onetime',
        })
        .expect(201);
      expect(clientFailRes.body.recorded).toBe(true);

      const failedRow = await prisma.paymentAttempt.findFirst({
        where: { organizationId: orgA, razorpayOrderId: otOrderFail.body.orderId },
      });
      expect(failedRow?.status).toBe('failed');
      expect(failedRow?.gateway).toBe('razorpay_onetime');
      expect(failedRow?.failureCode).toBe('GATEWAY_ERROR');

      // One-Time Webhook (/api/v1/billing/onetime/webhook) using Order #3
      const otOrderHook = await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/order')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ planId: Number(plan.id) })
        .expect(201);

      const otHookPayload = {
        event: 'order.paid',
        payload: {
          order: { entity: { id: otOrderHook.body.orderId, amount: expectedPaise } },
          payment: {
            entity: {
              id: `pay_live_hook_${unique}`,
              order_id: otOrderHook.body.orderId,
              amount: expectedPaise,
              currency: 'INR',
              method: 'netbanking',
            },
          },
        },
      };
      const otHookRaw = JSON.stringify(otHookPayload);
      const wrongWhSig = crypto.createHmac('sha256', TEST_SUB_WH).update(otHookRaw).digest('hex');
      const goodOtWhSig = crypto.createHmac('sha256', TEST_ONETIME_WH).update(otHookRaw).digest('hex');

      // Subscription webhook secret MUST be rejected on One-Time webhook endpoint
      await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/webhook')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', wrongWhSig)
        .set('x-razorpay-event-id', `evt_ot_bad_${unique}`)
        .send(otHookRaw)
        .expect(401);

      const otEvtId = `evt_ot_paid_${unique}`;
      createdWebhookIds.push(otEvtId);

      const otWhOk = await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/webhook')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', goodOtWhSig)
        .set('x-razorpay-event-id', otEvtId)
        .send(otHookRaw)
        .expect(201);
      expect(otWhOk.body.provider).toBe('razorpay_onetime');

      // Replay idempotency check
      const otWhDup = await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/webhook')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', goodOtWhSig)
        .set('x-razorpay-event-id', otEvtId)
        .send(otHookRaw)
        .expect(201);
      expect(otWhDup.body.duplicate).toBe(true);

      const hookCapturedRow = await prisma.paymentAttempt.findFirst({
        where: { organizationId: orgA, razorpayOrderId: otOrderHook.body.orderId },
      });
      expect(hookCapturedRow?.status).toBe('captured');
      expect(hookCapturedRow?.gateway).toBe('razorpay_onetime');

      // One-Time payment.failed webhook check
      const otFailEvtId = `evt_ot_fail_${unique}`;
      createdWebhookIds.push(otFailEvtId);
      const otFailPayload = {
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: `pay_live_wh_fail_${unique}`,
              order_id: otOrderFail.body.orderId,
              amount: expectedPaise,
              currency: 'INR',
              error_code: 'BAD_REQUEST_ERROR',
              error_description: 'Card declined by issuer',
              notes: { organizationId: String(orgA), gateway: 'razorpay_onetime' },
            },
          },
        },
      };
      const otFailRaw = JSON.stringify(otFailPayload);
      const otFailSig = crypto.createHmac('sha256', TEST_ONETIME_WH).update(otFailRaw).digest('hex');
      const otFailRes = await request(app.getHttpServer())
        .post('/api/v1/billing/onetime/webhook')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', otFailSig)
        .set('x-razorpay-event-id', otFailEvtId)
        .send(otFailRaw)
        .expect(201);
      expect(otFailRes.body.provider).toBe('razorpay_onetime');

      const whFailedRow = await prisma.paymentAttempt.findFirst({
        where: { razorpayPaymentId: `pay_live_wh_fail_${unique}` },
      });
      expect(whFailedRow?.status).toBe('failed');
      expect(whFailedRow?.gateway).toBe('razorpay_onetime');

      // ================================================================
      // FLOW B: SUBSCRIPTION BILLING FLOW (Test Credentials)
      // ================================================================
      const subInitRes = await request(app.getHttpServer())
        .post('/api/v1/billing/subscribe')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ planId: Number(plan.id), preferredMode: 'subscription' })
        .expect(201);

      expect(subInitRes.body.flow).toBe('subscription');
      expect(subInitRes.body.gateway).toBe('razorpay');
      expect(subInitRes.body.keyId).toBe(subKeyId);
      expect(subInitRes.body.razorpayMode).toBe(
        subKeyId.startsWith('rzp_live_') ? 'live' : 'test',
      );
      const rzpSubId = subInitRes.body.razorpaySubscriptionId;

      // Outbound /v1/plans and /v1/subscriptions strictly used Test key
      expect(fetchAudit[fetchAudit.length - 1].auth).toBe(expectedSubAuth);
      expect(fetchAudit[fetchAudit.length - 2].auth).toBe(expectedSubAuth);

      const subPayId = `pay_sub_${unique}_1`;
      const badSubSignKey =
        liveKeySecret && liveKeySecret !== subKeySecret
          ? liveKeySecret
          : 'invalid_subscription_signature_secret';
      const wrongSubVerifySig = crypto
        .createHmac('sha256', badSubSignKey)
        .update(`${subPayId}|${rzpSubId}`)
        .digest('hex');

      await request(app.getHttpServer())
        .post('/api/v1/billing/verify')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          razorpayPaymentId: subPayId,
          razorpaySubscriptionId: rzpSubId,
          razorpaySignature: wrongSubVerifySig,
        })
        .expect(400);

      const validSubVerifySig = crypto
        .createHmac('sha256', subKeySecret)
        .update(`${subPayId}|${rzpSubId}`)
        .digest('hex');

      const subVerifyRes = await request(app.getHttpServer())
        .post('/api/v1/billing/verify')
        .set('Authorization', `Bearer ${tokenB}`)
        .send({
          razorpayPaymentId: subPayId,
          razorpaySubscriptionId: rzpSubId,
          razorpaySignature: validSubVerifySig,
        })
        .expect(201);

      expect(subVerifyRes.body.success).toBe(true);
      expect(subVerifyRes.body.attempt.gateway).toBe('razorpay');
      expect(subVerifyRes.body.attempt.status).toBe('captured');
      expect(fetchAudit[fetchAudit.length - 1].auth).toBe(expectedSubAuth);

      // Subscription Webhook (/api/v1/billing/razorpay/webhook): renewal + cross-secret block
      const renewEvtId = `evt_sub_renew_${unique}`;
      createdWebhookIds.push(renewEvtId);
      const renewBody = {
        event: 'subscription.charged',
        payload: {
          subscription: { entity: { id: rzpSubId, current_start: 1796000000, current_end: 1798678400 } },
          payment: { entity: { id: `pay_sub_renew_${unique}`, amount: expectedPaise, method: 'card' } },
        },
      };
      const renewRaw = JSON.stringify(renewBody);
      const badRenewSig = crypto.createHmac('sha256', TEST_ONETIME_WH).update(renewRaw).digest('hex');
      const goodRenewSig = crypto.createHmac('sha256', TEST_SUB_WH).update(renewRaw).digest('hex');

      await request(app.getHttpServer())
        .post('/api/v1/billing/razorpay/webhook')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', badRenewSig)
        .set('x-razorpay-event-id', `evt_sub_bad_${unique}`)
        .send(renewRaw)
        .expect(401);

      const renewRes = await request(app.getHttpServer())
        .post('/api/v1/billing/razorpay/webhook')
        .set('Content-Type', 'application/json')
        .set('x-razorpay-signature', goodRenewSig)
        .set('x-razorpay-event-id', renewEvtId)
        .send(renewRaw)
        .expect(201);
      expect(renewRes.body.provider).toBe('razorpay');

      // ================================================================
      // REFUND ROUTING CHECK: Routes each attempt to its originating gateway!
      // ================================================================
      const superUser = await prisma.user.findFirst({
        where: { role: { name: 'super_admin' } },
      });
      expect(superUser).toBeTruthy();

      const beforeOtRefundIdx = fetchAudit.length;
      await billingSvc.adminRefundPayment(
        Number(otVerifyRes.body.attempt.id),
        Number(superUser!.id),
        { reason: 'One-time Live refund verification' },
      );
      const otRefundSlice = fetchAudit.slice(beforeOtRefundIdx);
      expect(
        otRefundSlice.some((f) => f.url.includes(`/v1/payments/${livePayId}/refund`)),
      ).toBe(true);
      expect(otRefundSlice.every((f) => f.auth === expectedLiveAuth)).toBe(true);

      const beforeSubRefundIdx = fetchAudit.length;
      await billingSvc.adminRefundPayment(
        Number(subVerifyRes.body.attempt.id),
        Number(superUser!.id),
        { reason: 'Subscription Test refund verification' },
      );
      const subRefundSlice = fetchAudit.slice(beforeSubRefundIdx);
      expect(
        subRefundSlice.some((f) => f.url.includes(`/v1/payments/${subPayId}/refund`)),
      ).toBe(true);
      expect(subRefundSlice.every((f) => f.auth === expectedSubAuth)).toBe(true);
    }, 45000);
  });
});
