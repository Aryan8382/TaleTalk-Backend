import * as crypto from 'crypto';
import { NextDealBridgeService } from './nextdeal-bridge.service';
import { WebhookReceiverService } from './webhook-receiver.service';

describe('NextDeal WABA Bridge & Scoped BotEngine Bypass', () => {
  function makeConfig(overrides: Record<string, string> = {}) {
    const map: Record<string, string> = {
      NEXTDEAL_AUTOMATION_ENABLED: 'true',
      NEXTDEAL_TARGET_PHONE_NUMBER_ID: '1284757458062218',
      NEXTDEAL_TARGET_ORGANIZATION_ID: '2',
      NEXTDEAL_WEBHOOK_URL: 'https://api.nextdeeal.com/api/whatsapp/webhook',
      NEXTDEAL_WEBHOOK_SECRET: 'test_nextdeal_hmac_secret',
      ...overrides,
    };
    return {
      get: (key: string) => map[key],
    } as any;
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('scopes forwarding strictly to configured Talelight Media phoneNumberId and organizationId', () => {
    const bridge = new NextDealBridgeService(makeConfig());
    expect(bridge.isScopedToNextDeal('1284757458062218', 2)).toBe(true);
    expect(bridge.isScopedToNextDeal('999999999999', 2)).toBe(false);
    expect(bridge.isScopedToNextDeal('1284757458062218', 99)).toBe(false);

    const disabledBridge = new NextDealBridgeService(
      makeConfig({ NEXTDEAL_AUTOMATION_ENABLED: 'false' }),
    );
    expect(disabledBridge.isScopedToNextDeal('1284757458062218', 2)).toBe(false);
  });

  it('signs forwarded events with HMAC-SHA256 X-NextDeal-Signature and retries 5xx', async () => {
    const bridge = new NextDealBridgeService(makeConfig());
    const fetchMock = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'busy' } as any)
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => 'ok' } as any);

    await bridge.forwardEvent('message.received', {
      from: '919876543210',
      text: '3 BHK flat',
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.nextdeeal.com/api/whatsapp/webhook');
    const headers = init.headers as Record<string, string>;
    const expectedSig =
      'sha256=' +
      crypto
        .createHmac('sha256', 'test_nextdeal_hmac_secret')
        .update(init.body as string, 'utf8')
        .digest('hex');
    expect(headers['X-NextDeal-Signature']).toBe(expectedSig);
    expect(headers['X-NextDeal-Event']).toBe('message.received');
  });

  it('bypasses BotEngineService only for the scoped NextDeal number and keeps BotEngine active for other numbers', async () => {
    const makePrisma = () => ({
      message: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: BigInt(10),
          conversationId: BigInt(5),
          conversation: { contact: { mobile: '919876543210' } },
        }),
      },
      whatsappNumber: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => ({
          id: BigInt(1),
          wabaAccountId: BigInt(1),
          phoneNumberId: where.phoneNumberId || '1284757458062218',
        })),
      },
      contact: {
        findFirst: jest.fn().mockResolvedValue({ id: BigInt(3), mobile: '919876543210' }),
        update: jest.fn().mockResolvedValue({}),
      },
      conversation: {
        findFirst: jest.fn().mockResolvedValue({ id: BigInt(5), status: 'open' }),
        update: jest.fn().mockResolvedValue({}),
      },
    });

    const realtime = { emitToOrg: jest.fn() } as any;
    const webhooks = { dispatch: jest.fn() } as any;
    const botEngine = { handleIncoming: jest.fn().mockResolvedValue([]) } as any;
    const metaUsage = { recordInboundUsage: jest.fn().mockResolvedValue(undefined) } as any;
    const bridge = new NextDealBridgeService(makeConfig());
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ route: 'nextdeal_ai', decision: 'verified_broker' }),
    } as any);
    const forwardSpy = jest.spyOn(bridge, 'forwardEvent').mockResolvedValue({
      forwarded: true,
      statusCode: 202,
    });

    const receiver = new WebhookReceiverService(
      makePrisma() as any,
      realtime,
      webhooks,
      botEngine,
      metaUsage,
      bridge,
    );

    // 1. Scoped NextDeal number -> forwards & bypasses BotEngine
    await receiver.processIncomingMessage({
      organizationId: 2,
      whatsappNumberId: '1284757458062218',
      from: '919876543210',
      messageType: 'image',
      text: 'Front view',
      rawMetadata: { mediaId: 'media_123', mimeType: 'image/jpeg' },
      metaMessageId: 'wamid.nextdeal.1',
    });

    expect(forwardSpy).toHaveBeenCalledTimes(1);
    expect(botEngine.handleIncoming).not.toHaveBeenCalled();

    // 2. Non-NextDeal tenant/number -> does NOT forward & runs BotEngine normally
    await receiver.processIncomingMessage({
      organizationId: 7,
      whatsappNumberId: 'other_phone_id',
      from: '919876543210',
      messageType: 'text',
      text: 'Hello',
      metaMessageId: 'wamid.other.1',
    });

    expect(forwardSpy).toHaveBeenCalledTimes(1);
    expect(botEngine.handleIncoming).toHaveBeenCalledTimes(1);
  });

  it('disables staging sender allowlist in NODE_ENV=production and keeps BotEngine active for non-allowlisted canary senders', async () => {
    const prodBridge = new NextDealBridgeService(
      makeConfig({
        NODE_ENV: 'production',
        NEXTDEAL_ALLOWED_TEST_SENDERS: '+919574776909',
      }),
    );
    expect(prodBridge.isSenderAllowed('919876543210')).toBe(true);

    const canaryBridge = new NextDealBridgeService(
      makeConfig({
        NODE_ENV: 'development',
        NEXTDEAL_ALLOWED_TEST_SENDERS: '+919574776909',
      }),
    );
    expect(canaryBridge.isSenderAllowed('919574776909')).toBe(true);
    expect(canaryBridge.isSenderAllowed('919876543210')).toBe(false);
  });

  it('reads runtime DB kill switch, defaults OFF in production, and fails safe to BotEngine on DB errors', async () => {
    const dbSettings = new Map<string, string>();
    const mockPrisma = {
      systemSetting: {
        findMany: jest.fn(async () =>
          Array.from(dbSettings.entries()).map(([settingKey, settingValue]) => ({
            settingKey,
            settingValue,
          })),
        ),
        upsert: jest.fn(async ({ where, create, update }: any) => {
          const val = dbSettings.has(where.settingKey)
            ? update.settingValue
            : create.settingValue;
          dbSettings.set(where.settingKey, val);
          return { settingKey: where.settingKey, settingValue: val };
        }),
      },
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
    } as any;

    // 1. Default in NODE_ENV=production when DB is unseeded -> OFF (BotEngine)
    const bridge = new NextDealBridgeService(
      makeConfig({ NODE_ENV: 'production', NEXTDEAL_AUTOMATION_ENABLED: 'true' }),
      mockPrisma,
    );
    const defaultDecision = await bridge.resolveRoutingDecision({
      organizationId: 2,
      phoneNumberId: '1284757458062218',
      from: '919574776909',
      text: 'Hello',
    });
    expect(defaultDecision.selectedHandler).toBe('bot_engine');
    expect(defaultDecision.routingDecision).toBe('kill_switch_off');

    // 2. Flip DB setting to allowlist mode -> +919574776909 routes to NextDeal, others stay on BotEngine
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({
        route: 'nextdeal_ai',
        decision: 'verified_broker',
        reason: 'Verified broker',
      }),
    } as any);

    await bridge.setRuntimeRoutingConfig({
      enabled: true,
      mode: 'allowlist',
      allowedTestSenders: ['+919574776909'],
    });

    const allowedDecision = await bridge.resolveRoutingDecision({
      organizationId: 2,
      phoneNumberId: '1284757458062218',
      from: '919574776909',
      text: '3 BHK flat',
    });
    expect(allowedDecision.selectedHandler).toBe('nextdeal_ai');

    const otherDecision = await bridge.resolveRoutingDecision({
      organizationId: 2,
      phoneNumberId: '1284757458062218',
      from: '919876543210',
      text: 'Hi support',
    });
    expect(otherDecision.selectedHandler).toBe('bot_engine');
    expect(otherDecision.routingDecision).toBe('not_in_allowlist');

    // 3. Turn runtime kill switch OFF -> immediately reverts to BotEngine without redeploy
    await bridge.setRuntimeRoutingConfig({ enabled: false, mode: 'off' });
    const killedDecision = await bridge.resolveRoutingDecision({
      organizationId: 2,
      phoneNumberId: '1284757458062218',
      from: '919574776909',
      text: '3 BHK flat',
    });
    expect(killedDecision.selectedHandler).toBe('bot_engine');
    expect(killedDecision.routingDecision).toBe('kill_switch_off');

    // 4. DB error fail-safe -> BotEngine
    mockPrisma.systemSetting.findMany.mockRejectedValueOnce(new Error('DB connection lost'));
    const errDecision = await bridge.resolveRoutingDecision({
      organizationId: 2,
      phoneNumberId: '1284757458062218',
      from: '919574776909',
      text: '3 BHK flat',
    });
    expect(errDecision.selectedHandler).toBe('bot_engine');
    expect(errDecision.routingDecision).toBe('kill_switch_db_error');
  });

  it('persists durable routing ownership so retries after kill-switch rollback never fall back to BotEngine', async () => {
    const audits = new Map<string, any>();
    const messages = new Map<string, any>();
    const dbSettings = new Map<string, string>([
      ['nextdeal_automation_enabled', 'true'],
      ['nextdeal_routing_mode', 'allowlist'],
      ['nextdeal_allowed_test_senders', '+919574776909'],
    ]);

    const mockPrisma: any = {
      systemSetting: {
        findMany: jest.fn(async () =>
          Array.from(dbSettings.entries()).map(([settingKey, settingValue]) => ({
            settingKey,
            settingValue,
          })),
        ),
        upsert: jest.fn(async ({ where, create, update }: any) => {
          const val = dbSettings.has(where.settingKey)
            ? update.settingValue
            : create.settingValue;
          dbSettings.set(where.settingKey, val);
          return { settingKey: where.settingKey, settingValue: val };
        }),
      },
      $transaction: jest.fn(async (ops: any[]) => Promise.all(ops)),
      nextDealRoutingAudit: {
        findUnique: jest.fn(async ({ where }: any) => {
          const k = `${where.uniq_nd_routing_org_msg.organizationId}_${where.uniq_nd_routing_org_msg.metaMessageId}`;
          return audits.get(k) || null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const k = `${data.organizationId}_${data.metaMessageId}`;
          if (audits.has(k)) {
            const e: any = new Error('Unique constraint');
            e.code = 'P2002';
            throw e;
          }
          const row = { id: BigInt(audits.size + 1), ...data };
          audits.set(k, row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          for (const [k, v] of audits.entries()) {
            if (v.id === where.id) {
              const updated = { ...v, ...data };
              audits.set(k, updated);
              return updated;
            }
          }
          return null;
        }),
      },
      message: {
        findFirst: jest.fn(async ({ where }: any) => {
          return messages.get(`${where.organizationId}_${where.metaMessageId}`) || null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const k = `${data.organizationId}_${data.metaMessageId}`;
          const row = {
            id: BigInt(messages.size + 1),
            ...data,
            conversation: { contact: { mobile: '919574776909' } },
          };
          messages.set(k, row);
          return row;
        }),
      },
      whatsappNumber: {
        findFirst: jest.fn().mockResolvedValue({
          id: BigInt(1),
          wabaAccountId: BigInt(1),
          phoneNumberId: '1284757458062218',
        }),
      },
      contact: {
        findFirst: jest.fn().mockResolvedValue({ id: BigInt(3), mobile: '919574776909' }),
        update: jest.fn().mockResolvedValue({}),
      },
      conversation: {
        findFirst: jest.fn().mockResolvedValue({ id: BigInt(5), status: 'open' }),
        update: jest.fn().mockResolvedValue({}),
      },
    };

    const bridge = new NextDealBridgeService(
      makeConfig({ NODE_ENV: 'production' }),
      mockPrisma,
    );
    const botEngine = { handleIncoming: jest.fn().mockResolvedValue([]) } as any;
    const receiver = new WebhookReceiverService(
      mockPrisma,
      { emitToOrg: jest.fn() } as any,
      { dispatch: jest.fn() } as any,
      botEngine,
      { recordInboundUsage: jest.fn().mockResolvedValue(undefined) } as any,
      bridge,
    );

    // First delivery: route-check succeeds, forward fails with 503
    jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ route: 'nextdeal_ai', decision: 'verified_broker' }),
      } as any)
      .mockResolvedValue({ ok: false, status: 503, text: async () => 'temp_down' } as any);

    await receiver.processIncomingMessage({
      organizationId: 2,
      whatsappNumberId: '1284757458062218',
      from: '919574776909',
      messageType: 'text',
      text: '2 BHK flat in Kudasan',
      metaMessageId: 'wamid.durable.1',
    });

    await new Promise((r) => setTimeout(r, 1600));
    const initialAudit = audits.get('2_wamid.durable.1');
    expect(initialAudit.selectedHandler).toBe('nextdeal_ai');
    expect(initialAudit.forwardingResult).toBe('failed');
    expect(botEngine.handleIncoming).not.toHaveBeenCalled();

    // Admin immediately flips kill switch OFF (emergency rollback)
    await bridge.setRuntimeRoutingConfig({ enabled: false, mode: 'off' });

    // Retry arrives for wamid.durable.1 -> MUST retry NextDeal, NEVER fall back to BotEngine
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true }),
    } as any);

    await receiver.processIncomingMessage({
      organizationId: 2,
      whatsappNumberId: '1284757458062218',
      from: '919574776909',
      messageType: 'text',
      text: '2 BHK flat in Kudasan',
      metaMessageId: 'wamid.durable.1',
    });

    const retriedAudit = audits.get('2_wamid.durable.1');
    expect(retriedAudit.selectedHandler).toBe('nextdeal_ai');
    expect(retriedAudit.forwardingResult).toBe('retry_forwarded');
    expect(botEngine.handleIncoming).not.toHaveBeenCalled();

    // Brand-new unclaimed message AFTER rollback -> MUST go to BotEngine
    await receiver.processIncomingMessage({
      organizationId: 2,
      whatsappNumberId: '1284757458062218',
      from: '919574776909',
      messageType: 'text',
      text: 'Hi',
      metaMessageId: 'wamid.after_rollback.2',
    });
    expect(botEngine.handleIncoming).toHaveBeenCalledTimes(1);
  });
});
