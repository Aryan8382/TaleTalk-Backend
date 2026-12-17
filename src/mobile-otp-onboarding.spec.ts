import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request = require('supertest');
import { AppModule } from './app.module';
import { PrismaService } from './common/prisma.service';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { MessengerService } from './messages/messenger.service';

describe('Mobile OTP Auth, Guided Onboarding & Meta Billing Verification (E2E)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let messenger: MessengerService;
  const originalFetch = global.fetch;

  const createdOrgIds: bigint[] = [];
  const testMobiles: string[] = [];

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
    messenger = app.get(MessengerService);
  }, 30000);

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    if (prisma) {
      if (testMobiles.length > 0) {
        await prisma.mobileOtpChallenge.deleteMany({
          where: { mobile: { in: testMobiles } },
        });
      }
      for (const orgId of createdOrgIds) {
        await prisma.whatsappNumber.deleteMany({ where: { organizationId: orgId } });
        await prisma.wabaAccount.deleteMany({ where: { organizationId: orgId } });
        await prisma.subscription.deleteMany({ where: { organizationId: orgId } });
        await prisma.loginSession.deleteMany({
          where: { user: { organizationId: orgId } },
        });
        await prisma.user.deleteMany({ where: { organizationId: orgId } });
        await prisma.role.deleteMany({ where: { organizationId: orgId } });
        await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
      }
    }
    if (app) {
      await app.close();
    }
  }, 30000);

  it('blocks unauthenticated access to protected onboarding, dashboard, and billing routes', async () => {
    await request(app.getHttpServer()).get('/api/v1/waba/onboarding/status').expect(401);
    await request(app.getHttpServer()).post('/api/v1/waba/onboarding/complete').expect(401);
    await request(app.getHttpServer()).get('/api/v1/reports/dashboard').expect(401);
    await request(app.getHttpServer())
      .post('/api/v1/billing/trial/select')
      .send({ planId: 1 })
      .expect(401);
  });

  it('enforces OTP resend cooldown, wrong-attempt lockout, and expiry without pre-creating users', async () => {
    const suffix = String(Date.now()).slice(-7);
    const localMobile = `998${suffix}`;
    const e164Mobile = `+91${localMobile}`;
    testMobiles.push(e164Mobile);

    let capturedOtp = '';
    const otpSpy = jest
      .spyOn(messenger, 'sendAuthOtpTemplate')
      .mockImplementation(async (_to, otpCode, templateName, lang, creds) => {
        capturedOtp = otpCode;
        expect(templateName).toBe('nextdeal_auth_code');
        expect(creds?.phoneNumberId).toBe(process.env.PLATFORM_OTP_PHONE_NUMBER_ID);
        return { metaMessageId: `wamid.test.${Date.now()}`, status: 'sent' };
      });

    // 1. Send OTP
    const sendRes = await request(app.getHttpServer())
      .post('/api/v1/auth/otp/send')
      .send({ countryCode: '+91', mobile: localMobile })
      .expect(201);

    expect(otpSpy).toHaveBeenCalledTimes(1);
    expect(sendRes.body.success).toBe(true);
    expect(sendRes.body.deliveryChannel).toBe('whatsapp_platform_waba');
    expect(sendRes.body.devPreviewOtp).toBeUndefined();
    expect(JSON.stringify(sendRes.body)).not.toContain(capturedOtp);
    expect(JSON.stringify(sendRes.body)).not.toContain(
      process.env.PLATFORM_OTP_WABA_ACCESS_TOKEN || 'UNSET_SECRET',
    );

    // 2. Resend within 30s cooldown -> 429
    await request(app.getHttpServer())
      .post('/api/v1/auth/otp/send')
      .send({ countryCode: '+91', mobile: localMobile })
      .expect(429);

    // Confirm zero users created for this mobile so far
    expect(
      await prisma.user.count({ where: { mobile: e164Mobile } }),
    ).toBe(0);

    // 3. Five invalid OTP attempts trigger lockout on 6th attempt
    const wrongCode = capturedOtp === '000000' ? '999999' : '000000';
    for (let i = 0; i < 5; i++) {
      await request(app.getHttpServer())
        .post('/api/v1/auth/otp/verify')
        .send({ countryCode: '+91', mobile: localMobile, otp: wrongCode })
        .expect(401);
    }
    await request(app.getHttpServer())
      .post('/api/v1/auth/otp/verify')
      .send({ countryCode: '+91', mobile: localMobile, otp: capturedOtp })
      .expect(429);

    // 4. Bypass cooldown on challenge in DB to issue fresh OTP and test expiration
    await prisma.mobileOtpChallenge.updateMany({
      where: { mobile: e164Mobile, consumedAt: null },
      data: { cooldownUntil: new Date(Date.now() - 1000) },
    });

    await request(app.getHttpServer())
      .post('/api/v1/auth/otp/send')
      .send({ countryCode: '+91', mobile: localMobile })
      .expect(201);

    // Mark latest challenge expired in DB
    await prisma.mobileOtpChallenge.updateMany({
      where: { mobile: e164Mobile, consumedAt: null },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    await request(app.getHttpServer())
      .post('/api/v1/auth/otp/verify')
      .send({ countryCode: '+91', mobile: localMobile, otp: capturedOtp })
      .expect(400);
  });

  it('completes full Model 1 customer journey: OTP verify -> register -> Not Connected -> Meta WABA verify -> authoritative Meta Billing -> trial selection -> Connected dashboard', async () => {
    const suffix = String(Date.now() + 17).slice(-7);
    const localMobile = `987${suffix}`;
    const e164Mobile = `+91${localMobile}`;
    testMobiles.push(e164Mobile);

    let capturedOtp = '';
    jest
      .spyOn(messenger, 'sendAuthOtpTemplate')
      .mockImplementation(async (_to, otpCode) => {
        capturedOtp = otpCode;
        return { metaMessageId: `wamid.onb.${Date.now()}`, status: 'sent' };
      });

    // Step 1: Send OTP & Verify (New User -> NO User/Org created yet!)
    await request(app.getHttpServer())
      .post('/api/v1/auth/otp/send')
      .send({ countryCode: '+91', mobile: localMobile })
      .expect(201);

    const verifyNewRes = await request(app.getHttpServer())
      .post('/api/v1/auth/otp/verify')
      .send({ countryCode: '+91', mobile: localMobile, otp: capturedOtp })
      .expect(201);

    expect(verifyNewRes.body.status).toBe('registration_required');
    expect(verifyNewRes.body.isNewUser).toBe(true);
    expect(verifyNewRes.body.registrationToken).toBeTruthy();

    // Critical check: account & org MUST NOT exist before registration completion!
    expect(await prisma.user.count({ where: { mobile: e164Mobile } })).toBe(0);

    // Step 2: Complete OTP Registration -> creates Org + User + 7-day Trial
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/otp/register')
      .send({
        registrationToken: verifyNewRes.body.registrationToken,
        businessName: `Onboard Flow Co ${suffix}`,
        firstName: 'Aarav',
        lastName: 'Patel',
      })
      .expect(201);

    expect(regRes.body.accessToken).toBeTruthy();
    expect(regRes.body.onboardingCompleted).toBe(false);
    expect(regRes.body.hasConnectedWaba).toBe(false);

    const orgId = BigInt(regRes.body.organization.id);
    createdOrgIds.push(orgId);
    const jwt = regRes.body.accessToken;

    // Step 3: Existing user OTP login logs directly into existing workspace
    await prisma.mobileOtpChallenge.updateMany({
      where: { mobile: e164Mobile },
      data: { cooldownUntil: new Date(Date.now() - 1000) },
    });
    await request(app.getHttpServer())
      .post('/api/v1/auth/otp/send')
      .send({ countryCode: '+91', mobile: localMobile })
      .expect(201);

    const loginExistingRes = await request(app.getHttpServer())
      .post('/api/v1/auth/otp/verify')
      .send({ countryCode: '+91', mobile: localMobile, otp: capturedOtp })
      .expect(201);

    expect(loginExistingRes.body.status).toBe('authenticated');
    expect(loginExistingRes.body.isNewUser).toBe(false);
    expect(String(loginExistingRes.body.user.organizationId)).toBe(
      String(regRes.body.organization.id),
    );

    // Mandatory Monthly Platform Fee gate: newly registered unpaid tenant must hit 402 on WABA endpoints until paid
    await request(app.getHttpServer())
      .get('/api/v1/waba/onboarding/status')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(402);

    await prisma.subscription.updateMany({
      where: { organizationId: orgId },
      data: {
        status: 'active',
        paymentStatus: 'PAID',
        accessStatus: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86400 * 1000),
        paidThroughAt: new Date(Date.now() + 30 * 86400 * 1000),
        lastPaymentAt: new Date(),
      },
    });

    // Step 4: Paid tenant Onboarding Status shows Status: Not Connected & blocks premature completion
    const preStatus = await request(app.getHttpServer())
      .get('/api/v1/waba/onboarding/status')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(200);

    expect(preStatus.body.whatsapp.connected).toBe(false);
    expect(preStatus.body.whatsapp.statusLabel).toBe('Not Connected');
    expect(preStatus.body.readyForDashboard).toBe(false);

    await request(app.getHttpServer())
      .post('/api/v1/waba/onboarding/complete')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(400);

    // Step 5: Complete Meta Embedded Signup v4 with authoritative primary_funding_id -> CONFIGURED
    const wabaId = `waba_onb_${suffix}`;
    const phoneId = `pn_onb_${suffix}`;
    const bizId = `biz_onb_${suffix}`;

    let mockFundingId: string | undefined = `pf_${suffix}`;
    let mockReviewStatus = 'APPROVED';

    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return {
          ok: true,
          json: async () => ({ access_token: `EAAG_ONB_TOKEN_${suffix}`, expires_in: 5184000 }),
        } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: process.env.META_APP_ID,
              is_valid: true,
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: [wabaId] },
              ],
            },
          }),
        } as any;
      }
      if (url.includes(`/${wabaId}/phone_numbers`)) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: phoneId,
                display_phone_number: '+91 98765 43210',
                verified_name: 'Onboard Flow Co',
                quality_rating: 'GREEN',
                status: 'CONNECTED',
                platform_type: 'CLOUD_API',
              },
            ],
          }),
        } as any;
      }
      if (url.includes(`/${wabaId}/subscribed_apps`)) {
        return { ok: true, json: async () => ({ success: true }) } as any;
      }
      if (url.includes(`/${wabaId}`)) {
        return {
          ok: true,
          json: async () => ({
            id: wabaId,
            name: 'Onboard Flow WABA',
            account_review_status: mockReviewStatus,
            owner_business_info: { id: bizId, name: 'Onboard Flow Business Portfolio' },
            ...(mockFundingId ? { primary_funding_id: mockFundingId } : {}),
          }),
        } as any;
      }
      if (url.includes(`/${bizId}/extendedcredits`)) {
        return { ok: true, json: async () => ({ data: [] }) } as any;
      }
      return { ok: false, status: 404, json: async () => ({}) } as any;
    });

    const connectRes = await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${jwt}`)
      .send({
        code: `code_${suffix}`,
        wabaId,
        businessId: bizId,
        phoneNumberId: phoneId,
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(201);

    expect(connectRes.body.metaBilling.status).toBe('CONFIGURED');
    expect(connectRes.body.metaBilling.label).toBe('Configured');
    const wabaDbId = Number(connectRes.body.waba.id);

    // Step 6: Refresh Meta Billing when funding ID is missing -> honest PENDING_VERIFICATION (no fake Configured!)
    mockFundingId = undefined;
    const pendingBilling = await request(app.getHttpServer())
      .post(`/api/v1/waba/${wabaDbId}/refresh-billing-status`)
      .set('Authorization', `Bearer ${jwt}`)
      .expect(201);
    expect(pendingBilling.body.status).toBe('PENDING_VERIFICATION');
    expect(pendingBilling.body.label).toBe('Pending Verification');

    // Step 7: Refresh Meta Billing when Meta flags review rejection -> ACTION_REQUIRED
    mockReviewStatus = 'REJECTED';
    const actionBilling = await request(app.getHttpServer())
      .post(`/api/v1/waba/${wabaDbId}/refresh-billing-status`)
      .set('Authorization', `Bearer ${jwt}`)
      .expect(201);
    expect(actionBilling.body.status).toBe('ACTION_REQUIRED');

    // Reset to PENDING_VERIFICATION and verify onboarding completion is NOT blocked by billing status
    mockReviewStatus = 'APPROVED';
    await request(app.getHttpServer())
      .post(`/api/v1/waba/${wabaDbId}/refresh-billing-status`)
      .set('Authorization', `Bearer ${jwt}`)
      .expect(201);

    // Step 8: Verify configurable ₹1 Monthly Platform Plan in summary & free-trial bypass disabled
    const summaryBefore = await request(app.getHttpServer())
      .get('/api/v1/billing/summary')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(200);

    expect(Number(summaryBefore.body.platformConfig?.monthlyFeeInr)).toBeGreaterThanOrEqual(1);
    const platformPlan = summaryBefore.body.availablePlans.find(
      (p: any) => p.code === 'platform_monthly',
    );
    expect(platformPlan).toBeTruthy();

    await request(app.getHttpServer())
      .post('/api/v1/billing/trial/select')
      .set('Authorization', `Bearer ${jwt}`)
      .send({ planId: Number(platformPlan.id) })
      .expect(400);

    // Step 9: Complete onboarding -> returns Connected summary + Open Dashboard ready
    const completeRes = await request(app.getHttpServer())
      .post('/api/v1/waba/onboarding/complete')
      .set('Authorization', `Bearer ${jwt}`)
      .expect(201);

    expect(completeRes.body.organization.onboardingCompleted).toBe(true);
    expect(completeRes.body.whatsapp.connected).toBe(true);
    expect(completeRes.body.whatsapp.statusLabel).toBe('Connected');
    expect(completeRes.body.whatsapp.wabaId).toBe(wabaId);
    expect(completeRes.body.whatsapp.phoneNumberId).toBe(phoneId);
    expect(completeRes.body.whatsapp.displayPhoneNumber).toBe('+919876543210');
    expect(completeRes.body.whatsapp.connectionType).toBe('Cloud API');
    expect(completeRes.body.subscription.planCode).toBe('platform_monthly');
  });
});
