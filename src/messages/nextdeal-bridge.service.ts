import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from '../common/prisma.service';

export type NextDealRoutingMode = 'off' | 'allowlist' | 'brokers_and_onboarding';
export type NextDealHandler = 'nextdeal_ai' | 'nextdeal_onboarding' | 'bot_engine';

export interface NextDealForwardPayload {
  event: 'message.received' | 'message.status';
  timestamp: string;
  data: Record<string, any>;
}

export interface RuntimeRoutingState {
  enabled: boolean;
  mode: NextDealRoutingMode;
  allowedTestSenders: string[];
  source: 'database' | 'env' | 'default_off' | 'db_error';
  dbError?: string;
}

export interface RoutingDecisionResult {
  selectedHandler: NextDealHandler;
  routingDecision: string;
  decisionReason: string;
}

export interface ForwardEventResult {
  forwarded: boolean;
  statusCode?: number;
  outboundMessageId?: string;
  error?: string;
}

const SETTING_KEYS = {
  ENABLED: 'nextdeal_automation_enabled',
  MODE: 'nextdeal_routing_mode',
  ALLOWLIST: 'nextdeal_allowed_test_senders',
} as const;

const VALID_MODES = new Set<NextDealRoutingMode>([
  'off',
  'allowlist',
  'brokers_and_onboarding',
]);

/**
 * Scoped webhook forwarder & runtime router from WABA to NextDeal.
 * Reads runtime kill-switch state from database (zero-redeploy rollback),
 * enforces selective broker routing, and signs payloads with HMAC-SHA256.
 */
@Injectable()
export class NextDealBridgeService {
  private readonly logger = new Logger(NextDealBridgeService.name);

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  private get envEnabled(): boolean {
    return (
      String(this.config.get<string>('NEXTDEAL_AUTOMATION_ENABLED') || '')
        .trim()
        .toLowerCase() === 'true'
    );
  }

  private get targetPhoneNumberId(): string {
    return (this.config.get<string>('NEXTDEAL_TARGET_PHONE_NUMBER_ID') || '').trim();
  }

  private get targetOrganizationId(): string {
    return (this.config.get<string>('NEXTDEAL_TARGET_ORGANIZATION_ID') || '').trim();
  }

  private get webhookUrl(): string {
    return (this.config.get<string>('NEXTDEAL_WEBHOOK_URL') || '').trim();
  }

  private get routeCheckUrl(): string {
    const explicit = (this.config.get<string>('NEXTDEAL_ROUTE_CHECK_URL') || '').trim();
    if (explicit) return explicit;
    if (!this.webhookUrl) return '';
    return this.webhookUrl.replace(/\/webhook\/?$/i, '/route-check');
  }

  private get webhookSecret(): string {
    return (this.config.get<string>('NEXTDEAL_WEBHOOK_SECRET') || '').trim();
  }

  normalizePhoneDigits(phone?: string | null): string {
    if (!phone) return '';
    let digits = String(phone).replace(/[^\d]/g, '');
    if (digits.startsWith('0') && digits.length === 11) {
      digits = `91${digits.slice(1)}`;
    } else if (digits.length === 10) {
      digits = `91${digits}`;
    }
    return digits;
  }

  private parseAllowedSenders(raw?: string | null): string[] {
    if (!raw || !raw.trim()) return [];
    return raw
      .split(',')
      .map((item) => this.normalizePhoneDigits(item))
      .filter(Boolean);
  }

  private get envAllowedTestSenders(): string[] {
    const isProduction =
      (this.config.get<string>('NODE_ENV') || '').trim().toLowerCase() === 'production' &&
      (this.config.get<string>('NEXTDEAL_STAGING_MODE') || '').trim().toLowerCase() !== 'true';
    if (isProduction) {
      return [];
    }
    return this.parseAllowedSenders(this.config.get<string>('NEXTDEAL_ALLOWED_TEST_SENDERS'));
  }

