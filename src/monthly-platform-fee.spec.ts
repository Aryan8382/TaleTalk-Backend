import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as crypto from 'crypto';
import request from 'supertest';
import { AppModule } from './app.module';
import { PrismaService } from './common/prisma.service';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { BillingService } from './billing/billing.service';
import { BillingReconcilerService } from './billing/billing-reconciler.service';

describe('WABA SaaS Monthly Platform Fee & Automatic Access Control (All 17 Scenarios)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let billing: BillingService;
  let reconciler: BillingReconcilerService;

  const originalFetch = global.fetch;
  const prevWhSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const prevOneTimeWhSecret = process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET;
  const TEST_WH_SECRET = 'whsec_monthly_platform_test_999';
  const TEST_ONETIME_WH_SECRET = 'whsec_rocapay_onetime_test_888';

  let rzpKeyId = '';
  let rzpKeySecret = '';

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
    rzpKeyId = cfg.get<string>('RAZORPAY_KEY_ID', '');
    rzpKeySecret = cfg.get<string>('RAZORPAY_KEY_SECRET', '');
  }, 30000);

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (prevWhSecret === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = prevWhSecret;
    if (prevOneTimeWhSecret === undefined) delete process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET;
    else process.env.RAZORPAY_ONETIME_WEBHOOK_SECRET = prevOneTimeWhSecret;

    global.fetch = originalFetch;

    if (prisma) {
      // Guarantee ₹1 testing fee & grace config remain clean after test run
      const platformPlan = await prisma.plan.findFirst({ where: { code: 'platform_monthly' } });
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

  const protectedModulesList = [
    { method: 'get' as const, path: '/api/v1/reports/dashboard' },
    { method: 'get' as const, path: '/api/v1/waba/status' },
    { method: 'get' as const, path: '/api/v1/waba/onboarding/status' },
    { method: 'post' as const, path: '/api/v1/campaigns', body: { name: 'C', templateId: 1 } },
    { method: 'post' as const, path: '/api/v1/messages/send', body: { to: '919876543210', text: 'hi' } },
    { method: 'get' as const, path: '/api/v1/contacts' },
    { method: 'get' as const, path: '/api/v1/templates' },
    { method: 'get' as const, path: '/api/v1/bots' },
    { method: 'get' as const, path: '/api/v1/users' },
    { method: 'get' as const, path: '/api/v1/apikeys' },
    { method: 'get' as const, path: '/api/v1/conversations' },
  ];

  const signWebhook = (raw: string, secret = TEST_WH_SECRET) =>
    crypto.createHmac('sha256', secret).update(raw).digest('hex');

  it('covers all 17 mandatory Monthly Platform Fee & Access Control scenarios end-to-end', async () => {
    const unique = Date.now();
    const email = `platform.fee.${unique}@example.com`;
    const password = 'Password@1234';

    // Ensure platform config is ₹1.00 before test starts
    await billing.adminUpdatePlatformConfig(
      { monthlyFeeInr: 1.0, gstRate: 18, gstInclusive: true, gracePeriodDays: 3, mandatoryPaymentGate: true },
      1,
    );

    // ----------------------------------------------------------------
    // Scenario 1: New user registration -> UNPAID / LOCKED (no free trial)
    // ----------------------------------------------------------------
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'Platform',
        lastName: 'Tester',
        organizationName: `Platform Org ${unique}`,
        email,
        password,
        phone: '+919876599001',
        gstin: '27AAACV9999A1Z5',
      })
      .expect(201);

    const orgId = BigInt(regRes.body.organization.id);
    const userId = Number(regRes.body.user.sub);
    createdOrgIds.push(orgId);

    expect(regRes.body.platformAccess?.allowed).toBe(false);
    expect(regRes.body.platformAccess?.paymentStatus).toBe('UNPAID');
    expect(regRes.body.platformAccess?.accessStatus).toBe('LOCKED');
    expect(regRes.body.trial?.status).toBe('unpaid');

    // ----------------------------------------------------------------
    // Scenario 2: Login with an unpaid account
    // ----------------------------------------------------------------
    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    const token = loginRes.body.accessToken as string;
    expect(loginRes.body.platformAccess?.allowed).toBe(false);
    expect(loginRes.body.platformAccess?.accessStatus).toBe('LOCKED');

    const meRes = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(meRes.body.platformAccess?.allowed).toBe(false);

    // ----------------------------------------------------------------
    // Scenarios 3 & 4: Attempt dashboard & ALL protected APIs without payment -> HTTP 402
    // ----------------------------------------------------------------
    for (const ep of protectedModulesList) {
      const req = request(app.getHttpServer())
        [ep.method](ep.path)
        .set('Authorization', `Bearer ${token}`);
      if (ep.body) req.send(ep.body);
      const res = await req;
      expect(res.status).toBe(402);
    }

    // ----------------------------------------------------------------
    // Scenario 7 (initial) & Scenario 8 (Pending payment stays locked)
    // ----------------------------------------------------------------
    let mockPaymentStatus = 'created';
    let mockPaidInvoices: any[] = [];
    let mockRemoteSubStatus = 'created';
    let subSeq = 0;

    global.fetch = jest.fn(async (url: any, init: any) => {
      const u = String(url);
      if (u.endsWith('/v1/customers')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `cust_${unique}` }),
        } as any;
      }
      if (u.endsWith('/v1/plans')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `plan_live_${unique}`, item: body.item }),
        } as any;
      }
      if (u.endsWith('/v1/subscriptions')) {
        subSeq += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: `sub_live_${unique}_${subSeq}`,
            short_url: 'https://rzp.io/i/submock',
          }),
        } as any;
      }
      if (u.includes('/v1/invoices?subscription_id=')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ items: mockPaidInvoices }),
        } as any;
      }
      if (u.includes('/v1/subscriptions/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: u.split('/').pop(),
            status: mockRemoteSubStatus,
            current_start: Math.floor(Date.now() / 1000),
            current_end: Math.floor((Date.now() + 30 * 86400 * 1000) / 1000),
          }),
        } as any;
      }
      if (u.includes('/v1/payments/')) {
        const pid = u.split('/').pop()!;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: pid,
            order_id: '',
            amount: 100, // ₹1.00 = 100 paise!
            currency: 'INR',
            status: mockPaymentStatus,
            method: 'upi',
            notes: { organizationId: String(orgId) },
          }),
        } as any;
      }
      if (u.endsWith('/v1/orders')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `order_rocay_${unique}`, amount: 100, currency: 'INR' }),
        } as any;
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    });

    const subInit = await request(app.getHttpServer())
      .post('/api/v1/billing/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);

    expect(subInit.body.flow).toBe('subscription');
    expect(subInit.body.amountPaise).toBe(100);
    expect(subInit.body.keyId).toBe(rzpKeyId);
    expect(subInit.body.razorpayCustomerId).toBe(`cust_${unique}`);
    const rzpSubId1 = subInit.body.razorpaySubscriptionId as string;

    // Scenario 8: Pending payment (Razorpay payment.status = 'created'/'authorized') MUST keep features locked!
    const pendingPayId = `pay_pending_${unique}`;
    const pendingSig = crypto
      .createHmac('sha256', rzpKeySecret)
      .update(`${pendingPayId}|${rzpSubId1}`)
      .digest('hex');

    await request(app.getHttpServer())
      .post('/api/v1/billing/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        razorpayPaymentId: pendingPayId,
        razorpaySubscriptionId: rzpSubId1,
        razorpaySignature: pendingSig,
      })
      .expect(400);

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(402);

    // Scenario 7: Failed payment keeps locked & records failure history
    await request(app.getHttpServer())
      .post('/api/v1/billing/payment-failed')
      .set('Authorization', `Bearer ${token}`)
      .send({
        razorpaySubscriptionId: rzpSubId1,
        razorpayPaymentId: `pay_failed_init_${unique}`,
        failureCode: 'PAYMENT_FAILED',
        failureReason: 'UPI mandate declined by user',
      })
      .expect(201);

    const postFailSummary = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(postFailSummary.body.access.allowed).toBe(false);
    expect(postFailSummary.body.recentPayments.some((p: any) => p.status === 'failed')).toBe(true);

    // ----------------------------------------------------------------
    // Scenario 5 & Scenario 6: Successful ₹1 payment + Automatic feature unlocking
    // ----------------------------------------------------------------
    mockPaymentStatus = 'captured';
    const paidPayId1 = `pay_paid_1_${unique}`;
    const paidSig1 = crypto
      .createHmac('sha256', rzpKeySecret)
      .update(`${paidPayId1}|${rzpSubId1}`)
      .digest('hex');

    const verifyRes1 = await request(app.getHttpServer())
      .post('/api/v1/billing/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        razorpayPaymentId: paidPayId1,
        razorpaySubscriptionId: rzpSubId1,
        razorpaySignature: paidSig1,
      })
      .expect(201);

    expect(verifyRes1.body.success).toBe(true);
    expect(verifyRes1.body.subscription.paymentStatus).toBe('PAID');
    expect(verifyRes1.body.subscription.accessStatus).toBe('ACTIVE');
    expect(Number(verifyRes1.body.attempt.totalAmount)).toBe(1);
    expect(verifyRes1.body.subscription.nextBillingAt).toBeTruthy();
    expect(verifyRes1.body.subscription.paidThroughAt).toBeTruthy();

    // All protected modules automatically unlock now!
    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/waba/status')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/contacts')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/users')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // ----------------------------------------------------------------
    // Scenario 9: Duplicate payment callback & duplicate webhook replay
    // ----------------------------------------------------------------
    const dupVerify = await request(app.getHttpServer())
      .post('/api/v1/billing/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        razorpayPaymentId: paidPayId1,
        razorpaySubscriptionId: rzpSubId1,
        razorpaySignature: paidSig1,
      })
      .expect(201);
    expect(dupVerify.body.duplicate).toBe(true);

    // ----------------------------------------------------------------
    // Scenario 10: Monthly renewal webhook creates Cycle #2 payment record & extends dates
    // ----------------------------------------------------------------
    const renewEvtId = `evt_renew_${unique}`;
    createdWebhookIds.push(renewEvtId);
    const futureStart = Math.floor(Date.now() / 1000) + 86400;
    const futureEnd = futureStart + 30 * 86400;
    const renewBody = JSON.stringify({
      event: 'subscription.charged',
      payload: {
        subscription: { entity: { id: rzpSubId1, current_start: futureStart, current_end: futureEnd } },
        payment: { entity: { id: `pay_renew_${unique}`, amount: 100, method: 'upi' } },
      },
    });
    await request(app.getHttpServer())
      .post('/api/v1/billing/razorpay/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(renewBody))
      .set('x-razorpay-event-id', renewEvtId)
      .send(renewBody)
      .expect(201);

    const attemptsAfterRenew = await prisma.paymentAttempt.findMany({
      where: { organizationId: orgId, status: 'captured' },
    });
    expect(attemptsAfterRenew.length).toBe(2);

    // ----------------------------------------------------------------
    // Scenario 11: Failed renewal -> overdue grace -> halted -> locked (402)
    // ----------------------------------------------------------------
    const failRenewEvtId = `evt_fail_renew_${unique}`;
    createdWebhookIds.push(failRenewEvtId);
    const failRenewRaw = JSON.stringify({
      event: 'payment.failed',
      payload: {
        payment: {
          entity: {
            id: `pay_fail_renew_${unique}`,
            subscription_id: rzpSubId1,
            amount: 100,
            error_code: 'BAD_REQUEST_ERROR',
            error_description: 'Autopay mandate failed due to insufficient balance',
          },
        },
      },
    });
    await request(app.getHttpServer())
      .post('/api/v1/billing/razorpay/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(failRenewRaw))
      .set('x-razorpay-event-id', failRenewEvtId)
      .send(failRenewRaw)
      .expect(201);

    // Still within grace period -> PAYMENT_OVERDUE allowed temporarily
    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // Webhook halted locks access immediately
    const haltEvtId = `evt_halt_${unique}`;
    createdWebhookIds.push(haltEvtId);
    const haltRaw = JSON.stringify({
      event: 'subscription.halted',
      payload: { subscription: { entity: { id: rzpSubId1 } } },
    });
    await request(app.getHttpServer())
      .post('/api/v1/billing/razorpay/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', signWebhook(haltRaw))
      .set('x-razorpay-event-id', haltEvtId)
      .send(haltRaw)
      .expect(201);

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(402);

    // ----------------------------------------------------------------
    // Scenario 12: Subscription AutoPay cancellation preserves historical payments & keeps access ACTIVE until paid-through date
    // ----------------------------------------------------------------
    await prisma.subscription.updateMany({
      where: { organizationId: orgId },
      data: {
        status: 'active',
        accessStatus: 'ACTIVE',
        autoPayStatus: 'ACTIVE',
        paymentStatus: 'PAID',
        currentPeriodEnd: new Date(Date.now() + 10 * 86400 * 1000),
        paidThroughAt: new Date(Date.now() + 10 * 86400 * 1000),
      },
    });
    const cancelRes = await request(app.getHttpServer())
      .post('/api/v1/billing/cancel')
      .set('Authorization', `Bearer ${token}`)
      .send({ cancelAtPeriodEnd: false, reason: 'Testing AutoPay stop without revoking paid access' })
      .expect(201);

    expect(cancelRes.body.subscription.autoPayStatus).toBe('CANCELLED');
    expect(cancelRes.body.subscription.accessStatus).toBe('ACTIVE');

    // Paid-through date is +10 days so access MUST remain ACTIVE (200)
    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    const historyPreserved = await prisma.paymentAttempt.findMany({ where: { organizationId: orgId } });
    expect(historyPreserved.length).toBeGreaterThanOrEqual(4);

    // ----------------------------------------------------------------
    // Scenario 13: Expired access locks automatically via backend sweep
    // ----------------------------------------------------------------
    await prisma.subscription.updateMany({
      where: { organizationId: orgId },
      data: {
        status: 'active',
        paymentStatus: 'PAID',
        accessStatus: 'ACTIVE',
        currentPeriodEnd: new Date(Date.now() - 10 * 86400 * 1000),
        paidThroughAt: new Date(Date.now() - 10 * 86400 * 1000),
        graceEndsAt: new Date(Date.now() - 5 * 86400 * 1000),
      },
    });
    await reconciler.runSweep();
    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(402);

    // ----------------------------------------------------------------
    // Scenarios 14 & 15: Payment after expiry + Automatic feature reactivation
    // ----------------------------------------------------------------
    const reSub = await request(app.getHttpServer())
      .post('/api/v1/billing/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);
    const rzpSubId2 = reSub.body.razorpaySubscriptionId as string;
    const payReactivate = `pay_reactivate_${unique}`;
    const sigReactivate = crypto
      .createHmac('sha256', rzpKeySecret)
      .update(`${payReactivate}|${rzpSubId2}`)
      .digest('hex');

    await request(app.getHttpServer())
      .post('/api/v1/billing/verify')
      .set('Authorization', `Bearer ${token}`)
      .send({
        razorpayPaymentId: payReactivate,
        razorpaySubscriptionId: rzpSubId2,
        razorpaySignature: sigReactivate,
      })
      .expect(201);

    await request(app.getHttpServer())
      .get('/api/v1/reports/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // ----------------------------------------------------------------
    // Scenario 16: Delayed or missed webhook recovery via POST /billing/reconcile
    // ----------------------------------------------------------------
    const subDelayInit = await request(app.getHttpServer())
      .post('/api/v1/billing/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);
    const delayedRzpSubId = subDelayInit.body.razorpaySubscriptionId as string;
    await prisma.subscription.updateMany({
      where: { organizationId: orgId },
      data: { status: 'created', paymentStatus: 'PENDING', accessStatus: 'LOCKED' },
    });
    mockRemoteSubStatus = 'active';
    mockPaidInvoices = [{ id: `inv_delay_${unique}`, status: 'paid', payment_id: `pay_delayed_wh_${unique}` }];

    const reconcileRes = await request(app.getHttpServer())
      .post('/api/v1/billing/reconcile')
      .set('Authorization', `Bearer ${token}`)
      .send({ razorpaySubscriptionId: delayedRzpSubId })
      .expect(201);

    expect(reconcileRes.body.reconciled).toBe(true);
    expect(reconcileRes.body.syncedPaymentId).toBe(`pay_delayed_wh_${unique}`);
    expect(reconcileRes.body.access.allowed).toBe(true);

    // ----------------------------------------------------------------
    // Scenario 17: Super Admin configurable fee, manual grant/revoke without mutating payments + RocayPay preserved
    // ----------------------------------------------------------------
    const superAdmin = await prisma.user.findFirst({
      where: { role: { name: 'super_admin' } },
      include: { role: true },
    });
    expect(superAdmin).toBeTruthy();

    // Test changing fee & grace days via Super Admin
    const updatedCfg = await billing.adminUpdatePlatformConfig(
      { monthlyFeeInr: 499, gracePeriodDays: 5 },
      Number(superAdmin!.id),
    );
    expect(updatedCfg.monthlyFeeInr).toBe(499);
    expect(updatedCfg.gracePeriodDays).toBe(5);
    expect(updatedCfg.platformPlan?.razorpayPlanId).toBeNull();

    // Restore ₹1 fee immediately via Super Admin
    const restoredCfg = await billing.adminUpdatePlatformConfig(
      { monthlyFeeInr: 1, gracePeriodDays: 3 },
      Number(superAdmin!.id),
    );
    expect(restoredCfg.monthlyFeeInr).toBe(1);

    // Manual override on a separate unpaid user (preserving paymentStatus: 'UNPAID')
    const regUnpaid = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'Manual',
        lastName: 'Override',
        organizationName: `Manual Org ${unique}`,
        email: `manual.override.${unique}@example.com`,
        password,
      })
      .expect(201);
    const manualOrgId = BigInt(regUnpaid.body.organization.id);
    const manualUserId = Number(regUnpaid.body.user.sub);
    createdOrgIds.push(manualOrgId);

    await billing.adminOverrideUserAccess(manualUserId, Number(superAdmin!.id), {
      action: 'grant',
      durationDays: 15,
      reason: 'VIP support temporary grant',
    });

    const afterGrant = await billing.checkAccess(Number(manualOrgId));
    expect(afterGrant.allowed).toBe(true);
    expect(afterGrant.accessStatus).toBe('ACTIVE');
    expect(afterGrant.paymentStatus).toBe('UNPAID'); // NOT silently rewritten!
    expect(afterGrant.manualAccessOverride).toBe(true);

    await billing.adminOverrideUserAccess(manualUserId, Number(superAdmin!.id), {
      action: 'revoke',
      reason: 'Revoke after manual test',
    });
    const afterRevoke = await billing.checkAccess(Number(manualOrgId));
    expect(afterRevoke.allowed).toBe(false);
    expect(afterRevoke.accessStatus).toBe('LOCKED');

    // Audit log recorded for both grant and revoke
    const overrideAudits = await prisma.auditLog.findMany({
      where: { organizationId: manualOrgId, action: { startsWith: 'user.admin_access_' } },
    });
    expect(overrideAudits.length).toBe(2);

    // Preserved RocayPay one-time customer order endpoint still functions independently
    const rocayOrder = await request(app.getHttpServer())
      .post('/api/v1/billing/onetime/order')
      .set('Authorization', `Bearer ${token}`)
      .send({ planId: restoredCfg.platformPlanId })
      .expect(201);
    expect(rocayOrder.body.flow).toBe('order');
    expect(rocayOrder.body.gateway).toBe('razorpay_onetime');

    // Super Admin overview metrics & user-wise access check
    const overview = await billing.adminOverview();
    expect(overview.totalRegisteredUsers).toBeGreaterThanOrEqual(2);
    expect(overview.paidUsersCount).toBeGreaterThanOrEqual(1);
    const usersAccess = await billing.adminListUsersWithAccess();
    expect(usersAccess.some((u) => u.userId === userId && u.paymentStatus === 'PAID')).toBe(true);
    expect(usersAccess.some((u) => u.userId === manualUserId && u.paymentStatus === 'UNPAID')).toBe(true);
  }, 60000);
});
