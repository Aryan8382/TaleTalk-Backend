import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { CryptoService } from './common/crypto.service';
import { MessengerService } from './messages/messenger.service';
import { WebhookReceiverService } from './messages/webhook-receiver.service';
import { WabaService } from './waba/waba.service';
import {
  isMetaTokenExpiredOrInvalid,
  META_DEFAULT_GRAPH_VERSION,
  parseEmbeddedSignupSession,
  sanitizeGraphApiErrorForClient,
  sanitizeSecretLogs,
} from './waba/embedded-signup-v5.helper';

function makeConfig(overrides: Record<string, string> = {}): ConfigService {
  return {
    get: <T = string>(key: string, defaultVal?: T): T =>
      (key in overrides ? overrides[key] : defaultVal) as T,
  } as unknown as ConfigService;
}

describe('Embedded Signup v5, Graph API v27.0 & Security Hardening', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('parses Meta Embedded Signup v5 arrays and legacy v3/v4 fallback payloads cleanly', () => {
    const v5 = parseEmbeddedSignupSession({
      messagingAccountIds: ['msg_100', 'msg_101'],
      primaryWaacIds: ['waac_200'],
      phoneNumberId: 'pn_300',
      businessId: 'biz_400',
      isOnBizApp: true,
      onboardingMode: 'COEXISTENCE',
    });
    expect(v5.messagingAccountId).toBe('msg_100');
    expect(v5.wabaId).toBe('msg_100');
    expect(v5.waacId).toBe('waac_200');
    expect(v5.isOnBizApp).toBe(true);
    expect(v5.finishEvent).toBe('FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING');

    // v5 transition when primary_waac_ids is empty
    const emptyWaac = parseEmbeddedSignupSession({
      sessionInfo: {
        messaging_account_ids: ['msg_only'],
        primary_waac_ids: [],
        phone_number_id: 'pn_9',
        is_on_biz_app: false,
      },
      onboardingMode: 'CLOUD_API',
    });
    expect(emptyWaac.messagingAccountId).toBe('msg_only');
    expect(emptyWaac.waacId).toBeUndefined();
    expect(emptyWaac.isOnBizApp).toBe(false);

    // Legacy v3/v4 scalar compatibility
    const legacy = parseEmbeddedSignupSession({
      wabaId: 'waba_legacy_1',
      phoneNumberId: 'pn_legacy_1',
      onboardingMode: 'CLOUD_API',
    });
    expect(legacy.wabaId).toBe('waba_legacy_1');
    expect(legacy.messagingAccountId).toBe('waba_legacy_1');
  });

  it('redacts sensitive OAuth tokens, secrets, codes and PINs from error & log strings', () => {
    const dirty =
      'Request failed for Authorization: Bearer EAAZA6ABCDEF1234567890 with client_secret=my_sec_val&code=oauth_1234&pin=654321';
    const clean = sanitizeSecretLogs(dirty);
    expect(clean).not.toContain('EAAZA6ABCDEF1234567890');
    expect(clean).not.toContain('my_sec_val');
    expect(clean).not.toContain('oauth_1234');
    expect(clean).not.toContain('654321');
    expect(sanitizeGraphApiErrorForClient({ error: { message: dirty } })).not.toContain('my_sec_val');
  });

  it('defaults MessengerService to Graph API v27.0 and detects OAuth code 190 reauthorization requirement', async () => {
    const messenger = new MessengerService(makeConfig({}));
    expect((messenger as any).baseUrl).toBe(`https://graph.facebook.com/${META_DEFAULT_GRAPH_VERSION}`);

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({
        error: {
          message: 'Error validating access token: Session has expired',
          type: 'OAuthException',
          code: 190,
          error_subcode: 463,
        },
      }),
    } as any);

    const status = await messenger.getStatus({
      accessToken: 'expired_tok',
      phoneNumberId: 'pn_1',
      wabaId: 'waba_1',
      messagingAccountId: 'msg_1',
    });
    expect(status.tokenValid).toBe(false);
    expect(status.reauthorizationRequired).toBe(true);
    expect(isMetaTokenExpiredOrInvalid(401, { error: { code: 190 } })).toBe(true);

    const sendRes = await messenger.sendText('919999999999', 'Hi', {
      accessToken: 'expired_tok',
      phoneNumberId: 'pn_1',
      messagingAccountId: 'msg_1',
    });
    expect(sendRes.status).toBe('failed');
    expect(sendRes.reauthorizationRequired).toBe(true);
  });

  it('resolves webhook context via waacId/messagingAccountId and handles phone_number_name_update without re-registering', async () => {
    const realtime = { emitToOrg: jest.fn() };
    const webhooks = { dispatch: jest.fn() };
    const botEngine = { handleIncoming: jest.fn() };
    const metaUsage = {
      recordWebhookStatusUsage: jest.fn().mockResolvedValue(null),
      recordInboundUsage: jest.fn().mockResolvedValue(null),
    };
    const prisma = {
      whatsappNumber: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      wabaAccount: {
        findFirst: jest.fn().mockResolvedValue({
          id: BigInt(12),
          organizationId: BigInt(42),
          numbers: [{ id: BigInt(77), phoneNumberId: 'pn_waac_77' }],
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    } as any;

    const receiver = new WebhookReceiverService(
      prisma,
      realtime as any,
      webhooks as any,
      botEngine as any,
      metaUsage as any,
    );

    const ctx = await receiver.resolveTenantContext(undefined, 'waac_asset_99');
    expect(ctx.organizationId).toBe(42);
    expect(ctx.wabaAccountId).toBe(12);
    expect(ctx.whatsappNumberId).toBe(77);
    expect(prisma.wabaAccount.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([{ waacId: 'waac_asset_99' }]),
        }),
      }),
    );

    await receiver.processAccountUpdate({
      organizationId: 42,
      wabaAccountId: 12,
      whatsappNumberId: 77,
      field: 'phone_number_name_update',
      value: {
        decision: 'APPROVED',
        requested_verified_name: 'Talelight Official',
      },
    });

    expect(prisma.whatsappNumber.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: BigInt(77) },
        data: expect.objectContaining({
          displayNameStatus: 'APPROVED',
          displayName: 'Talelight Official',
        }),
      }),
    );
  });

  it('uses Whatup App ID 1823181942368261 + Config 29970250299299673 in staging and enforces 60-day expiry lifecycle', async () => {
    const keyHex = crypto.randomBytes(32).toString('hex');
    const cryptoSvc = new CryptoService(makeConfig({ META_TOKEN_ENCRYPTION_KEY: keyHex }));
    const stagingConfig = makeConfig({
      META_APP_ID: '1823181942368261',
      META_APP_SECRET: 'staging_whatup_secret_only',
      META_EMBEDDED_SIGNUP_CONFIG_ID: '29970250299299673',
      META_EMBEDDED_SIGNUP_VERSION: 'v5',
      MESSENGER_API_BASE_URL: 'https://graph.facebook.com/v27.0',
      META_TOKEN_ENCRYPTION_KEY: keyHex,
    });

    let storedWaba: any = null;
    const mockTx = {
      wabaAccount: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }: any) => {
          storedWaba = { id: BigInt(501), ...data };
          return Promise.resolve(storedWaba);
        }),
      },
      whatsappNumber: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ id: BigInt(601), ...data }),
        ),
      },
    };
    const mockPrisma = {
      wabaAccount: {
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      whatsappNumber: {
        findFirst: jest.fn().mockImplementation(() =>
          Promise.resolve(
            storedWaba
              ? {
                  id: BigInt(601),
                  phoneNumberId: 'pn_whatup_1',
                  phoneNumber: '+917623983591',
                  displayName: 'Whatup Business',
                  throughputCapMps: 80,
                  wabaAccount: {
                    ...storedWaba,
                    tokenExpiry: new Date(Date.now() - 1000),
                  },
                }
              : null,
          ),
        ),
      },
      $transaction: jest.fn((cb: any) => cb(mockTx)),
    } as any;

    const wabaSvc = new WabaService(mockPrisma, stagingConfig, cryptoSvc);
    const cfg = wabaSvc.getEmbeddedSignupConfig();
    expect(cfg.appId).toBe('1823181942368261');
    expect(cfg.configId).toBe('29970250299299673');
    expect(cfg.embeddedSignupVersion).toBe('v5');
    expect(cfg.graphVersion).toBe('v27.0');

    const sixtyDaysUnix = Math.floor((Date.now() + 60 * 86400 * 1000) / 1000);
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('/oauth/access_token')) {
        expect(url).toContain('client_id=1823181942368261');
        // Deliberately omit expires_in to verify debug_token expires_at 60-day fallback
        return { ok: true, json: async () => ({ access_token: 'EAAG_WHATUP_60D_TOKEN' }) } as any;
      }
      if (url.includes('/debug_token')) {
        return {
          ok: true,
          json: async () => ({
            data: {
              app_id: '1823181942368261',
              is_valid: true,
              expires_at: sixtyDaysUnix,
              granular_scopes: [
                { scope: 'whatsapp_business_management', target_ids: ['waba_whatup_1'] },
                { scope: 'whatsapp_business_messaging', target_ids: ['waba_whatup_1'] },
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
                id: 'pn_whatup_1',
                display_phone_number: '+91 76239 83591',
                verified_name: 'Whatup Business',
                name_status: 'APPROVED',
                quality_rating: 'GREEN',
                status: 'CONNECTED',
                platform_type: 'CLOUD_API',
              },
            ],
          }),
        } as any;
      }
      if (url.includes('/subscribed_apps')) {
        return {
          ok: true,
          json: async () => ({ data: [{ whatsapp_business_api_data: { id: '1823181942368261' } }] }),
        } as any;
      }
      return {
        ok: true,
        json: async () => ({ id: 'waba_whatup_1', name: 'Whatup Real WABA', account_review_status: 'APPROVED' }),
      } as any;
    });

    const onboarded: any = await wabaSvc.completeEmbeddedSignup(77, 1, {
      code: 'whatup_v5_code_1',
      messagingAccountIds: ['waba_whatup_1'],
      phoneNumberId: 'pn_whatup_1',
      onboardingMode: 'CLOUD_API',
      consentAccepted: true,
    });

    expect(onboarded.waba.wabaId).toBe('waba_whatup_1');
    expect(onboarded.tokenExpiresInDays).toBeGreaterThanOrEqual(59);
    expect(onboarded.tokenExpiresInDays).toBeLessThanOrEqual(61);
    expect(onboarded.grantedScopes).toEqual(
      expect.arrayContaining(['whatsapp_business_management', 'whatsapp_business_messaging']),
    );
    expect(onboarded.appWebhookSubscribed).toBe(true);

    // Simulate expired 60-day token on runtime credential lookup -> REAUTHORIZATION_REQUIRED
    await expect(wabaSvc.getDecryptedCredentials(77, 601)).rejects.toThrow(/expired/);
    expect(mockPrisma.wabaAccount.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          onboardingStatus: 'REAUTHORIZATION_REQUIRED',
          status: 'reauth_required',
        }),
      }),
    );
  });
});