  private get envRoutingMode(): NextDealRoutingMode {
    const explicit = (this.config.get<string>('NEXTDEAL_ROUTING_MODE') || '').trim().toLowerCase();
    if (VALID_MODES.has(explicit as NextDealRoutingMode)) {
      return explicit as NextDealRoutingMode;
    }
    if (!this.envEnabled) return 'off';
    if (this.envAllowedTestSenders.length > 0) return 'allowlist';
    return 'brokers_and_onboarding';
  }

  /**
   * Reads runtime kill switch & routing mode directly from MySQL (`system_settings`)
   * so emergency kill switch toggles take effect immediately across all instances
   * without Vercel env edits or redeployment.
   */
  async getRuntimeRoutingState(): Promise<RuntimeRoutingState> {
    const isProduction =
      (this.config.get<string>('NODE_ENV') || '').trim().toLowerCase() === 'production';

    if (this.prisma && (this.prisma as any).systemSetting) {
      try {
        const rows = await (this.prisma as any).systemSetting.findMany({
          where: {
            settingKey: {
              in: [SETTING_KEYS.ENABLED, SETTING_KEYS.MODE, SETTING_KEYS.ALLOWLIST],
            },
          },
        });
        if (Array.isArray(rows) && rows.length > 0) {
          const map = new Map<string, string>();
          for (const r of rows) {
            map.set(r.settingKey, String(r.settingValue ?? ''));
          }
          const enabled =
            String(map.get(SETTING_KEYS.ENABLED) || 'false').trim().toLowerCase() === 'true';
          const rawMode = String(map.get(SETTING_KEYS.MODE) || 'off').trim().toLowerCase();
          const mode: NextDealRoutingMode = VALID_MODES.has(rawMode as NextDealRoutingMode)
            ? (rawMode as NextDealRoutingMode)
            : 'off';
          const allowedTestSenders = this.parseAllowedSenders(map.get(SETTING_KEYS.ALLOWLIST));

          return {
            enabled,
            mode: enabled ? mode : 'off',
            allowedTestSenders,
            source: 'database',
          };
        }

        // Production safe default when system_settings rows are not present yet: OFF
        if (isProduction) {
          return {
            enabled: false,
            mode: 'off',
            allowedTestSenders: [],
            source: 'default_off',
          };
        }
      } catch (err: any) {
        this.logger.error(
          `Failed reading runtime NextDeal kill switch from DB; failing safe to BotEngine: ${err?.message || err}`,
        );
        return {
          enabled: false,
          mode: 'off',
          allowedTestSenders: [],
          source: 'db_error',
          dbError: err?.message || 'database_error',
        };
      }
    }

    if (isProduction) {
      return {
        enabled: false,
        mode: 'off',
        allowedTestSenders: [],
        source: 'default_off',
      };
    }

    return {
      enabled: this.envEnabled,
      mode: this.envEnabled ? this.envRoutingMode : 'off',
      allowedTestSenders: this.envAllowedTestSenders,
      source: 'env',
    };
  }

  /**
   * Updates runtime kill switch & routing settings in MySQL atomically.
   */
  async setRuntimeRoutingConfig(params: {
    enabled?: boolean;
    mode?: NextDealRoutingMode;
    allowedTestSenders?: string[] | string;
    updatedBy?: bigint | number | null;
  }): Promise<RuntimeRoutingState> {
    if (!this.prisma || !(this.prisma as any).systemSetting) {
      throw new Error('Prisma SystemSetting model is unavailable');
    }

    const current = await this.getRuntimeRoutingState();
    const nextEnabled =
      typeof params.enabled === 'boolean' ? params.enabled : current.enabled;

    let nextMode: NextDealRoutingMode = params.mode || current.mode;
    if (!VALID_MODES.has(nextMode)) {
      throw new Error(`Invalid routing mode: ${nextMode}`);
    }
    if (!nextEnabled) {
      nextMode = 'off';
    }

    let nextAllowlist = current.allowedTestSenders;
    if (params.allowedTestSenders !== undefined) {
      nextAllowlist = Array.isArray(params.allowedTestSenders)
        ? params.allowedTestSenders
            .map((s) => this.normalizePhoneDigits(s))
            .filter(Boolean)
        : this.parseAllowedSenders(params.allowedTestSenders);
    }

    const updatedByVal =
      params.updatedBy !== undefined && params.updatedBy !== null
        ? BigInt(params.updatedBy)
        : null;

    const upserts = [
      { key: SETTING_KEYS.ENABLED, val: String(nextEnabled) },
      { key: SETTING_KEYS.MODE, val: nextMode },
      {
        key: SETTING_KEYS.ALLOWLIST,
        val: nextAllowlist.map((d) => `+${d}`).join(','),
      },
    ];

    await this.prisma.$transaction(
      upserts.map((u) =>
        (this.prisma as any).systemSetting.upsert({
          where: { settingKey: u.key },
          create: {
            settingKey: u.key,
            settingValue: u.val,
            updatedBy: updatedByVal,
          },
          update: {
            settingValue: u.val,
            updatedBy: updatedByVal,
          },
        }),
      ),
    );

    return this.getRuntimeRoutingState();
  }

