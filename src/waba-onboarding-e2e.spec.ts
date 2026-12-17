import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import request = require('supertest');
import { AppModule } from './app.module';
import { PrismaService } from './common/prisma.service';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { WabaService } from './waba/waba.service';

describe('WhatsApp Embedded Signup v5 & Multi-Tenant Customer Onboarding (E2E)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let wabaService: WabaService;
  const originalFetch = global.fetch;

  const createdOrgIds: bigint[] = [];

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
    wabaService = app.get(WabaService);
  }, 30000);

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    global.fetch = originalFetch;
    if (prisma) {
      for (const orgId of createdOrgIds) {
        await prisma.whatsappNumber.deleteMany({ where: { organizationId: orgId } });
        await prisma.wabaAccount.deleteMany({ where: { organizationId: orgId } });
        await prisma.subscription.deleteMany({ where: { organizationId: orgId } });
        await prisma.user.deleteMany({ where: { organizationId: orgId } });
        await prisma.role.deleteMany({ where: { organizationId: orgId } });
        await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
      }
    }
    if (app) {
      await app.close();
    }
  }, 30000);

  it('verifies configured Meta App credentials on live Graph API and keeps META_APP_SECRET strictly hidden from API responses', async () => {
    const unique = Date.now();
    const regRes = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'LiveCheck',
        lastName: 'User',
        organizationName: `Meta Check Org ${unique}`,
        email: `metacheck.${unique}@example.com`,
        password: 'Password@1234',
      })
      .expect(201);

    const token = regRes.body.accessToken;
    const checkOrgId = BigInt(regRes.body.organization.id);
    createdOrgIds.push(checkOrgId);
    await prisma.subscription.updateMany({
      where: { organizationId: checkOrgId },
      data: {
        status: 'active',
        paymentStatus: 'PAID',
        accessStatus: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86400 * 1000),
        paidThroughAt: new Date(Date.now() + 30 * 86400 * 1000),
      },
    });

    // 1. Embedded Signup v5 config must expose ONLY public App ID & Config ID, NEVER secrets
    const cfgRes = await request(app.getHttpServer())
      .get('/api/v1/waba/embedded-signup/config')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(cfgRes.body.isConfigured).toBe(true);
    expect(cfgRes.body.missingConfig).toEqual([]);
    expect(cfgRes.body.appId).toBe('2174951269777696');
    expect(cfgRes.body.configId).toBe('2072284780121321');
    expect(cfgRes.body.embeddedSignupVersion).toBe('v5');
    expect(cfgRes.body.graphVersion).toBe('v27.0');
    expect(cfgRes.body.extras?.standard?.version).toBe('v5');
    expect(cfgRes.body.extras?.cloudApiOnly?.features?.[0]).toEqual({
      name: 'whatsapp_business_app_onboarding',
      enabled: false,
    });

    const serializedCfg = JSON.stringify(cfgRes.body);
    expect(serializedCfg).not.toContain(process.env.META_APP_SECRET || '');
    expect(serializedCfg).not.toContain(process.env.META_TOKEN_ENCRYPTION_KEY || '');

    // 2. Live Meta Graph API call verifying configured App ID & Secret pair
    const appId = process.env.META_APP_ID!;
    const appSecret = process.env.META_APP_SECRET!;
    const graphBase = (process.env.MESSENGER_API_BASE_URL || 'https://graph.facebook.com/v27.0').replace(/\/+$/, '');
    const appCheckRes = await originalFetch(
      `${graphBase}/${appId}?fields=id,name&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`,
    );
    const appCheckJson: any = await appCheckRes.json();
    expect(appCheckRes.ok).toBe(true);
    expect(appCheckJson.id).toBe('2174951269777696');

    // 3. Real backend completeEmbeddedSignup calling live Meta /oauth/access_token endpoint
    const liveOAuthProbe = await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: 'INVALID_PROBE_CODE_FOR_LIVE_VERIFY',
        wabaId: '1445846914096632',
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(400);

    expect(String(liveOAuthProbe.body.message)).toContain('Meta OAuth Token Exchange Failed');
  }, 30000);

  it('completes multi-tenant OAuth code exchange, /debug_token WABA discovery, encrypted storage & strict cross-tenant isolation', async () => {
    const unique = Date.now() + 1;

    const regA = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'Tenant',
        lastName: 'Alpha',
        organizationName: `Alpha Retail ${unique}`,
        email: `alpha.${unique}@example.com`,
        password: 'Password@1234',
      })
      .expect(201);

    const regB = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'Tenant',
        lastName: 'Beta',
        organizationName: `Beta Retail ${unique}`,
        email: `beta.${unique}@example.com`,
        password: 'Password@1234',
      })
      .expect(201);

    const orgAId = BigInt(regA.body.organization.id);
    const orgBId = BigInt(regB.body.organization.id);
    createdOrgIds.push(orgAId, orgBId);

    await prisma.subscription.updateMany({
      where: { organizationId: { in: [orgAId, orgBId] } },
      data: {
        status: 'active',
        paymentStatus: 'PAID',
        accessStatus: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86400 * 1000),
        paidThroughAt: new Date(Date.now() + 30 * 86400 * 1000),
      },
    });

    const tokenA = regA.body.accessToken;
    const tokenB = regB.body.accessToken;

    // Also create a regular 'agent' user under Org A to verify role enforcement
    const agentRoleA = await prisma.role.findFirst({
      where: { organizationId: orgAId, name: 'agent' },
    });
    const agentEmail = `agent.a.${unique}@example.com`;
    await prisma.user.create({
      data: {
        organizationId: orgAId,
        roleId: agentRoleA!.id,
        firstName: 'Agent',
        lastName: 'A',
        email: agentEmail,
        passwordHash: await bcrypt.hash('Password@1234', 10),
        status: 'active',
      },
    });
    const agentLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: agentEmail, password: 'Password@1234' })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${agentLogin.body.accessToken}`)
      .send({
        code: 'code_agent_forbidden',
        wabaId: 'waba_any',
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(403);

    const secretTokenA = `EAAG_TENANT_A_PLAIN_SECRET_${unique}`;
    const secretTokenB = `EAAG_TENANT_B_PLAIN_SECRET_${unique}`;
    const wabaIdA = `waba_a_${unique}`;
    const wabaIdB = `waba_b_${unique}`;
    const phoneIdA = `pn_a_${unique}`;
    const phoneIdB = `pn_b_${unique}`;

    // Mock Meta Graph API responses for Tenant A (omitting wabaId on purpose to test /debug_token discovery!)
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        expect(url).toContain('client_id=2174951269777696');
        expect(url).toContain(`client_secret=${process.env.META_APP_SECRET}`);
        expect(url).toContain('code=oauth_code_alpha');
        return { ok: true, json: async () => ({ access_token: secretTokenA, expires_in: 5184000 }) } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: '2174951269777696',
              is_valid: true,
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: [wabaIdA] },
                { scope: 'whatsapp_business_messaging', target_ids: [wabaIdA] },
              ],
            },
          }),
        } as any;
      }
      if (url.includes(`/${wabaIdA}/phone_numbers`)) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: phoneIdA,
                display_phone_number: '+91 98000 11111',
                verified_name: 'Alpha Official WA',
                quality_rating: 'GREEN',
                status: 'CONNECTED',
                platform_type: 'CLOUD_API',
              },
            ],
          }),
        } as any;
      }
      if (url.includes(`/${wabaIdA}/subscribed_apps`)) {
        return { ok: true, json: async () => ({ success: true }) } as any;
      }
      if (url.includes(`/${wabaIdA}`)) {
        return {
          ok: true,
          json: async () => ({
            id: wabaIdA,
            name: 'Alpha Business WABA',
            account_review_status: 'APPROVED',
            owner_business_info: { id: 'biz_alpha_123' },
          }),
        } as any;
      }
      return { ok: false, status: 404, json: async () => ({ error: { message: 'Unexpected URL' } }) } as any;
    });

    const onboardARes = await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        code: 'oauth_code_alpha',
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(201);

    expect(onboardARes.body.waba.wabaId).toBe(wabaIdA);
    expect(onboardARes.body.waba.hasEncryptedToken).toBe(true);
    expect(onboardARes.body.numbers[0].phoneNumberId).toBe(phoneIdA);
    expect(onboardARes.body.numbers[0].throughputCapMps).toBe(80);
    expect(JSON.stringify(onboardARes.body)).not.toContain(secretTokenA);
    expect(JSON.stringify(onboardARes.body)).not.toContain(process.env.META_APP_SECRET!);

    // Verify encrypted DB storage & WabaService decryption
    const dbWabaA = await prisma.wabaAccount.findFirst({ where: { organizationId: orgAId } });
    const dbNumA = await prisma.whatsappNumber.findFirst({ where: { organizationId: orgAId } });
    expect(dbWabaA).toBeTruthy();
    expect(dbNumA).toBeTruthy();
    expect(dbWabaA!.accessToken).not.toBe(secretTokenA);
    expect(dbWabaA!.accessToken).not.toContain('EAAG_TENANT_A');
    expect(dbWabaA!.tokenIv).toBeTruthy();
    expect(dbWabaA!.tokenTag).toBeTruthy();
    expect(dbWabaA!.tokenKeyVersion).toBe(1);

    const credsA = await wabaService.getDecryptedCredentials(Number(orgAId));
    expect(credsA.accessToken).toBe(secretTokenA);
    expect(credsA.phoneNumberId).toBe(phoneIdA);
    expect(credsA.wabaId).toBe(wabaIdA);

    // Tenant B onboarding via Option A Coexistence
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return { ok: true, json: async () => ({ access_token: secretTokenB }) } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: '2174951269777696',
              is_valid: true,
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: [wabaIdB] },
              ],
            },
          }),
        } as any;
      }
      if (url.includes(`/${wabaIdB}/phone_numbers`)) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: phoneIdB,
                display_phone_number: '+91 98000 22222',
                verified_name: 'Beta Kirana App',
                quality_rating: 'GREEN',
                platform_type: 'SMB',
              },
            ],
          }),
        } as any;
      }
      if (url.includes('/subscribed_apps') || url.includes('/smb_app_data')) {
        return { ok: true, json: async () => ({ success: true }) } as any;
      }
      return {
        ok: true,
        json: async () => ({
          id: wabaIdB,
          name: 'Beta Kirana WABA',
          account_review_status: 'APPROVED',
          owner_business_info: { id: 'biz_beta_456' },
        }),
      } as any;
    });

    const onboardBRes = await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        code: 'oauth_code_beta',
        wabaId: wabaIdB,
        businessId: 'biz_beta_456',
        phoneNumberId: phoneIdB,
        onboardingMode: 'COEXISTENCE',
        finishEvent: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        consentAccepted: true,
        syncHistory: true,
      })
      .expect(201);

    expect(onboardBRes.body.waba.isCoexistence).toBe(true);
    expect(onboardBRes.body.numbers[0].coexistenceActive).toBe(true);
    expect(onboardBRes.body.numbers[0].throughputCapMps).toBe(20);
    expect(JSON.stringify(onboardBRes.body)).not.toContain(secretTokenB);

    // Tenant B must NEVER hijack Tenant A's WABA even with valid OAuth token mock
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return { ok: true, json: async () => ({ access_token: 'EAAG_HIJACK_ATTEMPT' }) } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: '2174951269777696',
              is_valid: true,
              granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: [wabaIdA] }],
            },
          }),
        } as any;
      }
      if (url.includes(`/${wabaIdA}/phone_numbers`)) {
        return {
          ok: true,
          json: async () => ({ data: [{ id: phoneIdA, display_phone_number: '+91 98000 11111' }] }),
        } as any;
      }
      return { ok: true, json: async () => ({ id: wabaIdA }) } as any;
    });

    await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({
        code: 'oauth_hijack',
        wabaId: wabaIdA,
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(400);

    // Tenant isolation on status, numbers, sync, register, disconnect & messaging
    const statusARes = await request(app.getHttpServer())
      .get('/api/v1/waba/status')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(statusARes.body).toHaveLength(1);
    expect(statusARes.body[0].wabaId).toBe(wabaIdA);
    expect(statusARes.body[0].accessToken).toBeUndefined();

    const statusBRes = await request(app.getHttpServer())
      .get('/api/v1/waba/status')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(statusBRes.body).toHaveLength(1);
    expect(statusBRes.body[0].wabaId).toBe(wabaIdB);

    await request(app.getHttpServer())
      .post(`/api/v1/waba/${dbWabaA!.id}/coexistence/sync`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ syncType: 'both' })
      .expect(404);

    await request(app.getHttpServer())
      .post(`/api/v1/waba/numbers/${dbNumA!.id}/register`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ pin: '123456' })
      .expect(404);

    await request(app.getHttpServer())
      .delete(`/api/v1/waba/${dbWabaA!.id}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);

    await request(app.getHttpServer())
      .post('/api/v1/messages/send')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ whatsappNumberId: Number(dbNumA!.id), to: '919876543210', text: 'Cross tenant leak' })
      .expect(404);
  }, 40000);

  it('supports Embedded Signup v5 arrays, GET /subscribed_apps check, verify & display-name webhooks, and code dedup', async () => {
    const unique = Date.now() + 2;
    const reg = await request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({
        firstName: 'V5',
        lastName: 'Tenant',
        organizationName: `V5 Org ${unique}`,
        email: `v5tenant.${unique}@example.com`,
        password: 'Password@1234',
      })
      .expect(201);

    const orgId = BigInt(reg.body.organization.id);
    createdOrgIds.push(orgId);
    await prisma.subscription.updateMany({
      where: { organizationId: orgId },
      data: {
        status: 'active',
        paymentStatus: 'PAID',
        accessStatus: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86400 * 1000),
        paidThroughAt: new Date(Date.now() + 30 * 86400 * 1000),
      },
    });

    const token = reg.body.accessToken;
    const msgAcctId = `msg_v5_${unique}`;
    const waacId = `waac_v5_${unique}`;
    const phoneId = `pn_v5_${unique}`;
    let failGetSubOnce = true;

    global.fetch = jest.fn().mockImplementation(async (url: string, init?: any) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/oauth/access_token')) {
        return { ok: true, json: async () => ({ access_token: `EAAG_V5_TOKEN_${unique}` }) } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: '2174951269777696',
              is_valid: true,
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: [msgAcctId] },
              ],
            },
          }),
        } as any;
      }
      if (url.includes(`/${msgAcctId}/phone_numbers`)) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: phoneId,
                display_phone_number: '+91 98111 22222',
                verified_name: 'V5 Pending Brand',
                name_status: 'PENDING_REVIEW',
                quality_rating: 'GREEN',
                status: 'CONNECTED',
                platform_type: 'CLOUD_API',
              },
            ],
          }),
        } as any;
      }
      if (url.includes(`/${msgAcctId}/subscribed_apps`)) {
        if (method === 'GET' && failGetSubOnce) {
          failGetSubOnce = false;
          return { ok: true, json: async () => ({ data: [] }) } as any;
        }
        return { ok: true, json: async () => ({ data: [{ whatsapp_business_api_data: { id: '2174951269777696' } }] }) } as any;
      }
      if (url.includes(`/${phoneId}?fields=`)) {
        return {
          ok: true,
          json: async () => ({
            id: phoneId,
            display_phone_number: '+91 98111 22222',
            verified_name: 'V5 Approved Brand',
            name_status: 'APPROVED',
            quality_rating: 'GREEN',
            status: 'CONNECTED',
          }),
        } as any;
      }
      return {
        ok: true,
        json: async () => ({ id: msgAcctId, name: 'V5 Corp', account_review_status: 'APPROVED', owner_business_info: { id: 'biz_v5_1' } }),
      } as any;
    });

    // Simulate GET /subscribed_apps returning empty on initial exchange -> must stay WEBHOOK_PENDING honestly!
    const code = `oauth_v5_code_${unique}`;
    const res1 = await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code,
        onboardingAttemptId: `att_v5_${unique}`,
        messagingAccountIds: [msgAcctId],
        primaryWaacIds: [waacId],
        phoneNumberId: phoneId,
        businessId: 'biz_v5_1',
        isOnBizApp: false,
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(201);

    expect(res1.body.onboardingStatus).toBe('WEBHOOK_PENDING');
    expect(res1.body.appWebhookSubscribed).toBe(false);
    expect(res1.body.waba.messagingAccountId).toBe(msgAcctId);
    expect(res1.body.waba.waacId).toBe(waacId);

    // Duplicate retry with same attemptId & code must return idempotent response cleanly without double exchange
    const dupRes = await request(app.getHttpServer())
      .post('/api/v1/waba/embedded-signup/complete')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code,
        onboardingAttemptId: `att_v5_${unique}`,
        messagingAccountIds: [msgAcctId],
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      })
      .expect(201);
    expect(dupRes.body.duplicateHandled).toBe(true);

    // POST /waba/:id/verify re-checks subscribed_apps -> now passes and transitions to CONNECTED
    const wabaDbId = Number(res1.body.waba.id);
    const numDbId = Number(res1.body.numbers[0].id);
    const verifyRes = await request(app.getHttpServer())
      .post(`/api/v1/waba/${wabaDbId}/verify`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);

    expect(verifyRes.body.verified).toBe(true);
    expect(verifyRes.body.appWebhookSubscribed).toBe(true);
    expect(verifyRes.body.onboardingStatus).toBe('CONNECTED');

    // Display name refresh endpoint
    const nameRes = await request(app.getHttpServer())
      .post(`/api/v1/waba/numbers/${numDbId}/display-name/refresh`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);
    expect(nameRes.body.displayNameStatus).toBe('APPROVED');
    expect(nameRes.body.number.displayName).toBe('V5 Approved Brand');
  }, 40000);
});
