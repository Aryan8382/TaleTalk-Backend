import * as crypto from 'crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request = require('supertest');
import { AppModule } from './app.module';
import { PrismaService } from './common/prisma.service';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { MessengerService } from './messages/messenger.service';

function signMetaPayload(raw: string, appSecret: string): string {
  const digest = crypto.createHmac('sha256', appSecret).update(raw, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

describe('Multi-Tenant Proof: ABC Fashion vs XYZ Electronics (Strict Customer-Owned WABA Isolation)', () => {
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
        await prisma.metaUsageLog.deleteMany({ where: { organizationId: orgId } });
        await prisma.message.deleteMany({ where: { organizationId: orgId } });
        await prisma.conversation.deleteMany({ where: { organizationId: orgId } });
        await prisma.contact.deleteMany({ where: { organizationId: orgId } });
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

  async function onboardCustomerViaOtp(params: {
    localMobile: string;
    businessName: string;
    firstName: string;
  }) {
    const e164 = `+91${params.localMobile}`;
    testMobiles.push(e164);

    let capturedOtp = '';
    const spy = jest
      .spyOn(messenger, 'sendAuthOtpTemplate')
      .mockImplementation(async (_to, otpCode) => {
        capturedOtp = otpCode;
        return { metaMessageId: `wamid.otp.${Date.now()}`, status: 'sent' };
      });

    await request(app.getHttpServer())
      .post('/api/v1/auth/otp/send')
      .send({ countryCode: '+91', mobile: params.localMobile })
      .expect(201);

    const verifyRes = await request(app.getHttpServer())
      .post('/api/v1/auth/otp/verify')
      .send({ countryCode: '+91', mobile: params.localMobile, otp: capturedOtp })
      .expect(201);

    spy.mockRestore();

    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/otp/register')
      .send({
        registrationToken: verifyRes.body.registrationToken,
        businessName: params.businessName,
        firstName: params.firstName,
      })
      .expect(201);

    const orgId = BigInt(regRes.body.organization.id);
    createdOrgIds.push(orgId);

    // Mandatory Monthly Platform Fee enforcement: newly registered unpaid tenant is locked until paid
    expect(regRes.body.platformAccess?.allowed).toBe(false);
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
    return {
      orgId: Number(orgId),
      orgIdBigInt: orgId,
      token: regRes.body.accessToken as string,
      organizationName: regRes.body.organization.name as string,
    };
  }

  async function connectCustomerMetaAssets(params: {
    jwt: string;
    oauthCode: string;
    accessToken: string;
    businessId: string;
    portfolioName: string;
    wabaId: string;
    wabaName: string;
    phoneNumberId: string;
    displayPhoneNumber: string;
    verifiedName: string;
    fundingId: string;
  }) {
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return {
          ok: true,
          json: async () => ({ access_token: params.accessToken, expires_in: 5184000 }),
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
                { scope: 'whatsapp_business_management', target_ids: [params.wabaId] },
                { scope: 'whatsapp_business_messaging', target_ids: [params.wabaId] },
              ],
            },
          }),
        } as any;
      }
      if (url.includes(`/${params.wabaId}/phone_numbers`)) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: params.phoneNumberId,
                display_phone_number: params.displayPhoneNumber,
                verified_name: params.verifiedName,
                quality_rating: 'GREEN',
                status: 'CONNECTED',
                platform_type: 'CLOUD_API',
              },
            ],
          }),
        } as any;
      }
      if (url.includes(`/${params.wabaId}/subscribed_apps`)) {
        return { ok: true, json: async () => ({ success: true }) } as any;
      }
      if (url.includes(`/${params.wabaId}`)) {
        return {
          ok: true,
          json: async () => ({
            id: params.wabaId,
            name: params.wabaName,
            account_review_status: 'APPROVED',
            owner_business_info: { id: params.businessId, name: params.portfolioName },
            primary_funding_id: params.fundingId,
          }),
        } as any;
      }
      return { ok: false, status: 404, json: async () => ({}) } as any;
    });

    const res = await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${params.jwt}`)
      .send({
        code: params.oauthCode,
        wabaId: params.wabaId,
        businessId: params.businessId,
        phoneNumberId: params.phoneNumberId,
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(201);

    global.fetch = originalFetch;
    return res.body;
  }

  it('isolates ABC Fashion, XYZ Electronics, and Unconnected Cafe across WABA IDs, Phone IDs, encrypted tokens, outbound Graph calls, and inbound webhooks', async () => {
    const uniq = String(Date.now()).slice(-6);

    // 1. Two separate WhatsApp Wiz customer accounts + one unconnected org
    const abc = await onboardCustomerViaOtp({
      localMobile: `9611${uniq}`,
      businessName: `ABC Fashion ${uniq}`,
      firstName: 'Ananya',
    });
    const xyz = await onboardCustomerViaOtp({
      localMobile: `9622${uniq}`,
      businessName: `XYZ Electronics ${uniq}`,
      firstName: 'Vikram',
    });
    const cafe = await onboardCustomerViaOtp({
      localMobile: `9633${uniq}`,
      businessName: `No WABA Cafe ${uniq}`,
      firstName: 'Rohan',
    });

    // 2. Customer A (ABC Fashion) connects ABC's OWN Meta Business + WABA + Phone
    const abcTokenPlain = `EAAG_ABC_FASHION_${uniq}_SECRET`;
    const abcWabaId = `waba_abc_${uniq}`;
    const abcPhoneId = `pn_abc_${uniq}`;
    const abcBizId = `biz_abc_${uniq}`;

    const abcOnboard = await connectCustomerMetaAssets({
      jwt: abc.token,
      oauthCode: `code_abc_${uniq}`,
      accessToken: abcTokenPlain,
      businessId: abcBizId,
      portfolioName: 'ABC Fashion Meta Business',
      wabaId: abcWabaId,
      wabaName: 'ABC Fashion Official WABA',
      phoneNumberId: abcPhoneId,
      displayPhoneNumber: '+91 98111 00001',
      verifiedName: 'ABC Fashion',
      fundingId: `pf_abc_${uniq}`,
    });

    // 3. Customer B (XYZ Electronics) connects XYZ's OWN Meta Business + WABA + Phone
    const xyzTokenPlain = `EAAG_XYZ_ELECTRONICS_${uniq}_SECRET`;
    const xyzWabaId = `waba_xyz_${uniq}`;
    const xyzPhoneId = `pn_xyz_${uniq}`;
    const xyzBizId = `biz_xyz_${uniq}`;

    const xyzOnboard = await connectCustomerMetaAssets({
      jwt: xyz.token,
      oauthCode: `code_xyz_${uniq}`,
      accessToken: xyzTokenPlain,
      businessId: xyzBizId,
      portfolioName: 'XYZ Electronics Meta Business',
      wabaId: xyzWabaId,
      wabaName: 'XYZ Electronics Official WABA',
      phoneNumberId: xyzPhoneId,
      displayPhoneNumber: '+91 98222 00002',
      verifiedName: 'XYZ Electronics',
      fundingId: `pf_xyz_${uniq}`,
    });

    // 4. Verify encrypted per-organization DB isolation
    const [dbWabaAbc, dbWabaXyz, dbNumAbc, dbNumXyz] = await Promise.all([
      prisma.wabaAccount.findFirst({ where: { organizationId: abc.orgIdBigInt } }),
      prisma.wabaAccount.findFirst({ where: { organizationId: xyz.orgIdBigInt } }),
      prisma.whatsappNumber.findFirst({ where: { organizationId: abc.orgIdBigInt } }),
      prisma.whatsappNumber.findFirst({ where: { organizationId: xyz.orgIdBigInt } }),
    ]);

    expect(dbWabaAbc).toBeTruthy();
    expect(dbWabaXyz).toBeTruthy();
    expect(dbNumAbc).toBeTruthy();
    expect(dbNumXyz).toBeTruthy();

    expect(dbWabaAbc!.businessId).toBe(abcBizId);
    expect(dbWabaXyz!.businessId).toBe(xyzBizId);
    expect(dbWabaAbc!.wabaId).toBe(abcWabaId);
    expect(dbWabaXyz!.wabaId).toBe(xyzWabaId);
    expect(dbWabaAbc!.accessToken).not.toBe(abcTokenPlain);
    expect(dbWabaXyz!.accessToken).not.toBe(xyzTokenPlain);
    expect(dbWabaAbc!.accessToken).not.toBe(dbWabaXyz!.accessToken);

    // 5. Verify Onboarding APIs isolate each tenant's view strictly
    const abcStatus = await request(app.getHttpServer())
      .get('/api/v1/waba/onboarding/status')
      .set('Authorization', `Bearer ${abc.token}`)
      .expect(200);
    const xyzStatus = await request(app.getHttpServer())
      .get('/api/v1/waba/onboarding/status')
      .set('Authorization', `Bearer ${xyz.token}`)
      .expect(200);

    expect(abcStatus.body.whatsapp.businessId).toBe(abcBizId);
    expect(abcStatus.body.whatsapp.wabaId).toBe(abcWabaId);
    expect(abcStatus.body.whatsapp.phoneNumberId).toBe(abcPhoneId);
    expect(xyzStatus.body.whatsapp.businessId).toBe(xyzBizId);
    expect(xyzStatus.body.whatsapp.wabaId).toBe(xyzWabaId);
    expect(xyzStatus.body.whatsapp.phoneNumberId).toBe(xyzPhoneId);

    // 6. Verify Outbound Messaging uses strictly each customer's own Phone Number ID & own Access Token
    //    NEVER XYZ's token, NEVER ABC's token, and NEVER PLATFORM_OTP_WABA_ACCESS_TOKEN!
    const outboundCalls: Array<{ url: string; auth: string }> = [];
    global.fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
      outboundCalls.push({
        url,
        auth: String(init?.headers?.Authorization || init?.headers?.authorization || ''),
      });
      return {
        ok: true,
        json: async () => ({ messages: [{ id: `wamid.out.${outboundCalls.length}.${uniq}` }] }),
      } as any;
    });

    await request(app.getHttpServer())
      .post('/api/v1/messages/send')
      .set('Authorization', `Bearer ${abc.token}`)
      .send({ to: '919900011111', text: 'Hi from ABC Fashion' })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/v1/messages/send')
      .set('Authorization', `Bearer ${xyz.token}`)
      .send({ to: '919900022222', text: 'Hi from XYZ Electronics' })
      .expect(201);

    expect(outboundCalls).toHaveLength(2);
    expect(outboundCalls[0].url).toContain(`/${abcPhoneId}/messages`);
    expect(outboundCalls[0].auth).toBe(`Bearer ${abcTokenPlain}`);
    expect(outboundCalls[0].auth).not.toContain(
      process.env.PLATFORM_OTP_WABA_ACCESS_TOKEN || 'PLATFORM_OTP',
    );
    expect(outboundCalls[1].url).toContain(`/${xyzPhoneId}/messages`);
    expect(outboundCalls[1].auth).toBe(`Bearer ${xyzTokenPlain}`);
    expect(outboundCalls[1].auth).not.toContain(
      process.env.PLATFORM_OTP_WABA_ACCESS_TOKEN || 'PLATFORM_OTP',
    );

    // 7. Unconnected Org C CANNOT send via shared/platform WABA
    await request(app.getHttpServer())
      .post('/api/v1/messages/send')
      .set('Authorization', `Bearer ${cafe.token}`)
      .send({ to: '919900033333', text: 'Should be blocked' })
      .expect(404);

    // 8. Inbound Meta Webhook routes strictly by WABA ID / Phone Number ID into owning organization
    const appSecret = process.env.META_APP_SECRET!;
    const webhookAbcPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: abcWabaId,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '919811100001', phone_number_id: abcPhoneId },
                contacts: [{ profile: { name: 'Riya Shopper' }, wa_id: '919700011111' }],
                messages: [
                  {
                    from: '919700011111',
                    id: `wamid.in.abc.${uniq}`,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    text: { body: 'ABC Fashion red kurta size M?' },
                    type: 'text',
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    await request(app.getHttpServer())
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('x-hub-signature-256', signMetaPayload(webhookAbcPayload, appSecret))
      .send(webhookAbcPayload)
      .expect(201);

    const webhookXyzPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: xyzWabaId,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '919822200002', phone_number_id: xyzPhoneId },
                contacts: [{ profile: { name: 'Karan Buyer' }, wa_id: '919700022222' }],
                messages: [
                  {
                    from: '919700022222',
                    id: `wamid.in.xyz.${uniq}`,
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    text: { body: 'XYZ Electronics TV warranty?' },
                    type: 'text',
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    await request(app.getHttpServer())
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('x-hub-signature-256', signMetaPayload(webhookXyzPayload, appSecret))
      .send(webhookXyzPayload)
      .expect(201);

    const abcMsgs = await prisma.message.findMany({
      where: { organizationId: abc.orgIdBigInt },
    });
    const xyzMsgs = await prisma.message.findMany({
      where: { organizationId: xyz.orgIdBigInt },
    });

    expect(abcMsgs.some((m) => m.messageText === 'ABC Fashion red kurta size M?')).toBe(true);
    expect(abcMsgs.some((m) => m.messageText === 'XYZ Electronics TV warranty?')).toBe(false);
    expect(xyzMsgs.some((m) => m.messageText === 'XYZ Electronics TV warranty?')).toBe(true);
    expect(xyzMsgs.some((m) => m.messageText === 'ABC Fashion red kurta size M?')).toBe(false);

    // 9. Cross-tenant access & hijack prevention
    await request(app.getHttpServer())
      .post('/api/v1/messages/send')
      .set('Authorization', `Bearer ${xyz.token}`)
      .send({ whatsappNumberId: Number(dbNumAbc!.id), to: '919900099999', text: 'Leak' })
      .expect(404);

    const xyzConv = await prisma.conversation.findFirst({
      where: { organizationId: xyz.orgIdBigInt },
    });
    await request(app.getHttpServer())
      .get(`/api/v1/messages/conversation/${xyzConv!.id}`)
      .set('Authorization', `Bearer ${abc.token}`)
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/v1/waba/${abcOnboard.waba.id}/refresh-billing-status`)
      .set('Authorization', `Bearer ${xyz.token}`)
      .expect(404);

    await request(app.getHttpServer())
      .delete(`/api/v1/waba/${abcOnboard.waba.id}`)
      .set('Authorization', `Bearer ${xyz.token}`)
      .expect(404);

    await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${xyz.token}`)
      .send({
        code: `hijack_${uniq}`,
        wabaId: abcWabaId,
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(400);
  }, 45000);
});