  /**
   * Synchronous env allowlist helper retained for unit-test & fallback compatibility.
   */
  isSenderAllowed(senderPhone?: string | null): boolean {
    const allowed = this.envAllowedTestSenders;
    if (allowed.length === 0) return true;
    const normalized = this.normalizePhoneDigits(senderPhone);
    return Boolean(normalized && allowed.includes(normalized));
  }

  /**
   * Checks whether this WABA phone number & organization belong to the scoped NextDeal integration.
   * Does not bypass kill switch checks (use resolveRoutingDecision at runtime).
   */
  isAssetScopedToNextDeal(phoneNumberId?: string | null, organizationId?: number | null): boolean {
    if (!this.targetPhoneNumberId || !this.webhookUrl) {
      return false;
    }
    const cleanPhoneId = String(phoneNumberId || '').trim();
    if (!cleanPhoneId || cleanPhoneId !== this.targetPhoneNumberId) {
      return false;
    }
    if (this.targetOrganizationId) {
      if (String(organizationId ?? '') !== this.targetOrganizationId) {
        return false;
      }
    }
    return true;
  }

  /**
   * Backwards-compatible static scoping check (env-based).
   */
  isScopedToNextDeal(phoneNumberId?: string | null, organizationId?: number | null): boolean {
    if (!this.envEnabled) return false;
    return this.isAssetScopedToNextDeal(phoneNumberId, organizationId);
  }

  private signPayload(bodyStr: string): string {
    if (!this.webhookSecret) return '';
    const hex = crypto
      .createHmac('sha256', this.webhookSecret)
      .update(bodyStr, 'utf8')
      .digest('hex');
    return `sha256=${hex}`;
  }

  private async callNextDealRouteCheck(params: {
    phoneNumberId: string;
    from: string;
    messageType?: string;
    text?: string;
    metaMessageId?: string;
  }): Promise<{ route: NextDealHandler; decision: string; reason: string }> {
    if (!this.routeCheckUrl || !this.webhookSecret) {
      return {
        route: 'bot_engine',
        decision: 'route_check_unconfigured',
        reason: 'Missing NextDeal route-check URL or HMAC secret',
      };
    }

    const ts = Date.now().toString();
    const bodyStr = JSON.stringify({
      phoneNumberId: params.phoneNumberId,
      from: params.from,
      messageType: params.messageType || 'text',
      text: params.text || '',
      metaMessageId: params.metaMessageId || null,
      timestamp: new Date().toISOString(),
    });
    const signature = this.signPayload(bodyStr);

    try {
      const res = await fetch(this.routeCheckUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-NextDeal-Timestamp': ts,
          'X-NextDeal-Signature': signature,
        },
        body: bodyStr,
        signal: AbortSignal.timeout(2500),
      });

      if (!res.ok) {
        return {
          route: 'bot_engine',
          decision: 'route_check_http_error',
          reason: `NextDeal route-check returned HTTP ${res.status}`,
        };
      }

