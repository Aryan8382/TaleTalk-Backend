import * as crypto from 'crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WabaService } from './waba/waba.service';
import { CryptoService } from './common/crypto.service';
import { MessengerService } from './messages/messenger.service';
import { WebhookReceiverService } from './messages/webhook-receiver.service';

function makeConfig(overrides: Record<string, string> = {}): ConfigService {
  return {
    get: <T = string>(key: string, defaultVal?: T): T =>
      (key in overrides ? overrides[key] : defaultVal) as T,
  } as unknown as ConfigService;
}

describe('Multi-Tenant WABA, Embedded Signup v4 & Coexistence', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('requires explicit per-tenant MetaCredentials with zero .env fallback', async () => {
    const messenger = new MessengerService(makeConfig({}));
    await expect(
      messenger.sendText('919876543210', 'Hi', {
        accessToken: '',
        phoneNumberId: '123',
        wabaId: '456',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('reports missing Meta Tech Provider credentials honestly without fake onboarding', async () => {
    const keyHex = crypto.randomBytes(32).toString('hex');
    const cryptoSvc = new CryptoService(makeConfig({ META_TOKEN_ENCRYPTION_KEY: keyHex }));
    const wabaSvc = new WabaService({} as any, makeConfig({}), cryptoSvc);

    const cfg = wabaSvc.getEmbeddedSignupConfig();
    expect(cfg.isConfigured).toBe(false);
    expect(cfg.missingConfig).toEqual(
      expect.arrayContaining(['META_APP_ID', 'META_APP_SECRET', 'META_EMBEDDED_SIGNUP_CONFIG_ID']),
    );

    await expect(
      wabaSvc.completeEmbeddedSignup(10, 1, {
        code: 'oauth_code',
        wabaId: 'waba_1',
        onboardingMode: 'CLOUD_API',
        consentAccepted: false,
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      wabaSvc.completeEmbeddedSignup(10, 1, {
        code: 'oauth_code',
        wabaId: 'waba_1',
        onboardingMode: 'CLOUD_API',
        consentAccepted: true,
      }),
    ).rejects.toThrow(/Meta Tech Provider credentials are incomplete/);
  });

  it('encrypts Meta tokens at rest, enforces Coexistence eligibility & masks tokens in API output', async () => {
    const keyHex = crypto.randomBytes(32).toString('hex');
    const cryptoSvc = new CryptoService(makeConfig({ META_TOKEN_ENCRYPTION_KEY: keyHex }));
    const configSvc = makeConfig({
      META_APP_ID: '1234567890',
      META_APP_SECRET: 'meta_secret_real',
      META_EMBEDDED_SIGNUP_CONFIG_ID: 'cfg_987654',
      META_TOKEN_ENCRYPTION_KEY: keyHex,
    });

    const createdWabaRecords: any[] = [];
    const createdNumberRecords: any[] = [];
    const mockTx = {
      wabaAccount: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }: any) => {
          const rec = { id: BigInt(101), ...data };
          createdWabaRecords.push(rec);
          return Promise.resolve(rec);
        }),
      },
      whatsappNumber: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }: any) => {
          const rec = { id: BigInt(201), ...data };
          createdNumberRecords.push(rec);
          return Promise.resolve(rec);
        }),
      },
    };
    const mockPrisma = {
      wabaAccount: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockImplementation(() => Promise.resolve(createdWabaRecords)),
      },
      whatsappNumber: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      $transaction: jest.fn((cb: any) => cb(mockTx)),
    } as any;

    // Mock Graph API responses for non-coexistence failure first
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return { ok: true, json: async () => ({ access_token: 'EAAG_SECRET_TOKEN_123' }) } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: '1234567890',
              is_valid: true,
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: ['waba_alpha', 'waba_coex'] },
              ],
            },
          }),
        } as any;
      }
      if (url.includes('/phone_numbers')) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: 'pn_999',
                display_phone_number: '+91 98765 00001',
                verified_name: 'Shop Alpha',
                quality_rating: 'GREEN',
                platform_type: 'CLOUD_API',
              },
            ],
          }),
        } as any;
      }
      return {
        ok: true,
        json: async () => ({ id: 'waba_alpha', name: 'Shop Alpha', account_review_status: 'APPROVED' }),
      } as any;
    });

    const wabaSvc = new WabaService(mockPrisma, configSvc, cryptoSvc);

    // Non-coexistence number must NOT be forced into Coexistence
    await expect(
      wabaSvc.completeEmbeddedSignup(5, 11, {
        code: 'code_1',
        wabaId: 'waba_alpha',
        businessId: 'biz_alpha',
        phoneNumberId: 'pn_999',
        onboardingMode: 'COEXISTENCE',
        consentAccepted: true,
      }),
    ).rejects.toThrow(BadRequestException);

    // Now simulate Meta confirming Business App Coexistence
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        return { ok: true, json: async () => ({ access_token: 'EAAG_COEX_LIVE_TOKEN' }) } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: '1234567890',
              is_valid: true,
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: ['waba_coex'] },
              ],
            },
          }),
        } as any;
      }
      if (url.includes('/phone_numbers')) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: 'pn_coex_1',
                display_phone_number: '+91 98765 43210',
                verified_name: 'Sharma Kirana Store',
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
        json: async () => ({ id: 'waba_coex', name: 'Sharma Kirana', account_review_status: 'APPROVED' }),
      } as any;
    });

    const completed = await wabaSvc.completeEmbeddedSignup(5, 11, {
      code: 'code_coex',
      wabaId: 'waba_coex',
      businessId: 'biz_sharma',
      phoneNumberId: 'pn_coex_1',
      onboardingMode: 'COEXISTENCE',
      finishEvent: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      consentAccepted: true,
      syncHistory: true,
    });

    // Sanitized output must NEVER contain plaintext token or iv/tag
    expect(completed.waba.hasEncryptedToken).toBe(true);
    expect((completed.waba as any).accessToken).toBeUndefined();
    expect(completed.numbers[0].coexistenceActive).toBe(true);
    expect(completed.numbers[0].throughputCapMps).toBe(20);

    // Stored ciphertext in DB must NOT equal plaintext
    expect(createdWabaRecords[0].accessToken).not.toContain('EAAG_COEX_LIVE_TOKEN');
    expect(createdWabaRecords[0].tokenKeyVersion).toBe(1);

    // Super Admin / customer status() must mask tokens too
    const listed = await wabaSvc.status(5);
    expect((listed[0] as any).accessToken).toBeUndefined();
    expect(listed[0].hasEncryptedToken).toBe(true);

    // Coexistence number must block Cloud API /register takeover
    mockPrisma.whatsappNumber.findFirst.mockResolvedValueOnce({
      ...createdNumberRecords[0],
      wabaAccount: createdWabaRecords[0],
    });
    await expect(wabaSvc.registerCloudApiPhone(5, 201, '123456')).rejects.toThrow(
      /Coexistence Business App/,
    );

    // Cross-tenant isolation: Org 99 requesting Org 5's number must fail
    mockPrisma.whatsappNumber.findFirst.mockResolvedValueOnce(null);
    await expect(wabaSvc.getDecryptedCredentials(99, 201)).rejects.toThrow(NotFoundException);
  });

  it('processes Coexistence smb_message_echoes without triggering chatbot & offboards disconnected accounts', async () => {
    const botEngine = { handleIncoming: jest.fn().mockResolvedValue([]) };
    const realtime = { emitToOrg: jest.fn() };
    const webhooks = { dispatch: jest.fn() };
    const metaUsage = {
      recordWebhookStatusUsage: jest.fn().mockResolvedValue(null),
      recordInboundUsage: jest.fn().mockResolvedValue(null),
    };
    const contactUpdateMock = jest.fn();
    const prisma = {
      whatsappNumber: {
        findFirst: jest.fn().mockResolvedValue({
          id: BigInt(10),
          organizationId: BigInt(7),
          wabaAccountId: BigInt(3),
          phoneNumberId: 'pn_echo',
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      wabaAccount: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      contact: {
        findFirst: jest.fn().mockResolvedValue({ id: BigInt(44), firstName: 'Ramesh', mobile: '919876543210' }),
        create: jest.fn(),
        update: contactUpdateMock,
      },
      conversation: {
        findFirst: jest.fn().mockResolvedValue({ id: BigInt(88), status: 'open' }),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
      message: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: BigInt(501), ...data })),
      },
    } as any;

    const receiver = new WebhookReceiverService(
      prisma,
      realtime as any,
      webhooks as any,
      botEngine as any,
      metaUsage as any,
    );

    const ctx = await receiver.resolveTenantContext('pn_echo', 'waba_7');
    expect(ctx.organizationId).toBe(7);

    const echoMsg = await receiver.processBusinessAppEcho({
      organizationId: 7,
      whatsappNumberId: 'pn_echo',
      to: '+91 9876543210',
      messageType: 'text',
      text: 'Sent from mobile business app',
      metaMessageId: 'wamid.echo.1',
    });

    expect(echoMsg?.senderType).toBe('business_app');
    expect(echoMsg?.senderOrigin).toBe('whatsapp_business_app');
    expect(botEngine.handleIncoming).not.toHaveBeenCalled();

    await receiver.processAccountUpdate({
      organizationId: 7,
      wabaAccountId: 3,
      whatsappNumberId: 10,
      value: { event: 'PARTNER_REMOVED' },
    });

    expect(prisma.wabaAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: BigInt(3) },
        data: expect.objectContaining({ status: 'disconnected' }),
      }),
    );
    expect(prisma.whatsappNumber.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: BigInt(10) },
        data: expect.objectContaining({ coexistenceActive: false }),
      }),
    );
  });
});
