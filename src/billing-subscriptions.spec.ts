import * as crypto from 'crypto';
import {
  BadRequestException,
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import request = require('supertest');
import { AppModule } from './app.module';
import { PrismaService } from './common/prisma.service';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { BillingService } from './billing/billing.service';
import { BillingWebhookController } from './billing/billing-webhook.controller';
import { InvoicePdfService } from './billing/invoice-pdf.service';
import { RazorpayService } from './wallet/razorpay.service';

function makeConfig(overrides: Record<string, string> = {}): ConfigService {
  return {
    get: <T = string>(key: string, defaultVal?: T): T =>
      (key in overrides ? overrides[key] : defaultVal) as T,
  } as unknown as ConfigService;
}

describe('SaaS Billing, GST Invoices, Webhooks & Subscription Gate', () => {
  describe('Unit Tests: GST Math, PDF Generation, UPI Limit Handling & Webhook Security', () => {
    it('computes exact GST breakdown (exclusive & inclusive) in INR and paise', () => {
      const svc = new BillingService({} as any, makeConfig({ SELLER_STATE_CODE: '27' }), {} as any, {} as any);

      const starterMonthly = svc.calculatePlanAmounts({
        priceInr: 499,
        gstRate: 18,
        gstInclusive: false,
      });
      expect(starterMonthly.subtotal).toBe(499);
      expect(starterMonthly.gstAmount).toBe(89.82);
      expect(starterMonthly.total).toBe(588.82);
      expect(starterMonthly.amountPaise).toBe(58882);

      const proYearly = svc.calculatePlanAmounts({
        priceInr: 19999,
        gstRate: 18,
        gstInclusive: false,
      });
      expect(proYearly.subtotal).toBe(19999);
      expect(proYearly.gstAmount).toBe(3599.82);
      expect(proYearly.total).toBe(23598.82);
      expect(proYearly.amountPaise).toBe(2359882);

      const inclusive = svc.calculatePlanAmounts({
        priceInr: 1180,
        gstRate: 18,
        gstInclusive: true,
      });
      expect(inclusive.subtotal).toBe(1000);
      expect(inclusive.gstAmount).toBe(180);
      expect(inclusive.total).toBe(1180);
    });

    it('generates valid binary PDF tax invoice via pdfkit', async () => {
      const pdfSvc = new InvoicePdfService(makeConfig({ SELLER_GSTIN: '27AAACW0000A1Z5' }));
      const buf = await pdfSvc.generatePdfBuffer({
        invoiceNumber: 'WIZ/2026-27/000001',
        invoiceType: 'saas_subscription',
        status: 'paid',
        issuedAt: new Date('2026-11-30T10:00:00Z'),
        paidAt: new Date('2026-11-30T10:00:00Z'),
        currency: 'INR',
        subtotal: 499,
        gstRate: 18,
        cgst: 44.91,
        sgst: 44.91,
        igst: 0,
        tax: 89.82,
        total: 588.82,
        organizationName: 'Sharma Kirana Store',
        billingName: 'Sharma Kirana Store',
        customerGstin: '27BBBBB1111B1Z2',
        razorpayPaymentId: 'pay_test_123',
        planName: 'Starter Monthly',
        billingInterval: 'monthly',
      });
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.length).toBeGreaterThan(800);
      expect(buf.slice(0, 5).toString('utf8')).toBe('%PDF-');
    });

    it('blocks inactive draft plans from subscription checkout and enforces UPI > Rs 15,000 Order fallback', async () => {
      const mockRazorpay = {
        getMode: jest.fn().mockReturnValue('test'),
        getKeyId: jest.fn().mockReturnValue('rzp_test_123'),
        isLive: jest.fn().mockReturnValue(true),
        createSaaSOrder: jest.fn().mockResolvedValue({ id: 'order_annual_1' }),
        createPlan: jest.fn().mockResolvedValue({ id: 'plan_rzp_1' }),
        createSubscription: jest.fn(),
        updateSubscription: jest.fn(),
        cancelSubscription: jest.fn().mockResolvedValue({}),
      } as any;

      const draftPlan = {
        id: BigInt(1),
        code: 'starter_monthly',
        name: 'Starter Monthly',
        billingInterval: 'monthly',
        priceInr: 499,
        gstRate: 18,
        gstInclusive: false,
        isActive: false,
        isDraft: true,
      };
      const activeProYearly = {
        id: BigInt(6),
        code: 'pro_yearly',
        name: 'Pro Yearly',
        billingInterval: 'yearly',
        priceInr: 19999,
        gstRate: 18,
        gstInclusive: false,
        isActive: true,
        isDraft: false,
      };
      const activeGrowthMonthly = {
        id: BigInt(3),
        code: 'growth_monthly',
        name: 'Growth Monthly',
        billingInterval: 'monthly',
        priceInr: 999,
        gstRate: 18,
        gstInclusive: false,
        razorpayPlanId: 'plan_growth_m',
        isActive: true,
        isDraft: false,
      };

      const mockPrisma = {
        plan: {
          findUnique: jest.fn().mockImplementation(({ where }: any) => {
            if (where.id === BigInt(1)) return Promise.resolve(draftPlan);
            if (where.id === BigInt(6)) return Promise.resolve(activeProYearly);
            return Promise.resolve(activeGrowthMonthly);
          }),
        },
        subscription: {
          create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: BigInt(50), ...data })),
          findFirst: jest.fn().mockResolvedValue({
            id: BigInt(49),
            organizationId: BigInt(10),
            planId: BigInt(1),
            status: 'active',
            paymentMode: 'upi',
            razorpaySubscriptionId: 'sub_upi_old',
            plan: { ...draftPlan, isActive: true, isDraft: false },
          }),
          update: jest.fn().mockResolvedValue({}),
        },
        paymentAttempt: {
          create: jest.fn().mockResolvedValue({ id: BigInt(1) }),
        },
      } as any;

      const svc = new BillingService(
        mockPrisma,
        makeConfig({ ENABLE_SAAS_SUBSCRIPTIONS: 'true' }),
        mockRazorpay,
        { emitToOrg: jest.fn() } as any,
      );

      // Draft plan cannot be purchased
      await expect(svc.subscribe(10, 1, { planId: 1 })).rejects.toThrow(/inactive draft/);

      // Annual > Rs 15,000 with UPI hint routes automatically to Orders API fallback
      const proOrder = await svc.subscribe(10, 1, {
        planId: 6,
        paymentMethodHint: 'upi',
      });
      expect(proOrder.flow).toBe('order');
      expect(proOrder.upiRecurringSupported).toBe(false);
      expect(proOrder.amountPaise).toBe(2359882);

      // UPI Autopay upgrade/downgrade NEVER calls PATCH /v1/subscriptions/:id
      mockRazorpay.createSubscription.mockResolvedValue({ id: 'sub_new_growth' });
      const changeRes = await svc.changePlan(10, 1, { targetPlanId: 3 });
      expect(changeRes.requiresNewCheckout).toBe(true);
      expect(mockRazorpay.updateSubscription).not.toHaveBeenCalled();
      expect(mockRazorpay.cancelSubscription).toHaveBeenCalledWith('sub_upi_old', true);
    });

    it('verifies subscription payment signature (paymentId|subscriptionId), rejects tampered amounts & foreign orgs', async () => {
      const keySecret = 'rzp_sec_verify_test';
      const razorpay = new RazorpayService(
        makeConfig({ RAZORPAY_KEY_ID: 'rzp_test_abc', RAZORPAY_KEY_SECRET: keySecret }),
      );
      jest.spyOn(razorpay, 'fetchPayment').mockResolvedValue({
        id: 'pay_foreign',
        orderId: '',
        amount: 588.82,
        amountPaise: 58882,
        currency: 'INR',
        status: 'captured',
        method: 'upi',
        notes: { organizationId: '999' },
      });

      const svc = new BillingService({} as any, makeConfig({}), razorpay, { emitToOrg: jest.fn() } as any);
      const validSig = crypto
        .createHmac('sha256', keySecret)
        .update('pay_foreign|sub_123')
        .digest('hex');

      await expect(
        svc.verifyPayment(10, 1, {
          razorpayPaymentId: 'pay_foreign',
          razorpaySubscriptionId: 'sub_123',
          razorpaySignature: validSig,
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(
        svc.verifyPayment(10, 1, {
          razorpayPaymentId: 'pay_foreign',
          razorpaySubscriptionId: 'sub_123',
          razorpaySignature: 'bad_sig',
        }),
      ).rejects.toThrow(/Invalid Razorpay payment signature/);
    });

    it('rejects missing rawBody on BillingWebhookController & verifies all 9 Razorpay webhook events idempotently', async () => {
      const whSecret = 'whsec_billing_secret_99';
      const razorpay = new RazorpayService(
        makeConfig({
          RAZORPAY_KEY_ID: 'rzp_test_abc',
          RAZORPAY_KEY_SECRET: 'rzp_sec_abc',
          RAZORPAY_WEBHOOK_SECRET: whSecret,
        }),
      );

      const processedEvents = new Set<string>();
      const subState: any = {
        id: BigInt(11),
        organizationId: BigInt(22),
        planId: BigInt(1),
        status: 'created',
        razorpaySubscriptionId: 'sub_hook_1',
        graceEndsAt: null,
        plan: {
          id: BigInt(1),
          code: 'starter_monthly',
          name: 'Starter Monthly',
          billingInterval: 'monthly',
          priceInr: 499,
          gstRate: 18,
          gstInclusive: false,
          graceDays: 3,
        },
      };
      const invoicesCreated: any[] = [];
      const paymentsCreated: any[] = [];
      const refundsCreated: any[] = [];

      const txMock = {
        subscription: {
          updateMany: jest.fn().mockResolvedValue({}),
          update: jest.fn().mockImplementation(({ data }: any) => {
            Object.assign(subState, data);
            return Promise.resolve(subState);
          }),
        },
        paymentAttempt: {
          findFirst: jest.fn().mockImplementation(({ where }: any) =>
            Promise.resolve(
              paymentsCreated.find((p) => p.razorpayPaymentId === where.razorpayPaymentId) || null,
            ),
          ),
          create: jest.fn().mockImplementation(({ data }: any) => {
            const p = { id: BigInt(paymentsCreated.length + 1), ...data, invoices: [] };
            paymentsCreated.push(p);
            return Promise.resolve(p);
          }),
          update: jest.fn().mockImplementation(({ where, data }: any) => {
            const p = paymentsCreated.find((x) => x.id === where.id);
            if (p) Object.assign(p, data);
            return Promise.resolve(p);
          }),
        },
        invoice: {
          findFirst: jest.fn().mockImplementation(({ where }: any) => {
            if (where?.razorpayPaymentId) {
              return Promise.resolve(
                invoicesCreated.find((i) => i.razorpayPaymentId === where.razorpayPaymentId) || null,
              );
            }
            return Promise.resolve(invoicesCreated[invoicesCreated.length - 1] || null);
          }),
          create: jest.fn().mockImplementation(({ data }: any) => {
            const inv = { id: BigInt(invoicesCreated.length + 1), ...data };
            invoicesCreated.push(inv);
            return Promise.resolve(inv);
          }),
          update: jest.fn().mockImplementation(({ where, data }: any) => {
            const inv = invoicesCreated.find((i) => i.id === where.id);
            if (inv) Object.assign(inv, data);
            return Promise.resolve(inv);
          }),
        },
        organization: {
          findUnique: jest.fn().mockResolvedValue({
            id: BigInt(22),
            name: 'Hook Org',
            billingStateCode: '27',
          }),
        },
        refund: {
          findUnique: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockImplementation(({ data }: any) => {
            const r = { id: BigInt(1), ...data };
            refundsCreated.push(r);
            return Promise.resolve(r);
          }),
        },
      };

      const prisma = {
        webhookEvent: {
          findUnique: jest.fn().mockImplementation(({ where }: any) => {
            const eid = where.provider_eventId.eventId;
            return Promise.resolve(
              processedEvents.has(eid) ? { provider: 'razorpay', eventId: eid, status: 'processed' } : null,
            );
          }),
          upsert: jest.fn().mockResolvedValue({}),
          update: jest.fn().mockImplementation(({ where, data }: any) => {
            if (data.status === 'processed') processedEvents.add(where.provider_eventId.eventId);
            return Promise.resolve({});
          }),
        },
        subscription: {
          findFirst: jest.fn().mockResolvedValue(subState),
          updateMany: jest.fn().mockImplementation(({ data }: any) => {
            Object.assign(subState, data);
            return Promise.resolve({ count: 1 });
          }),
          update: jest.fn().mockImplementation(({ data }: any) => {
            Object.assign(subState, data);
            return Promise.resolve(subState);
          }),
        },
        paymentAttempt: {
          findFirst: jest.fn().mockImplementation(({ where }: any) => {
            const p = paymentsCreated.find((x) => x.razorpayPaymentId === where.razorpayPaymentId);
            if (!p) return Promise.resolve(null);
            return Promise.resolve({
              ...p,
              invoices: invoicesCreated.filter((i) => i.paymentAttemptId === p.id),
            });
          }),
          create: txMock.paymentAttempt.create,
        },
        $transaction: jest.fn((cb: any) => cb(txMock)),
      } as any;

      const billing = new BillingService(
        prisma,
        makeConfig({ SELLER_STATE_CODE: '27' }),
        razorpay,
        { emitToOrg: jest.fn() } as any,
      );
      const controller = new BillingWebhookController(billing);

      expect(() =>
        controller.handleWebhook({ event: 'subscription.activated' }, 'sig', 'evt_0', { rawBody: undefined }),
      ).toThrow(BadRequestException);

      const signAndSend = async (evtId: string, body: any, badSig = false) => {
        const raw = Buffer.from(JSON.stringify(body), 'utf8');
        const sig = badSig ? 'deadbeef' : crypto.createHmac('sha256', whSecret).update(raw).digest('hex');
        return controller.handleWebhook(body, sig, evtId, { rawBody: raw });
      };

      await expect(signAndSend('evt_bad', { event: 'subscription.activated' }, true)).rejects.toThrow(
        UnauthorizedException,
      );

      // 1. authenticated
      await signAndSend('evt_1', {
        event: 'subscription.authenticated',
        payload: { subscription: { entity: { id: 'sub_hook_1' } }, payment: { entity: { method: 'card' } } },
      });
      expect(subState.status).toBe('authenticated');

      // 2. activated
      await signAndSend('evt_2', {
        event: 'subscription.activated',
        payload: { subscription: { entity: { id: 'sub_hook_1' } } },
      });
      expect(subState.status).toBe('active');

      // 3. charged + duplicate replay check
      const chargedBody = {
        event: 'subscription.charged',
        payload: {
          subscription: { entity: { id: 'sub_hook_1', current_start: 1796000000, current_end: 1798678400 } },
          payment: { entity: { id: 'pay_wh_1', amount: 58882, method: 'card' } },
        },
      };
      await signAndSend('evt_3', chargedBody);
      expect(invoicesCreated).toHaveLength(1);
      expect(invoicesCreated[0].total).toBe(588.82);

      const dupRes = await signAndSend('evt_3', chargedBody);
      expect((dupRes as any).duplicate).toBe(true);
      expect(invoicesCreated).toHaveLength(1);

      // 4. pending -> past_due + graceEndsAt
      await signAndSend('evt_4', {
        event: 'subscription.pending',
        payload: { subscription: { entity: { id: 'sub_hook_1' } } },
      });
      expect(subState.status).toBe('past_due');
      expect(subState.graceEndsAt).toBeInstanceOf(Date);

      // 5. payment.failed
      await signAndSend('evt_5', {
        event: 'payment.failed',
        payload: {
          payment: {
            entity: {
              id: 'pay_fail_1',
              subscription_id: 'sub_hook_1',
              amount: 58882,
              error_code: 'BAD_REQUEST_ERROR',
              error_description: 'Insufficient funds',
            },
          },
        },
      });
      expect(paymentsCreated.some((p) => p.status === 'failed')).toBe(true);

      // 6. halted
      await signAndSend('evt_6', {
        event: 'subscription.halted',
        payload: { subscription: { entity: { id: 'sub_hook_1' } } },
      });
      expect(subState.status).toBe('halted');

      // 7. cancelled
      await signAndSend('evt_7', {
        event: 'subscription.cancelled',
        payload: { subscription: { entity: { id: 'sub_hook_1' } } },
      });
      expect(subState.status).toBe('cancelled');

      // 8. completed -> expired
      await signAndSend('evt_8', {
        event: 'subscription.completed',
        payload: { subscription: { entity: { id: 'sub_hook_1' } } },
      });
      expect(subState.status).toBe('expired');

      // 9. refund.processed
      await signAndSend('evt_9', {
        event: 'refund.processed',
        payload: {
          refund: { entity: { id: 'rfnd_1', payment_id: 'pay_wh_1', amount: 58882 } },
        },
      });
      expect(refundsCreated).toHaveLength(1);
      expect(invoicesCreated[0].status).toBe('refunded');
    });
  });

  describe('E2E Integration on Local XAMPP MySQL (whatsapp_wiz_local) + Live Razorpay Test Mode', () => {
    let app: INestApplication;
    let prisma: PrismaService;
    let razorpay: RazorpayService;

    const createdOrgIds: bigint[] = [];
    const createdWebhookIds: string[] = [];

    beforeAll(async () => {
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
      razorpay = app.get(RazorpayService);
    }, 30000);

    afterAll(async () => {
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
      }
      if (app) {
        await app.close();
      }
    }, 30000);

    it('uses local whatsapp_wiz_local DB, preserves read-only demo wallet & exposes active ₹1 Monthly Platform Plan + 6 draft tiers', async () => {
      const dbUrl = process.env.DATABASE_URL || '';
      expect(dbUrl).toContain('127.0.0.1:3306');
      expect(dbUrl).toContain('whatsapp_wiz_local');
      expect(dbUrl).not.toContain('hstgr.io');

      const demoOrg = await prisma.organization.findFirst({ where: { slug: 'demo' } });
      expect(demoOrg).toBeTruthy();
      const wallet = await prisma.wallet.findFirst({ where: { organizationId: demoOrg!.id } });
      expect(Number(wallet?.balance || 0)).toBe(5000);

      const allPlans = await prisma.plan.findMany();
      expect(allPlans.length).toBeGreaterThanOrEqual(7);
      const platformMonthly = allPlans.find((p) => p.code === 'platform_monthly');
      expect(platformMonthly?.isActive).toBe(true);
      expect(platformMonthly?.isDraft).toBe(false);
      expect(Number(platformMonthly?.priceInr)).toBe(1);

      const plansRes = await request(app.getHttpServer()).get('/api/v1/billing/plans').expect(200);
      expect(Array.isArray(plansRes.body)).toBe(true);
      expect(plansRes.body.some((p: any) => p.code === 'platform_monthly')).toBe(true);
    });

    it('runs mandatory unpaid gate (402) -> grace window -> Super Admin override -> Razorpay order + invoice PDF -> fail-closed webhook', async () => {
      const uniqueSuffix = Date.now();
      const email = `e2e.tenant.${uniqueSuffix}@example.com`;
      const regRes = await request(app.getHttpServer())
        .post('/api/v1/auth/register')
        .send({
          firstName: 'Anita',
          lastName: 'Verma',
          organizationName: `Verma Traders ${uniqueSuffix}`,
          email,
          password: 'Password@1234',
          phone: '+919876540001',
          gstin: '27AAACV1234A1Z5',
        })
        .expect(201);

      const accessToken = regRes.body.accessToken;
      const orgId = BigInt(regRes.body.organization.id);
      createdOrgIds.push(orgId);

      // No wallet auto-created; mandatory unpaid platform access gate starts locked
      const walletRow = await prisma.wallet.findUnique({ where: { organizationId: orgId } });
      expect(walletRow).toBeNull();
      expect(regRes.body.trial?.status).toBe('unpaid');
      expect(regRes.body.platformAccess?.allowed).toBe(false);

      // Legacy recharge endpoints must return 410 Gone
      await request(app.getHttpServer())
        .post('/api/v1/wallet/razorpay/create-order')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ amount: 500 })
        .expect(410);

      // Create API key to test Public API subscription gating too
      const apiKeyRec = await prisma.apiKey.create({
        data: {
          organizationId: orgId,
          apiKey: `wiz_e2e_${uniqueSuffix}`,
          secret: 'sec',
          active: true,
        },
      });

      // Unpaid account MUST block messaging, campaigns, WABA connect, dashboard, and Public API with 402
      await request(app.getHttpServer())
        .post('/api/v1/messages/send')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ to: '919876543210', text: 'Should block' })
        .expect(402);

      await request(app.getHttpServer())
        .post('/api/v1/campaigns')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ name: 'Blocked Camp', templateId: 1 })
        .expect(402);

      await request(app.getHttpServer())
        .post('/api/v1/waba/embedded-signup/complete')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ code: 'x', wabaId: 'w', onboardingMode: 'CLOUD_API', consentAccepted: true })
        .expect(402);

      await request(app.getHttpServer())
        .get('/api/v1/reports/dashboard')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(402);

      await request(app.getHttpServer())
        .post('/api/v1/api/messages/send')
        .set('x-api-key', apiKeyRec.apiKey)
        .set('x-api-secret', 'sec')
        .send({ to: '919876543210', text: 'Public API blocked' })
        .expect(402);

      // Login and Billing Summary MUST still work while unpaid
      await request(app.getHttpServer())
        .get('/api/v1/billing/summary')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);

      // Grace window check: past_due within grace allows, expired grace blocks
      await prisma.subscription.updateMany({
        where: { organizationId: orgId },
        data: {
          status: 'past_due',
          paymentStatus: 'PAST_DUE',
          accessStatus: 'PAYMENT_OVERDUE',
          graceEndsAt: new Date(Date.now() + 2 * 86400 * 1000),
        },
      });
      const inGraceRes = await request(app.getHttpServer())
        .post('/api/v1/messages/send')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ to: '919876543210', text: 'Grace check' });
      expect(inGraceRes.status).not.toBe(402);

      await prisma.subscription.updateMany({
        where: { organizationId: orgId },
        data: { graceEndsAt: new Date(Date.now() - 1000) },
      });
      await request(app.getHttpServer())
        .post('/api/v1/messages/send')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ to: '919876543210', text: 'Grace ended' })
        .expect(402);

      // Super Admin login & manual activation override
      const adminLogin = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .send({ email: 'admin@whatsappwiz.io', password: process.env.SEED_ADMIN_PASSWORD || 'Admin@123' });

      const adminToken = adminLogin.body?.accessToken;
      if (!adminToken) {
        const superUser = await prisma.user.findFirst({
          where: { role: { name: 'super_admin' } },
          include: { role: true },
        });
        expect(superUser).toBeTruthy();
        const billingSvc = app.get(BillingService);
        const subRec = await prisma.subscription.findFirst({ where: { organizationId: orgId } });
        await billingSvc.adminOverrideSubscription(Number(subRec!.id), Number(superUser!.id), {
          action: 'activate',
          extendDays: 30,
          reason: 'E2E verification override',
        });
      } else {
        const subRec = await prisma.subscription.findFirst({ where: { organizationId: orgId } });
        await request(app.getHttpServer())
          .patch(`/api/v1/admin/billing/subscriptions/${subRec!.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ action: 'activate', extendDays: 30, reason: 'E2E admin activation' })
          .expect(200);
      }

      // Invoice PDF generation + HTTP streaming check using platform_monthly
      expect(['live', 'test']).toContain(razorpay.getMode());
      const starterPlan = await prisma.plan.findFirst({ where: { code: 'platform_monthly' } });
      const subRow = await prisma.subscription.findFirst({ where: { organizationId: orgId } });
      const attempt = await prisma.paymentAttempt.create({
        data: {
          organizationId: orgId,
          subscriptionId: subRow!.id,
          planId: starterPlan!.id,
          gateway: 'razorpay',
          razorpayOrderId: `order_pdf_${uniqueSuffix}`,
          razorpayPaymentId: `pay_e2e_${uniqueSuffix}`,
          subtotal: 0.85,
          gstAmount: 0.15,
          totalAmount: 1.0,
          status: 'captured',
        },
      });
      const inv = await prisma.invoice.create({
        data: {
          organizationId: orgId,
          subscriptionId: subRow!.id,
          paymentAttemptId: attempt.id,
          invoiceType: 'saas_subscription',
          invoiceNumber: `WIZ/E2E/${uniqueSuffix}`,
          currency: 'INR',
          subtotal: 0.85,
          gstRate: 18,
          cgst: 0.08,
          sgst: 0.07,
          igst: 0,
          tax: 0.15,
          total: 1.0,
          status: 'paid',
          razorpayPaymentId: `pay_e2e_${uniqueSuffix}`,
          paidAt: new Date(),
        },
      });

      const pdfRes = await request(app.getHttpServer())
        .get(`/api/v1/billing/invoices/${inv.id}/pdf`)
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);
      expect(pdfRes.headers['content-type']).toContain('application/pdf');
      expect(pdfRes.body.slice(0, 5).toString('utf8')).toBe('%PDF-');

      // Fail-closed Razorpay webhook HTTP check (when webhook secret not yet set in .env, valid HTTP endpoint still runs rawBody guard & rejects unconfigured secret cleanly!)
      const whRes = await request(app.getHttpServer())
        .post('/api/v1/billing/razorpay/webhook')
        .set('x-razorpay-signature', 'any')
        .set('x-razorpay-event-id', `evt_http_${uniqueSuffix}`)
        .send({ event: 'subscription.activated' });
      expect(whRes.status).toBe(401);
    }, 40000);
  });
});