      const json = (await res.json()) as any;
      const route = json?.route;
      if (route === 'nextdeal_ai' || route === 'nextdeal_onboarding' || route === 'bot_engine') {
        return {
          route,
          decision: String(json?.decision || route),
          reason: String(json?.reason || ''),
        };
      }

      return {
        route: 'bot_engine',
        decision: 'route_check_invalid_response',
        reason: 'Unexpected response from NextDeal route-check',
      };
    } catch (err: any) {
      this.logger.warn(
        `NextDeal route-check unreachable; failing safe to BotEngine: ${err?.message || err}`,
      );
      return {
        route: 'bot_engine',
        decision: 'route_check_fallback',
        reason: err?.message || 'route_check_timeout',
      };
    }
  }

  /**
   * Resolves deterministic handler ownership for a new incoming WhatsApp message.
   * Implements runtime kill switch, controlled allowlist, and 4-tier global selective routing.
   */
  async resolveRoutingDecision(params: {
    organizationId: number;
    phoneNumberId?: string | null;
    from: string;
    messageType?: string;
    text?: string;
    metaMessageId?: string;
  }): Promise<RoutingDecisionResult> {
    if (!this.isAssetScopedToNextDeal(params.phoneNumberId, params.organizationId)) {
      return {
        selectedHandler: 'bot_engine',
        routingDecision: 'unscoped_tenant',
        decisionReason: 'Phone number or organization is not scoped to NextDeal',
      };
    }

    const runtime = await this.getRuntimeRoutingState();
    if (runtime.dbError) {
      return {
        selectedHandler: 'bot_engine',
        routingDecision: 'kill_switch_db_error',
        decisionReason: runtime.dbError,
      };
    }
    if (!runtime.enabled || runtime.mode === 'off') {
      return {
        selectedHandler: 'bot_engine',
        routingDecision: 'kill_switch_off',
        decisionReason: 'NextDeal runtime routing is OFF',
      };
    }

    const normalizedFrom = this.normalizePhoneDigits(params.from);

    if (runtime.mode === 'allowlist') {
      if (
        runtime.allowedTestSenders.length === 0 ||
        !normalizedFrom ||
        !runtime.allowedTestSenders.includes(normalizedFrom)
      ) {
        return {
          selectedHandler: 'bot_engine',
          routingDecision: 'not_in_allowlist',
          decisionReason: 'Sender is not in controlled allowlist',
        };
      }

      if (this.prisma && (this.prisma as any).systemSetting) {
        const checked = await this.callNextDealRouteCheck({
          phoneNumberId: String(params.phoneNumberId || ''),
          from: normalizedFrom,
          messageType: params.messageType,
          text: params.text,
          metaMessageId: params.metaMessageId,
        });
        if (checked.route === 'bot_engine' && checked.decision === 'kill_switch_off') {
          return {
            selectedHandler: 'bot_engine',
            routingDecision: 'nextdeal_kill_switch_off',
            decisionReason: checked.reason,
          };
        }
        return {
          selectedHandler: checked.route === 'nextdeal_onboarding' ? 'nextdeal_onboarding' : 'nextdeal_ai',
          routingDecision: 'allowlisted_test_sender',
          decisionReason: `Controlled allowlist sender matched (${checked.decision})`,
        };
      }

      return {
        selectedHandler: 'nextdeal_ai',
        routingDecision: 'allowlisted_test_sender',
        decisionReason: 'Controlled allowlist sender matched',
      };
    }

    // Global production mode: brokers_and_onboarding (4-tier selective routing)
    const checked = await this.callNextDealRouteCheck({
      phoneNumberId: String(params.phoneNumberId || ''),
      from: normalizedFrom || params.from,
      messageType: params.messageType,
      text: params.text,
      metaMessageId: params.metaMessageId,
    });
    return {
      selectedHandler: checked.route,
      routingDecision: checked.decision,
      decisionReason: checked.reason,
    };
  }

  async forwardEvent(
    event: 'message.received' | 'message.status',
    data: Record<string, any>,
    options: { skipAllowlistCheck?: boolean } = {},
  ): Promise<ForwardEventResult> {
    if (!this.webhookUrl) {
      return { forwarded: false, error: 'NEXTDEAL_WEBHOOK_URL unconfigured' };
    }
    if (!options.skipAllowlistCheck) {
      const runtime = await this.getRuntimeRoutingState();
      if (!runtime.enabled || runtime.mode === 'off') {
        return { forwarded: false, error: 'kill_switch_off' };
      }
      if (event === 'message.received' && runtime.mode === 'allowlist') {
        const normalizedFrom = this.normalizePhoneDigits(data?.from);
        if (
          runtime.allowedTestSenders.length === 0 ||
          !normalizedFrom ||
          !runtime.allowedTestSenders.includes(normalizedFrom)
        ) {
          this.logger.log(
            `Skipping NextDeal forward for non-allowlisted sender ${String(data?.from || 'unknown')}`,
          );
          return { forwarded: false, error: 'not_in_allowlist' };
        }
      }
    }
    if (!this.webhookSecret) {
      this.logger.error('NEXTDEAL_WEBHOOK_SECRET is not configured; refusing unsigned forward.');
      return { forwarded: false, error: 'missing_webhook_secret' };
    }

    const ts = Date.now().toString();
    const body: NextDealForwardPayload = {
      event,
      timestamp: new Date().toISOString(),
      data,
    };
    const bodyStr = JSON.stringify(body);
    const signature = this.signPayload(bodyStr);

    const maxAttempts = 3;
    let lastStatus: number | undefined;
    let lastErr = 'unknown_error';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-NextDeal-Event': event,
          'X-NextDeal-Timestamp': ts,
          'X-NextDeal-Signature': signature,
          'X-NextDeal-Async': '1',
        };
        if (data?.metaMessageId) {
          headers['X-NextDeal-Idempotency-Key'] = String(data.metaMessageId);
        }

        const res = await fetch(this.webhookUrl, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: AbortSignal.timeout(20000),
        });

        lastStatus = res.status;
        if (res.ok) {
          let outboundMessageId: string | undefined;
          try {
            const parsed = (await res.json()) as any;
            outboundMessageId = parsed?.result?.outboundMetaMessageId || undefined;
          } catch {
            // Optional JSON body
          }
          return { forwarded: true, statusCode: res.status, outboundMessageId };
        }

        const errText = await res.text().catch(() => '');
        lastErr = `HTTP ${res.status}: ${errText.slice(0, 200)}`;
        // Do not retry 4xx client errors (signature/validation issues)
        if (res.status >= 400 && res.status < 500) {
          this.logger.warn(
            `NextDeal webhook returned HTTP ${res.status} for ${event}: ${errText.slice(0, 200)}`,
          );
          return { forwarded: false, statusCode: res.status, error: lastErr };
        }
        this.logger.warn(
          `NextDeal webhook attempt ${attempt}/${maxAttempts} failed with HTTP ${res.status}`,
        );
      } catch (err: any) {
        lastErr = err?.message || String(err);
        this.logger.warn(
          `NextDeal webhook attempt ${attempt}/${maxAttempts} error: ${lastErr}`,
        );
      }

      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 400));
      }
    }

    return { forwarded: false, statusCode: lastStatus, error: lastErr };
  }

  async linkOutboundAudit(params: {
    organizationId: number;
    replyToMetaMessageId?: string | null;
    outboundMetaMessageId?: string | null;
  }): Promise<void> {
    if (
      !this.prisma ||
      !(this.prisma as any).nextDealRoutingAudit ||
      !params.replyToMetaMessageId ||
      !params.outboundMetaMessageId
    ) {
      return;
    }
    try {
      await (this.prisma as any).nextDealRoutingAudit.updateMany({
        where: {
          organizationId: BigInt(params.organizationId),
          metaMessageId: String(params.replyToMetaMessageId),
        },
        data: {
          outboundMessageId: String(params.outboundMetaMessageId),
          forwardingResult: 'completed',
        },
      });
    } catch (err: any) {
      this.logger.warn(`Failed updating outbound audit linkage: ${err?.message || err}`);
    }
  }
}
