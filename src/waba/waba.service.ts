import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { PrismaService } from '../common/prisma.service';
import { CryptoService } from '../common/crypto.service';
import {
  CompleteEmbeddedSignupDto,
  SyncCoexistenceDto,
} from './dto/waba.dto';

export interface TenantMetaCredentials {
  organizationId: number;
  wabaAccountDbId: number;
  whatsappNumberDbId: number;
  businessId: string;
  wabaId: string;
  messagingAccountId: string;
  waacId?: string | null;
  phoneNumberId: string;
  phoneNumber: string;
  displayName: string;
  accessToken: string;
  isCoexistence: boolean;
  coexistenceActive: boolean;
  throughputCapMps: number;
}

import {
  hashOAuthCodeForDedup,
  isMetaTokenExpiredOrInvalid,
  mapOnboardingStatusToLegacyStatus,
  META_DEFAULT_GRAPH_VERSION,
  META_EMBEDDED_SIGNUP_VERSION,
  parseEmbeddedSignupSession,
  sanitizeGraphApiErrorForClient,
  sanitizeSecretLogs,
  WABA_ONBOARDING_STATUS,
  WabaOnboardingStatus,
} from './embedded-signup-v5.helper';

@Injectable()
export class WabaService {
  private readonly logger = new Logger(WabaService.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private crypto: CryptoService,
  ) {}

  private get graphBaseUrl(): string {
    return (
      this.config.get<string>('MESSENGER_API_BASE_URL') ||
      'https://graph.facebook.com/v27.0'
    ).replace(/\/+$/, '');
  }

  private get metaAppId(): string {
    return (this.config.get<string>('META_APP_ID') || '').trim();
  }

  private get metaAppSecret(): string {
    return (this.config.get<string>('META_APP_SECRET') || '').trim();
  }

  private get embeddedSignupConfigId(): string {
    return (this.config.get<string>('META_EMBEDDED_SIGNUP_CONFIG_ID') || '').trim();
  }

  getCoexistenceEligibilityGuide() {
    return {
      embeddedSignupVersion: 'v5',
      supportedOptions: [
        {
          mode: 'COEXISTENCE',
          title: 'Option A – Connect Existing WhatsApp Business App Number',
          description:
            'Connect your existing WhatsApp Business mobile app number via Official Meta Embedded Signup v4 Coexistence so you can continue using your phone app alongside WhatsApp Wiz.',
          requirements: [
            'Phone number must be actively registered on the WhatsApp Business mobile app (not consumer WhatsApp or an existing Cloud API-only number).',
            'WhatsApp Business mobile app must be updated to version 2.24.17 or later.',
            'You must hold Admin access to a Meta Business Portfolio and grant explicit consent during onboarding.',
            'Coexistence eligibility is enforced live by Meta based on country/market availability and mobile app activity history.',
          ],
          limitations: [
            'Coexistence numbers have a Meta throughput cap of ~20 messages per second (MPS).',
            'Companion linked devices on your mobile app may be unlinked during linking (Windows & WearOS can typically be re-linked).',
            'Primary WhatsApp Business mobile app must remain active (if inactive for ~14 days, Meta disconnects Cloud API Coexistence).',
            'Native app Channels/Stories do not sync, and native app broadcast lists become read-only on the API.',
            'Optional chat history backfill imports up to 6 months of 1-to-1 text chats (and ~14 days media) with your explicit consent; group chats are not imported.',
          ],
          fallbackIfIneligible:
            'If Meta marks your mobile app number ineligible for Coexistence, do NOT forcibly disconnect your existing app. Instead, choose Option B to connect a separate/new number on the WhatsApp Business Platform API, or migrate explicitly after backing up mobile chats and deleting the mobile app account.',
        },
        {
          mode: 'CLOUD_API',
          title: 'Option B – Connect or Create a WhatsApp Business Platform Account',
          description:
            'Select an existing eligible WABA or create a new WABA in your Meta Business Portfolio, verify a new or dedicated phone number, and connect via Official Meta Embedded Signup v4.',
          requirements: [
            'Access to a Meta Business Portfolio and a phone number capable of receiving SMS or voice verification (not active on WhatsApp Messenger/Business app unless explicitly migrating).',
            'Customer attaches their own payment method inside Meta Business Suite -> Billing & Payments.',
          ],
          limitations: [
            'If migrating an existing WhatsApp mobile app number to Cloud API-only (non-Coexistence), that mobile app account will be disconnected upon registration.',
          ],
        },
      ],
      billingNotice:
        'Every business owns its own WABA and pays WhatsApp messaging charges directly to Meta. WhatsApp Wiz charges only your SaaS platform subscription via Razorpay.',
    };
  }

  private isPlaceholderVal(val?: string | null): boolean {
    const v = (val || '').trim();
    return !v || v.includes('your_') || v.includes('placeholder') || v.startsWith('<PASTE');
  }

  getEmbeddedSignupConfig() {
    const missing: string[] = [];
    if (this.isPlaceholderVal(this.metaAppId)) missing.push('META_APP_ID');
    if (this.isPlaceholderVal(this.metaAppSecret)) missing.push('META_APP_SECRET');
    if (this.isPlaceholderVal(this.embeddedSignupConfigId)) {
      missing.push('META_EMBEDDED_SIGNUP_CONFIG_ID');
    }
    if (!this.crypto.isConfigured()) missing.push('META_TOKEN_ENCRYPTION_KEY');

    const graphMatch = this.graphBaseUrl.match(/\/(v\d+\.\d+)$/);
    const graphVersion = graphMatch?.[1] || META_DEFAULT_GRAPH_VERSION;
    const embeddedSignupVersion =
      this.config.get<string>('META_EMBEDDED_SIGNUP_VERSION') ||
      META_EMBEDDED_SIGNUP_VERSION;

    return {
      isConfigured: missing.length === 0,
      missingConfig: missing,
      appId: !this.isPlaceholderVal(this.metaAppId) ? this.metaAppId : null,
      configId: !this.isPlaceholderVal(this.embeddedSignupConfigId)
        ? this.embeddedSignupConfigId
        : null,
      graphVersion,
      embeddedSignupVersion,
      features: {
        coexistenceFeatureType: 'whatsapp_business_app_onboarding',
        version: embeddedSignupVersion,
        cloudApiOptOutFeature: {
          name: 'whatsapp_business_app_onboarding',
          enabled: false,
        },
      },
      extras: {
        standard: {
          version: embeddedSignupVersion,
        },
        coexistence: {
          version: embeddedSignupVersion,
          featureType: 'whatsapp_business_app_onboarding',
        },
        cloudApiOnly: {
          version: embeddedSignupVersion,
          features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }],
        },
      },
      guide: this.getCoexistenceEligibilityGuide(),
    };
  }

  private readonly inFlightOAuthCodes = new Set<string>();

  /**
   * Complete Official Meta Embedded Signup v5 onboarding (server-side code exchange,
   * asset verification, AES-256-GCM token encryption, verified webhook subscription,
   * WAAC / Messaging Account resolution, and Coexistence or Cloud API registration).
   */
  async completeEmbeddedSignup(
    organizationId: number,
    userId: number,
    dto: CompleteEmbeddedSignupDto,
  ) {
    if (!dto.consentAccepted) {
      throw new BadRequestException(
        'Explicit customer consent is required before connecting or registering a WhatsApp Business number.',
      );
    }

    const cfg = this.getEmbeddedSignupConfig();
    if (!cfg.isConfigured) {
      throw new BadRequestException(
        `Meta Tech Provider credentials are incomplete (${cfg.missingConfig.join(', ')}). Official Meta Embedded Signup cannot proceed until configured.`,
      );
    }

    const cleanCode = (dto.code || '').trim();
    if (!cleanCode) {
      throw new BadRequestException('Missing Meta Embedded Signup authorization code.');
    }

    const codeHash = hashOAuthCodeForDedup(cleanCode);
    if (this.inFlightOAuthCodes.has(codeHash)) {
      throw new BadRequestException(
        'This Meta authorization attempt is already being processed. Please wait.',
      );
    }
    this.inFlightOAuthCodes.add(codeHash);

    const parsedSession = parseEmbeddedSignupSession(dto);
    try {
      const existingOauth = await (this.prisma as any).webhookEvent
        ?.findUnique({
          where: { provider_eventId: { provider: 'meta_oauth', eventId: codeHash } },
        })
        .catch(() => null);
      if (existingOauth) {
        if (dto.onboardingAttemptId) {
          const alreadyConnected = await this.prisma.wabaAccount
            .findFirst({
              where: {
                organizationId: BigInt(organizationId),
                lastAttemptId: dto.onboardingAttemptId,
              },
              include: { numbers: true },
            })
            .catch(() => null);
          if (alreadyConnected) {
            return {
              waba: this.sanitizeWaba(alreadyConnected),
              numbers: alreadyConnected.numbers || [],
              duplicateHandled: true,
              message: 'WhatsApp Business Account connection already completed for this attempt.',
            };
          }
        }
        throw new BadRequestException(
          'Meta authorization code was already used or expired (~30s lifetime). Click Connect WhatsApp to start a fresh signup.',
        );
      }

      await (this.prisma as any).webhookEvent
        ?.create({
          data: {
            provider: 'meta_oauth',
            eventId: codeHash,
            eventType: 'embedded_signup_code_exchange',
            status: 'processing',
            payload: {
              organizationId,
              attemptId: dto.onboardingAttemptId || null,
            },
          },
        })
        .catch(() => {});

      return await this.executeEmbeddedSignupExchange(
        organizationId,
        userId,
        dto,
        parsedSession,
        codeHash,
      );
    } finally {
      this.inFlightOAuthCodes.delete(codeHash);
    }
  }

  private async executeEmbeddedSignupExchange(
    organizationId: number,
    userId: number,
    dto: CompleteEmbeddedSignupDto,
    parsedSession: ReturnType<typeof parseEmbeddedSignupSession>,
    codeHash: string,
  ) {
    // 1. Exchange short-lived Embedded Signup authorization code (~30s TTL) for Business Integration Token
    const tokenParams = new URLSearchParams({
      client_id: this.metaAppId,
      client_secret: this.metaAppSecret,
      code: dto.code.trim(),
    });
    if (dto.redirectUri) {
      tokenParams.set('redirect_uri', dto.redirectUri.trim());
    }

    const tokenRes = await fetch(
      `${this.graphBaseUrl}/oauth/access_token?${tokenParams.toString()}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
    );
    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson?.access_token) {
      const errMsg = sanitizeGraphApiErrorForClient(
        tokenJson,
        'Failed to exchange Embedded Signup code with Meta',
      );
      await (this.prisma as any).webhookEvent
        ?.updateMany({
          where: { provider: 'meta_oauth', eventId: codeHash },
          data: { status: 'failed', errorMessage: errMsg },
        })
        .catch(() => {});
      throw new BadRequestException(`Meta OAuth Token Exchange Failed: ${errMsg}`);
    }
    const businessToken: string = tokenJson.access_token;
    let tokenExpiry: Date | null = tokenJson.expires_in
      ? new Date(Date.now() + Number(tokenJson.expires_in) * 1000)
      : null;

    // 1b. Verify exchanged Business Integration Token via Meta /debug_token & discover authorized WABAs
    const appAccessToken = `${this.metaAppId}|${this.metaAppSecret}`;
    const debugRes = await fetch(
      `${this.graphBaseUrl}/debug_token?${new URLSearchParams({
        input_token: businessToken,
        access_token: appAccessToken,
      }).toString()}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
    ).catch(() => null);

    let authorizedWabaIds: string[] = [];
    const grantedScopeSet = new Set<string>();
    if (debugRes && debugRes.ok) {
      const debugJson: any = await debugRes.json().catch(() => ({}));
      const debugData = debugJson?.data;
      if (debugData) {
        if (debugData.is_valid === false) {
          throw new BadRequestException(
            'Meta OAuth token verification failed (token marked invalid by Meta).',
          );
        }
        if (debugData.app_id && String(debugData.app_id) !== this.metaAppId) {
          throw new BadRequestException(
            'Meta OAuth token belongs to a different Meta App ID.',
          );
        }
        if (!tokenExpiry && Number(debugData.expires_at) > 0) {
          tokenExpiry = new Date(Number(debugData.expires_at) * 1000);
        }
        if (Array.isArray(debugData.scopes)) {
          for (const scName of debugData.scopes) {
            if (scName) grantedScopeSet.add(String(scName));
          }
        }
        const scopes = Array.isArray(debugData.granular_scopes)
          ? debugData.granular_scopes
          : [];
        const idSet = new Set<string>();
        for (const sc of scopes) {
          if (sc?.scope) grantedScopeSet.add(String(sc.scope));
          if (
            sc?.scope === 'whatsapp_business_management' ||
            sc?.scope === 'whatsapp_business_messaging'
          ) {
            for (const tid of sc.target_ids || []) {
              if (tid) idSet.add(String(tid));
            }
          }
        }
        authorizedWabaIds = Array.from(idSet);
      }
    }
    const grantedScopes = Array.from(grantedScopeSet);
    if (
      grantedScopes.length > 0 &&
      (!grantedScopeSet.has('whatsapp_business_management') ||
        !grantedScopeSet.has('whatsapp_business_messaging'))
    ) {
      this.logger.warn(
        `App ${this.metaAppId} token missing recommended WhatsApp scopes (granted: ${grantedScopes.join(', ')})`,
      );
    }

    const requestedWabaId = (parsedSession.wabaId || '').trim();
    const requestedMessagingId = (parsedSession.messagingAccountId || '').trim();
    if (authorizedWabaIds.length > 0) {
      if (requestedWabaId && !authorizedWabaIds.includes(requestedWabaId)) {
        throw new BadRequestException(
          `Exchanged Meta token is not authorized for WABA ${requestedWabaId}.`,
        );
      }
      if (
        requestedMessagingId &&
        !authorizedWabaIds.includes(requestedMessagingId)
      ) {
        throw new BadRequestException(
          `Exchanged Meta token is not authorized for Messaging Account ${requestedMessagingId}.`,
        );
      }
    }

    const resolvedMessagingAccountId =
      requestedMessagingId || requestedWabaId || authorizedWabaIds[0] || '';
    const resolvedWabaId =
      requestedWabaId || resolvedMessagingAccountId || authorizedWabaIds[0] || '';
    if (!resolvedWabaId) {
      throw new BadRequestException(
        'Unable to determine authorized WABA or Messaging Account ID from Embedded Signup session or Meta token scopes.',
      );
    }

    // 2. Fetch WABA / Messaging Account details & phone numbers (supporting v5 WAAC/Messaging evolution)
    const wabaInfo = await this.fetchWabaMetaInfo(
      resolvedMessagingAccountId || resolvedWabaId,
      businessToken,
    );

    const numberFields =
      'id,display_phone_number,verified_name,name_status,new_display_name,new_name_status,quality_rating,status,platform_type,throughput,code_verification_status,messaging_limit_tier';
    const fetchNumbersForAsset = async (assetId: string) => {
      const res = await fetch(
        `${this.graphBaseUrl}/${encodeURIComponent(assetId)}/phone_numbers?fields=${numberFields}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${businessToken}`,
            Accept: 'application/json',
          },
        },
      );
      const json: any = await res.json().catch(() => ({}));
      return { res, json };
    };

    let { res: numbersRes, json: numbersJson } = await fetchNumbersForAsset(
      resolvedMessagingAccountId || resolvedWabaId,
    );
    if (
      (!numbersRes.ok || !Array.isArray(numbersJson?.data) || numbersJson.data.length === 0) &&
      parsedSession.waacId &&
      parsedSession.waacId !== resolvedMessagingAccountId &&
      parsedSession.waacId !== resolvedWabaId
    ) {
      const waacAttempt = await fetchNumbersForAsset(parsedSession.waacId);
      if (waacAttempt.res.ok && Array.isArray(waacAttempt.json?.data) && waacAttempt.json.data.length > 0) {
        numbersRes = waacAttempt.res;
        numbersJson = waacAttempt.json;
      }
    }

    if (!numbersRes.ok || numbersJson?.error) {
      throw new BadRequestException(
        `Unable to retrieve phone numbers for WABA (${resolvedWabaId}): ${sanitizeGraphApiErrorForClient(numbersJson, `HTTP ${numbersRes.status}`)}`,
      );
    }

    const remoteNumbers: any[] = Array.isArray(numbersJson?.data) ? numbersJson.data : [];
    const selectedNumber =
      (parsedSession.phoneNumberId
        ? remoteNumbers.find(
            (n) => String(n.id) === String(parsedSession.phoneNumberId),
          )
        : undefined) || remoteNumbers[0];

    if (!selectedNumber) {
      throw new BadRequestException(
        'No phone number found on the connected WABA. Please complete phone verification in Meta Embedded Signup or check eligibility.',
      );
    }

    // 3. Enforce honest Coexistence eligibility verification (do NOT fake Coexistence)
    const isCoexistenceRequested =
      dto.onboardingMode === 'COEXISTENCE' ||
      (dto.onboardingMode !== 'CLOUD_API' && parsedSession.isOnBizApp);
    const metaConfirmedCoexistence =
      parsedSession.finishEvent === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' ||
      parsedSession.isOnBizApp ||
      String(selectedNumber.platform_type || '').toUpperCase() === 'SMB' ||
      String(selectedNumber.platform_type || '').toUpperCase() === 'COEXISTENCE';

    if (dto.onboardingMode === 'COEXISTENCE' && !metaConfirmedCoexistence) {
      throw new BadRequestException({
        code: 'COEXISTENCE_NOT_CONFIRMED',
        message:
          'Meta did not confirm WhatsApp Business App Coexistence for this number. Do not disconnect your Business App automatically. Use Option B with a dedicated Cloud API number or explicitly migrate after backing up chats.',
        alternativeGuide: this.getCoexistenceEligibilityGuide().supportedOptions[1],
      });
    }

    // 4. Subscribe this Tech Provider app to Messaging Account / WABA webhooks AND verify via GET
    const webhookTargetId = resolvedMessagingAccountId || resolvedWabaId;
    const subscribedFields = [
      'messages',
      'message_template_status_update',
      'account_update',
      'phone_number_quality_update',
      'phone_number_name_update',
      ...(isCoexistenceRequested
        ? ['history', 'smb_app_state_sync', 'smb_message_echoes']
        : []),
    ];
    let appWebhookSubscribed = false;
    let webhookSubscribeError: string | null = null;

    const subRes = await fetch(
      `${this.graphBaseUrl}/${encodeURIComponent(webhookTargetId)}/subscribed_apps`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${businessToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      },
    );
    const subJson: any = await subRes.json().catch(() => ({}));
    const postOk = Boolean(subRes.ok && (subJson?.success ?? true));

    if (!postOk) {
      webhookSubscribeError = sanitizeGraphApiErrorForClient(
        subJson,
        `Webhook subscription failed (HTTP ${subRes.status})`,
      );
      this.logger.warn(
        sanitizeSecretLogs(
          `WABA ${webhookTargetId} subscribed_apps POST failed: ${webhookSubscribeError}`,
        ),
      );
    } else {
      // Verify actual subscription on Graph API via GET /{MESSAGING_ACCOUNT_ID}/subscribed_apps
      const verifySubRes = await fetch(
        `${this.graphBaseUrl}/${encodeURIComponent(webhookTargetId)}/subscribed_apps`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${businessToken}`,
            Accept: 'application/json',
          },
        },
      ).catch(() => null);
      if (verifySubRes?.ok) {
        const verifySubJson: any = await verifySubRes.json().catch(() => ({}));
        const hasSubscribedApps = Array.isArray(verifySubJson?.data)
          ? verifySubJson.data.length > 0
          : verifySubJson?.success === true;
        appWebhookSubscribed = Boolean(hasSubscribedApps);
        if (!appWebhookSubscribed) {
          webhookSubscribeError =
            'Webhook subscription verification returned empty subscribed_apps list.';
        }
      } else {
        webhookSubscribeError = verifySubRes
          ? `Webhook GET verification failed (HTTP ${verifySubRes.status}).`
          : 'Webhook GET verification request failed.';
      }
    }

    // 5. Mode-specific post-signup step
    let historySyncStatus = 'not_started';
    let contactsSyncStatus = 'not_started';
    let registrationPending = false;
    let pinApplied = false;
    let registrationError: string | null = null;

    const selectedRemoteStatus = String(selectedNumber.status || '').toUpperCase();
    if (!isCoexistenceRequested) {
      // Option B (Cloud API): Skip registration if Coexistence or already CONNECTED; register with PIN if needed
      if (selectedRemoteStatus !== 'CONNECTED' && dto.pin) {
        const regRes = await fetch(
          `${this.graphBaseUrl}/${encodeURIComponent(selectedNumber.id)}/register`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${businessToken}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({ messaging_product: 'whatsapp', pin: dto.pin }),
          },
        );
        const regJson: any = await regRes.json().catch(() => ({}));
        if (!regRes.ok || regJson?.error) {
          registrationError = sanitizeGraphApiErrorForClient(
            regJson,
            `HTTP ${regRes.status}`,
          );
          throw new BadRequestException(
            `Phone number registration failed: ${registrationError}`,
          );
        }
        pinApplied = true;
      } else if (
        ['PENDING', 'DISCONNECTED', 'UNVERIFIED'].includes(selectedRemoteStatus) &&
        !dto.pin
      ) {
        registrationPending = true;
      }
    } else {
      // Option A (Coexistence): NEVER overwrite mobile app via Cloud API /register takeover.
      const syncContactsOk = await this.triggerMetaSmbSync(
        selectedNumber.id,
        businessToken,
        'smb_app_state_sync',
      );
      contactsSyncStatus = syncContactsOk ? 'in_progress' : 'failed';

      if (dto.syncHistory) {
        const syncHistoryOk = await this.triggerMetaSmbSync(
          selectedNumber.id,
          businessToken,
          'history',
        );
        historySyncStatus = syncHistoryOk ? 'in_progress' : 'failed';
      } else {
        historySyncStatus = 'skipped';
      }
    }

    // 6. Encrypt access token and webhook secret using AES-256-GCM
    const encryptedToken = this.crypto.encrypt(businessToken);
    const rawWebhookSecret = randomUUID().replace(/-/g, '');
    const encryptedSecret = this.crypto.encrypt(rawWebhookSecret);

    const resolvedBusinessId =
      parsedSession.businessId ||
      String(wabaInfo?.owner_business_info?.id || '') ||
      'UNKNOWN_PORTFOLIO';
    const billingInspection = await this.inspectMetaBillingAndBusiness(
      wabaInfo,
      resolvedBusinessId,
      businessToken,
    );

    // Prevent another organization from hijacking the same connected WABA/Phone Number ID
    const conflictingWaba = await this.prisma.wabaAccount.findFirst({
      where: {
        wabaId: resolvedWabaId,
        status: 'connected',
        organizationId: { not: BigInt(organizationId) },
      },
    });
    if (conflictingWaba) {
      throw new BadRequestException(
        'This WhatsApp Business Account is already connected to another organization.',
      );
    }

    const remoteNumberIds = remoteNumbers.map((n) => String(n.id)).filter(Boolean);
    if (remoteNumberIds.length > 0) {
      const conflictingNumber = await this.prisma.whatsappNumber.findFirst({
        where: {
          phoneNumberId: { in: remoteNumberIds },
          organizationId: { not: BigInt(organizationId) },
          wabaAccount: { status: 'connected' },
        },
      });
      if (conflictingNumber) {
        throw new BadRequestException(
          'One of the WhatsApp phone numbers on this WABA is already connected to another organization.',
        );
      }
    }

    // Determine honest granular provisioning state (do not declare false CONNECTED on incomplete steps)
    let onboardingStatus: WabaOnboardingStatus = WABA_ONBOARDING_STATUS.CONNECTED;
    if (!appWebhookSubscribed) {
      onboardingStatus = WABA_ONBOARDING_STATUS.WEBHOOK_PENDING;
    } else if (registrationPending) {
      onboardingStatus = WABA_ONBOARDING_STATUS.REGISTRATION_PENDING;
    } else if (billingInspection.metaBillingStatus === 'ACTION_REQUIRED') {
      onboardingStatus = WABA_ONBOARDING_STATUS.PAYMENT_REQUIRED;
    }
    const legacyStatus = mapOnboardingStatusToLegacyStatus(onboardingStatus);
    const provisioningError = webhookSubscribeError || registrationError || null;

    const result = await this.prisma.$transaction(async (tx) => {
      let waba = await tx.wabaAccount.findFirst({
        where: {
          organizationId: BigInt(organizationId),
          OR: [
            { wabaId: resolvedWabaId },
            ...(resolvedMessagingAccountId
              ? [{ messagingAccountId: resolvedMessagingAccountId }]
              : []),
          ],
        },
      });

      const wabaData = {
        businessId: resolvedBusinessId,
        waacId: parsedSession.waacId || null,
        messagingAccountId: resolvedMessagingAccountId,
        onboardingMode: isCoexistenceRequested ? 'COEXISTENCE' : 'CLOUD_API',
        isCoexistence: isCoexistenceRequested,
        accessToken: encryptedToken.ciphertext,
        tokenIv: encryptedToken.iv,
        tokenTag: encryptedToken.authTag,
        tokenKeyVersion: encryptedToken.keyVersion,
        tokenExpiry,
        qualityRating: String(selectedNumber.quality_rating || 'UNKNOWN'),
        status: legacyStatus,
        onboardingStatus,
        embeddedSignupVersion:
          parsedSession.sessionVersion ||
          this.config.get<string>('META_EMBEDDED_SIGNUP_VERSION') ||
          META_EMBEDDED_SIGNUP_VERSION,
        provisioningError,
        lastAttemptId: dto.onboardingAttemptId || null,
        lastVerifiedAt:
          onboardingStatus === WABA_ONBOARDING_STATUS.CONNECTED ? new Date() : null,
        lastTokenErrorAt: null,
        webhookSecret: encryptedSecret.ciphertext,
        webhookSecretIv: encryptedSecret.iv,
        webhookSecretTag: encryptedSecret.authTag,
        webhookSecretKeyVersion: encryptedSecret.keyVersion,
        appWebhookSubscribed,
        subscribedFields,
        coexistenceConsentAt: isCoexistenceRequested ? new Date() : null,
        connectedByUserId: BigInt(userId),
        businessName: billingInspection.businessName,
        metaVerificationStatus: billingInspection.accountReviewStatus,
        metaBillingStatus: billingInspection.metaBillingStatus,
        metaBillingCheckedAt: new Date(),
        metaPrimaryFundingId: billingInspection.metaPrimaryFundingId,
      };

      if (waba) {
        waba = await tx.wabaAccount.update({
          where: { id: waba.id },
          data: wabaData,
        });
      } else {
        waba = await tx.wabaAccount.create({
          data: {
            organizationId: BigInt(organizationId),
            wabaId: resolvedWabaId,
            ...wabaData,
          },
        });
      }

      const savedNumbers: any[] = [];
      for (const num of remoteNumbers) {
        const cleanPhone = String(num.display_phone_number || '').replace(/[^\d+]/g, '');
        const existingNum = await tx.whatsappNumber.findFirst({
          where: {
            organizationId: BigInt(organizationId),
            phoneNumberId: String(num.id),
          },
        });
        const isCoexNum =
          isCoexistenceRequested && String(num.id) === String(selectedNumber.id);
        const throughput = isCoexNum
          ? 20
          : Number(num.throughput?.level === 'HIGH' ? 80 : 80);

        const numData = {
          wabaAccountId: waba.id,
          waacId: parsedSession.waacId || null,
          phoneNumber: cleanPhone || String(num.id),
          displayName: String(num.verified_name || cleanPhone || 'WhatsApp Number'),
          displayNameStatus: String(
            num.name_status || (num.verified_name ? 'APPROVED' : 'UNKNOWN'),
          ).toUpperCase(),
          requestedDisplayName: num.new_display_name
            ? String(num.new_display_name)
            : null,
          verificationStatus: String(
            num.code_verification_status || num.status || 'VERIFIED',
          ).toLowerCase(),
          pinProtected: pinApplied && String(num.id) === String(selectedNumber.id),
          qualityRating: String(num.quality_rating || 'GREEN'),
          coexistenceActive: isCoexNum,
          throughputCapMps: throughput,
          historySyncStatus: isCoexNum ? historySyncStatus : 'not_started',
          contactsSyncStatus: isCoexNum ? contactsSyncStatus : 'not_started',
          lastBizAppSyncAt: isCoexNum ? new Date() : null,
          lastVerifiedAt: appWebhookSubscribed && !registrationPending ? new Date() : null,
          statusUpdatedAt: new Date(),
          messagingLimitTier: num.messaging_limit_tier ? String(num.messaging_limit_tier) : null,
        };

        if (existingNum) {
          savedNumbers.push(
            await tx.whatsappNumber.update({
              where: { id: existingNum.id },
              data: numData,
            }),
          );
        } else {
          savedNumbers.push(
            await tx.whatsappNumber.create({
              data: {
                organizationId: BigInt(organizationId),
                phoneNumberId: String(num.id),
                ...numData,
              },
            }),
          );
        }
      }

      return { waba, numbers: savedNumbers };
    });

    await (this.prisma as any).webhookEvent
      ?.updateMany({
        where: { provider: 'meta_oauth', eventId: codeHash },
        data: { status: 'processed', processedAt: new Date() },
      })
      .catch(() => {});

    const sanitizedWaba = this.sanitizeWaba(result.waba);
    return {
      waba: sanitizedWaba,
      numbers: result.numbers,
      appWebhookSubscribed,
      onboardingStatus,
      registrationPending,
      provisioningError,
      grantedScopes,
      tokenExpiresAt: sanitizedWaba?.tokenExpiry || null,
      tokenExpiresInDays: sanitizedWaba?.tokenExpiresInDays ?? null,
      onboardingMode: isCoexistenceRequested ? 'COEXISTENCE' : 'CLOUD_API',
      isCoexistence: isCoexistenceRequested,
      metaBilling: {
        status: billingInspection.metaBillingStatus,
        label: this.formatBillingLabel(billingInspection.metaBillingStatus),
        primaryFundingId: billingInspection.metaPrimaryFundingId,
        portalUrl: this.buildMetaBillingPortalUrl(resolvedBusinessId),
        checkedAt: new Date().toISOString(),
      },
      directMetaBillingNotice:
        onboardingStatus === WABA_ONBOARDING_STATUS.WEBHOOK_PENDING
          ? 'Authorization succeeded, but webhook verification is pending. Click Verify & Sync to complete webhook activation.'
          : onboardingStatus === WABA_ONBOARDING_STATUS.REGISTRATION_PENDING
            ? 'Number is verified in Meta but awaits 6-digit Cloud API PIN registration before sending messages.'
            : onboardingStatus === WABA_ONBOARDING_STATUS.PAYMENT_REQUIRED
              ? 'WhatsApp account connected, but Meta requires a valid payment method in Meta Business Suite Billing & Payments.'
              : 'Connected successfully. Ensure a default payment method is attached in your Meta Business Suite Billing & Payments so Meta can process messaging charges directly.',
    };
  }

  private async triggerMetaSmbSync(
    phoneNumberId: string,
    accessToken: string,
    syncType: 'history' | 'smb_app_state_sync',
  ): Promise<boolean> {
    try {
      const res = await fetch(
        `${this.graphBaseUrl}/${encodeURIComponent(phoneNumberId)}/smb_app_data`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            sync_type: syncType,
          }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        this.logger.warn(
          `Coexistence smb_app_data (${syncType}) warning for ${phoneNumberId}: ${JSON.stringify(err)}`,
        );
        return false;
      }
      return true;
    } catch (err: any) {
      this.logger.warn(`Coexistence smb_app_data exception (${syncType}): ${err?.message}`);
      return false;
    }
  }

  async syncCoexistenceData(
    organizationId: number,
    wabaAccountDbId: number,
    dto: SyncCoexistenceDto,
  ) {
    const waba = await this.prisma.wabaAccount.findFirst({
      where: {
        id: BigInt(wabaAccountDbId),
        organizationId: BigInt(organizationId),
        status: 'connected',
      },
      include: { numbers: true },
    });
    if (!waba) throw new NotFoundException('Connected WABA account not found');
    if (!waba.isCoexistence) {
      throw new BadRequestException('Coexistence sync is only available for Coexistence WABAs.');
    }
    const token = this.decryptWabaToken(waba);
    const primaryNumber = waba.numbers.find((n) => n.coexistenceActive) || waba.numbers[0];
    if (!primaryNumber) throw new NotFoundException('No phone number found for this WABA');

    const results: Record<string, boolean> = {};
    if (dto.syncType === 'smb_app_state_sync' || dto.syncType === 'both') {
      results.contactsSync = await this.triggerMetaSmbSync(
        primaryNumber.phoneNumberId,
        token,
        'smb_app_state_sync',
      );
    }
    if (dto.syncType === 'history' || dto.syncType === 'both') {
      results.historySync = await this.triggerMetaSmbSync(
        primaryNumber.phoneNumberId,
        token,
        'history',
      );
    }

    await this.prisma.whatsappNumber.update({
      where: { id: primaryNumber.id },
      data: {
        ...(results.contactsSync !== undefined
          ? { contactsSyncStatus: results.contactsSync ? 'in_progress' : 'failed' }
          : {}),
        ...(results.historySync !== undefined
          ? { historySyncStatus: results.historySync ? 'in_progress' : 'failed' }
          : {}),
        lastBizAppSyncAt: new Date(),
      },
    });

    return { success: true, results };
  }

  async registerCloudApiPhone(organizationId: number, numberId: number, pin: string) {
    const number = await this.prisma.whatsappNumber.findFirst({
      where: { id: BigInt(numberId), organizationId: BigInt(organizationId) },
      include: { wabaAccount: true },
    });
    if (!number || !number.wabaAccount) {
      throw new NotFoundException('WhatsApp number not found');
    }
    if (number.coexistenceActive || number.wabaAccount.isCoexistence) {
      throw new BadRequestException(
        'Cannot run Cloud API /register takeover on a Coexistence Business App number.',
      );
    }
    const token = this.decryptWabaToken(number.wabaAccount);
    const res = await fetch(
      `${this.graphBaseUrl}/${encodeURIComponent(number.phoneNumberId)}/register`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
      },
    );
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json?.error) {
      const errMsg = sanitizeGraphApiErrorForClient(json, `HTTP ${res.status}`);
      if (isMetaTokenExpiredOrInvalid(res.status, json)) {
        await this.markTokenReauthorizationRequired(
          organizationId,
          Number(number.wabaAccount.id),
          errMsg,
        );
      }
      throw new BadRequestException(`Meta registration failed: ${errMsg}`);
    }
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.whatsappNumber.update({
        where: { id: number.id },
        data: {
          verificationStatus: 'verified',
          pinProtected: true,
          lastVerifiedAt: now,
          statusUpdatedAt: now,
        },
      });
      const nextStatus: WabaOnboardingStatus = !number.wabaAccount.appWebhookSubscribed
        ? WABA_ONBOARDING_STATUS.WEBHOOK_PENDING
        : number.wabaAccount.metaBillingStatus === 'ACTION_REQUIRED'
          ? WABA_ONBOARDING_STATUS.PAYMENT_REQUIRED
          : WABA_ONBOARDING_STATUS.CONNECTED;
      await tx.wabaAccount.update({
        where: { id: number.wabaAccount.id },
        data: {
          onboardingStatus: nextStatus,
          status: mapOnboardingStatusToLegacyStatus(nextStatus),
          provisioningError: null,
          lastVerifiedAt: now,
        },
      });
    });
    return { success: true, verifiedAt: now.toISOString() };
  }

  /**
   * Resolves decrypted Meta credentials strictly for the given organization.
   * NEVER falls back to global .env credentials or another tenant's WABA.
   */
  async getDecryptedCredentials(
    organizationId: number,
    whatsappNumberId?: number | null,
  ): Promise<TenantMetaCredentials> {
    let number: any = null;

    if (whatsappNumberId) {
      number = await this.prisma.whatsappNumber.findFirst({
        where: {
          id: BigInt(whatsappNumberId),
          organizationId: BigInt(organizationId),
        },
        include: { wabaAccount: true },
      });
      if (!number) {
        throw new NotFoundException('WhatsApp number not found for this organization');
      }
    } else {
      number = await this.prisma.whatsappNumber.findFirst({
        where: {
          organizationId: BigInt(organizationId),
          wabaAccount: { status: 'connected' },
        },
        include: { wabaAccount: true },
        orderBy: { id: 'asc' },
      });
    }

    if (!number || !number.wabaAccount) {
      throw new BadRequestException(
        'No connected WhatsApp Business Account found for your organization. Please complete Meta Embedded Signup first.',
      );
    }

    if (number.wabaAccount.status !== 'connected') {
      const onboardingState = number.wabaAccount.onboardingStatus || number.wabaAccount.status;
      throw new BadRequestException(
        `Your WhatsApp Business Account is currently "${onboardingState}". Reconnect or verify your setup via Embedded Signup v5.`,
      );
    }

    if (
      number.wabaAccount.tokenExpiry &&
      new Date(number.wabaAccount.tokenExpiry).getTime() <= Date.now()
    ) {
      await this.markTokenReauthorizationRequired(
        organizationId,
        Number(number.wabaAccount.id),
        'Meta access token expired.',
      );
      throw new BadRequestException(
        'Your Meta WhatsApp access token has expired. Please reconnect via Meta Embedded Signup.',
      );
    }

    const accessToken = this.decryptWabaToken(number.wabaAccount);
    return {
      organizationId,
      wabaAccountDbId: Number(number.wabaAccount.id),
      whatsappNumberDbId: Number(number.id),
      businessId: number.wabaAccount.businessId,
      wabaId: number.wabaAccount.wabaId,
      messagingAccountId: number.wabaAccount.messagingAccountId || number.wabaAccount.wabaId,
      waacId: number.wabaAccount.waacId,
      phoneNumberId: number.phoneNumberId,
      phoneNumber: number.phoneNumber,
      displayName: number.displayName,
      accessToken,
      isCoexistence: Boolean(number.wabaAccount.isCoexistence),
      coexistenceActive: Boolean(number.coexistenceActive),
      throughputCapMps: number.throughputCapMps || 80,
    };
  }

  async getDecryptedCredentialsForWaba(organizationId: number): Promise<TenantMetaCredentials> {
    return this.getDecryptedCredentials(organizationId);
  }

  private decryptWabaToken(waba: {
    accessToken: string;
    tokenIv?: string | null;
    tokenTag?: string | null;
    tokenKeyVersion?: number | null;
  }): string {
    if (!waba.tokenKeyVersion || !waba.tokenIv || !waba.tokenTag) {
      throw new BadRequestException(
        'Connected WABA does not have a valid encrypted Meta access token. Please reconnect via Official Meta Embedded Signup v5.',
      );
    }
    return this.crypto.decrypt({
      ciphertext: waba.accessToken,
      iv: waba.tokenIv,
      authTag: waba.tokenTag,
      keyVersion: waba.tokenKeyVersion,
    });
  }

  private sanitizeWaba(waba: any) {
    if (!waba) return waba;
    const {
      accessToken: _a,
      tokenIv: _iv,
      tokenTag: _tag,
      tokenKeyVersion: _kv,
      webhookSecret: _ws,
      webhookSecretIv: _wiv,
      webhookSecretTag: _wtag,
      webhookSecretKeyVersion: _wkv,
      ...safe
    } = waba;
    const tokenExpiresInDays = safe.tokenExpiry
      ? Math.max(0, Math.ceil((new Date(safe.tokenExpiry).getTime() - Date.now()) / 86400000))
      : null;
    return {
      ...safe,
      hasEncryptedToken: Boolean(waba.tokenKeyVersion && waba.tokenIv && waba.tokenTag),
      tokenExpiresInDays,
      tokenExpired: Boolean(
        safe.tokenExpiry && new Date(safe.tokenExpiry).getTime() <= Date.now(),
      ),
      onboardingStatus:
        safe.onboardingStatus ||
        (safe.status === 'connected'
          ? WABA_ONBOARDING_STATUS.CONNECTED
          : safe.status === 'reauth_required'
            ? WABA_ONBOARDING_STATUS.REAUTHORIZATION_REQUIRED
            : WABA_ONBOARDING_STATUS.DISCONNECTED),
    };
  }

  async status(organizationId: number) {
    const wabas = await this.prisma.wabaAccount.findMany({
      where: { organizationId: BigInt(organizationId) },
      include: { numbers: true },
      orderBy: { createdAt: 'desc' },
    });
    return wabas.map((w) => this.sanitizeWaba(w));
  }

  async numbers(organizationId: number) {
    const list = await this.prisma.whatsappNumber.findMany({
      where: { organizationId: BigInt(organizationId) },
      include: { wabaAccount: true },
      orderBy: { createdAt: 'desc' },
    });
    return list.map((item) => ({
      ...item,
      wabaAccount: item.wabaAccount ? this.sanitizeWaba(item.wabaAccount) : null,
    }));
  }

  async disconnect(organizationId: number, wabaId: number) {
    const waba = await this.prisma.wabaAccount.findFirst({
      where: { id: BigInt(wabaId), organizationId: BigInt(organizationId) },
    });
    if (!waba) throw new NotFoundException('WABA not found');
    await this.prisma.$transaction(async (tx) => {
      await tx.wabaAccount.update({
        where: { id: waba.id },
        data: {
          status: 'disconnected',
          onboardingStatus: WABA_ONBOARDING_STATUS.DISCONNECTED,
          appWebhookSubscribed: false,
          provisioningError: null,
        },
      });
      await tx.whatsappNumber.updateMany({
        where: { wabaAccountId: waba.id },
        data: { coexistenceActive: false, statusUpdatedAt: new Date() },
      });
    });
    return { success: true };
  }

  async regenerateWebhookSecret(organizationId: number, wabaId: number) {
    const waba = await this.prisma.wabaAccount.findFirst({
      where: { id: BigInt(wabaId), organizationId: BigInt(organizationId) },
    });
    if (!waba) throw new NotFoundException('WABA not found');
    const webhookSecret = randomUUID().replace(/-/g, '');
    const encryptedSecret = this.crypto.encrypt(webhookSecret);
    await this.prisma.wabaAccount.update({
      where: { id: waba.id },
      data: {
        webhookSecret: encryptedSecret.ciphertext,
        webhookSecretIv: encryptedSecret.iv,
        webhookSecretTag: encryptedSecret.authTag,
        webhookSecretKeyVersion: encryptedSecret.keyVersion,
      },
    });
    return { webhookSecret };
  }

  private async fetchWabaMetaInfo(wabaId: string, token: string): Promise<any> {
    const extendedUrl = `${this.graphBaseUrl}/${encodeURIComponent(wabaId)}?fields=id,name,currency,account_review_status,ownership_type,owner_business_info,primary_funding_id,health_status`;
    const basicUrl = `${this.graphBaseUrl}/${encodeURIComponent(wabaId)}?fields=id,name,currency,account_review_status,ownership_type,owner_business_info`;

    const tryFetch = async (url: string) => {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });
      const data: any = await res.json().catch(() => ({}));
      return { res, data };
    };

    const first = await tryFetch(extendedUrl);
    if (first.res.ok && !first.data?.error) {
      return first.data;
    }

    const fallback = await tryFetch(basicUrl);
    if (!fallback.res.ok || fallback.data?.error) {
      throw new BadRequestException(
        `Unable to verify WABA (${wabaId}) with Meta: ${fallback.data?.error?.message || fallback.res.status}`,
      );
    }
    return fallback.data;
  }

  private async inspectMetaBillingAndBusiness(
    wabaInfo: any,
    businessId: string,
    token: string,
  ): Promise<{
    metaBillingStatus: 'CONFIGURED' | 'PENDING_VERIFICATION' | 'ACTION_REQUIRED';
    metaPrimaryFundingId: string | null;
    businessName: string | null;
    accountReviewStatus: string;
  }> {
    const businessName =
      (wabaInfo?.owner_business_info?.name
        ? String(wabaInfo.owner_business_info.name).trim()
        : '') ||
      (wabaInfo?.name ? String(wabaInfo.name).trim() : '') ||
      null;

    const accountReviewStatus = String(
      wabaInfo?.account_review_status || 'UNKNOWN',
    ).toUpperCase();
    const canSendMessage = String(
      wabaInfo?.health_status?.can_send_message || '',
    ).toUpperCase();

    let primaryFundingId: string | null = wabaInfo?.primary_funding_id
      ? String(wabaInfo.primary_funding_id).trim() || null
      : null;

    if (!primaryFundingId && businessId && businessId !== 'UNKNOWN_PORTFOLIO') {
      try {
        const creditRes = await fetch(
          `${this.graphBaseUrl}/${encodeURIComponent(businessId)}/extendedcredits?fields=id,credit_type,legal_entity_name`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/json',
            },
          },
        );
        const creditJson: any = await creditRes.json().catch(() => ({}));
        if (
          creditRes.ok &&
          !creditJson?.error &&
          Array.isArray(creditJson?.data) &&
          creditJson.data.length > 0 &&
          creditJson.data[0]?.id
        ) {
          primaryFundingId = String(creditJson.data[0].id);
        }
      } catch {
        // Non-blocking: missing extendedcredits scope leaves status honest (PENDING_VERIFICATION).
      }
    }

    let metaBillingStatus: 'CONFIGURED' | 'PENDING_VERIFICATION' | 'ACTION_REQUIRED' =
      'PENDING_VERIFICATION';
    if (
      accountReviewStatus === 'REJECTED' ||
      accountReviewStatus === 'DISABLED' ||
      canSendMessage === 'BLOCKED'
    ) {
      metaBillingStatus = 'ACTION_REQUIRED';
    } else if (primaryFundingId) {
      metaBillingStatus = 'CONFIGURED';
    }

    return {
      metaBillingStatus,
      metaPrimaryFundingId: primaryFundingId,
      businessName,
      accountReviewStatus,
    };
  }

  private formatBillingLabel(status?: string | null): string {
    switch (String(status || '').toUpperCase()) {
      case 'CONFIGURED':
        return 'Configured';
      case 'ACTION_REQUIRED':
        return 'Action Required';
      default:
        return 'Pending Verification';
    }
  }

  private buildMetaBillingPortalUrl(businessId?: string | null): string {
    if (businessId && businessId !== 'UNKNOWN_PORTFOLIO') {
      return `https://business.facebook.com/billing_hub/accounts?business_id=${encodeURIComponent(businessId)}`;
    }
    return 'https://business.facebook.com/billing_hub/payment_settings';
  }

  async refreshMetaBillingStatus(organizationId: number, wabaDbId: number) {
    const waba = await this.prisma.wabaAccount.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        ...(wabaDbId > 0 ? { id: BigInt(wabaDbId) } : { status: 'connected' }),
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!waba) {
      throw new NotFoundException('Connected WABA account not found');
    }

    const token = this.decryptWabaToken(waba);
    const wabaInfo = await this.fetchWabaMetaInfo(waba.wabaId, token);
    const inspection = await this.inspectMetaBillingAndBusiness(
      wabaInfo,
      waba.businessId,
      token,
    );

    const checkedAt = new Date();
    await this.prisma.wabaAccount.update({
      where: { id: waba.id },
      data: {
        businessName: inspection.businessName || waba.businessName,
        metaVerificationStatus: inspection.accountReviewStatus,
        metaBillingStatus: inspection.metaBillingStatus,
        metaBillingCheckedAt: checkedAt,
        metaPrimaryFundingId: inspection.metaPrimaryFundingId,
      },
    });

    return {
      wabaDbId: waba.id.toString(),
      wabaId: waba.wabaId,
      status: inspection.metaBillingStatus,
      label: this.formatBillingLabel(inspection.metaBillingStatus),
      primaryFundingId: inspection.metaPrimaryFundingId,
      portalUrl: this.buildMetaBillingPortalUrl(waba.businessId),
      businessName: inspection.businessName || waba.businessName,
      accountReviewStatus: inspection.accountReviewStatus,
      checkedAt: checkedAt.toISOString(),
    };
  }

  async getOnboardingStatus(organizationId: number) {
    const [org, allWabas, subscription] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: BigInt(organizationId) },
        select: {
          id: true,
          name: true,
          status: true,
          onboardingCompleted: true,
          onboardingCompletedAt: true,
        },
      }),
      this.prisma.wabaAccount.findMany({
        where: {
          organizationId: BigInt(organizationId),
          status: { not: 'disconnected' },
        },
        include: { numbers: { orderBy: { createdAt: 'asc' } } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.subscription.findFirst({
        where: { organizationId: BigInt(organizationId) },
        include: { plan: true },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    if (!org) {
      throw new NotFoundException('Organization not found');
    }

    const connectedWabas = allWabas.filter((w) => w.status === 'connected');
    const primaryWaba =
      connectedWabas.find((w) => Array.isArray(w.numbers) && w.numbers.length > 0) ||
      connectedWabas[0] ||
      allWabas[0] ||
      null;
    const primaryNumber = primaryWaba?.numbers?.[0] || null;
    const isConnected = Boolean(
      primaryWaba &&
        primaryNumber &&
        primaryWaba.status === 'connected',
    );
    const onboardingStatus: string =
      primaryWaba?.onboardingStatus ||
      (isConnected
        ? WABA_ONBOARDING_STATUS.CONNECTED
        : WABA_ONBOARDING_STATUS.NOT_CONNECTED);
    const metaBillingStatus = primaryWaba?.metaBillingStatus || 'PENDING_VERIFICATION';
    const connectionType = primaryWaba
      ? primaryWaba.isCoexistence
        ? 'Eligible Coexistence'
        : 'Cloud API'
      : null;

    const statusLabelMap: Record<string, string> = {
      CONNECTED: 'Connected',
      PAYMENT_REQUIRED: 'Connected (Meta Payment Setup Required)',
      WEBHOOK_PENDING: 'Webhook Verification Pending',
      REGISTRATION_PENDING: 'Phone PIN Registration Pending',
      REAUTHORIZATION_REQUIRED: 'Meta Reauthorization Required',
      PROVISIONING: 'Provisioning in Progress',
      AUTHORIZATION_PENDING: 'Authorization Pending',
      CONNECTING: 'Connecting',
      ERROR: 'Connection Error',
      DISCONNECTED: 'Disconnected',
      NOT_CONNECTED: 'Not Connected',
    };

    return {
      organization: {
        id: org.id.toString(),
        name: org.name,
        status: org.status,
        onboardingCompleted: Boolean(org.onboardingCompleted),
        onboardingCompletedAt: org.onboardingCompletedAt,
      },
      whatsapp: {
        connected: isConnected,
        onboardingStatus,
        statusLabel: statusLabelMap[onboardingStatus] || (isConnected ? 'Connected' : 'Not Connected'),
        provisioningError: primaryWaba?.provisioningError || null,
        embeddedSignupVersion: primaryWaba?.embeddedSignupVersion || META_EMBEDDED_SIGNUP_VERSION,
        wabaDbId: primaryWaba ? primaryWaba.id.toString() : null,
        businessName: primaryWaba?.businessName || org.name,
        businessId: primaryWaba?.businessId || null,
        wabaId: primaryWaba?.wabaId || null,
        messagingAccountId: primaryWaba?.messagingAccountId || primaryWaba?.wabaId || null,
        waacId: primaryWaba?.waacId || null,
        phoneNumberId: primaryNumber?.phoneNumberId || null,
        displayPhoneNumber: primaryNumber?.phoneNumber || null,
        verifiedName: primaryNumber?.displayName || null,
        displayNameStatus: primaryNumber?.displayNameStatus || 'UNKNOWN',
        requestedDisplayName: primaryNumber?.requestedDisplayName || null,
        connectionType,
        onboardingMode: primaryWaba?.onboardingMode || null,
        isCoexistence: Boolean(primaryWaba?.isCoexistence),
        qualityRating: primaryNumber?.qualityRating || null,
        appWebhookSubscribed: Boolean(primaryWaba?.appWebhookSubscribed),
        lastVerifiedAt: primaryWaba?.lastVerifiedAt || null,
        tokenExpiry: primaryWaba?.tokenExpiry || null,
        tokenExpiresInDays: primaryWaba?.tokenExpiry
          ? Math.max(
              0,
              Math.ceil(
                (new Date(primaryWaba.tokenExpiry).getTime() - Date.now()) / 86400000,
              ),
            )
          : null,
        reauthorizationRequired:
          onboardingStatus === WABA_ONBOARDING_STATUS.REAUTHORIZATION_REQUIRED,
      },
      metaBilling: {
        status: metaBillingStatus,
        label: this.formatBillingLabel(metaBillingStatus),
        checkedAt: primaryWaba?.metaBillingCheckedAt || null,
        primaryFundingId: primaryWaba?.metaPrimaryFundingId || null,
        portalUrl: this.buildMetaBillingPortalUrl(primaryWaba?.businessId),
        explanation:
          'WhatsApp messaging charges are paid directly to Meta by your business inside Meta Business Suite. WhatsApp Wiz never collects Meta payment cards or deducts per-message fees.',
      },
      subscription: {
        status: subscription?.status || 'none',
        planId: subscription?.plan ? subscription.plan.id.toString() : null,
        planCode: subscription?.plan?.code || null,
        planName: subscription?.plan?.name || null,
        interval: subscription?.plan?.billingInterval || null,
        trialEndsAt: subscription?.trialEndsAt || null,
        currentPeriodEnd: subscription?.currentPeriodEnd || null,
        graceEndsAt: subscription?.graceEndsAt || null,
        isDraftPlan: subscription?.plan ? !subscription.plan.isActive : true,
      },
      readyForDashboard: isConnected,
    };
  }

  /**
   * Mark a tenant's WABA as requiring reauthorization when runtime Meta calls
   * return OAuth code 190 / HTTP 401 or when tokenExpiry has elapsed.
   */
  async markTokenReauthorizationRequired(
    organizationId: number,
    wabaAccountId?: number | null,
    reason?: string,
  ) {
    const cleanReason = sanitizeSecretLogs(
      reason || 'Meta access token is invalid or expired. Please reconnect your WhatsApp account.',
    );
    await this.prisma.wabaAccount
      .updateMany({
        where: {
          organizationId: BigInt(organizationId),
          ...(wabaAccountId ? { id: BigInt(wabaAccountId) } : { status: 'connected' }),
        },
        data: {
          status: 'reauth_required',
          onboardingStatus: WABA_ONBOARDING_STATUS.REAUTHORIZATION_REQUIRED,
          lastTokenErrorAt: new Date(),
          provisioningError: cleanReason,
        },
      })
      .catch(() => {});
  }

  /**
   * Verify and refresh token health, webhook subscription (GET /subscribed_apps),
   * phone number verification/display-name status, and Meta billing without blindly
   * repeating /register on already active or coexistence numbers.
   */
  async verifyAndRefreshConnection(organizationId: number, wabaDbId: number) {
    const waba = await this.prisma.wabaAccount.findFirst({
      where: {
        id: BigInt(wabaDbId),
        organizationId: BigInt(organizationId),
        status: { not: 'disconnected' },
      },
      include: { numbers: true },
    });
    if (!waba) {
      throw new NotFoundException('WABA account not found for this organization');
    }

    const token = this.decryptWabaToken(waba);
    const messagingTarget = waba.messagingAccountId || waba.wabaId;

    // 1. Verify token & fetch latest phone numbers (including display name & quality fields)
    const numberFields =
      'id,display_phone_number,verified_name,name_status,new_display_name,new_name_status,quality_rating,status,platform_type,messaging_limit_tier';
    const numRes = await fetch(
      `${this.graphBaseUrl}/${encodeURIComponent(messagingTarget)}/phone_numbers?fields=${numberFields}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      },
    );
    const numJson: any = await numRes.json().catch(() => ({}));
    if (!numRes.ok || numJson?.error) {
      const errMsg = sanitizeGraphApiErrorForClient(numJson, `HTTP ${numRes.status}`);
      if (isMetaTokenExpiredOrInvalid(numRes.status, numJson)) {
        await this.markTokenReauthorizationRequired(organizationId, Number(waba.id), errMsg);
        return {
          verified: false,
          onboardingStatus: WABA_ONBOARDING_STATUS.REAUTHORIZATION_REQUIRED,
          reauthorizationRequired: true,
          error: 'Meta token expired or revoked. Click Reconnect WhatsApp to reauthorize.',
        };
      }
      throw new BadRequestException(`Meta verification failed: ${errMsg}`);
    }

    // 2. Verify webhook subscription via GET /{messagingAccountId}/subscribed_apps; retry POST if missing
    let appWebhookSubscribed = false;
    const verifySub = async () => {
      const r = await fetch(
        `${this.graphBaseUrl}/${encodeURIComponent(messagingTarget)}/subscribed_apps`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        },
      );
      const j: any = await r.json().catch(() => ({}));
      return Boolean(
        r.ok && (Array.isArray(j?.data) ? j.data.length > 0 : j?.success === true),
      );
    };
    appWebhookSubscribed = await verifySub().catch(() => false);
    if (!appWebhookSubscribed) {
      await fetch(
        `${this.graphBaseUrl}/${encodeURIComponent(messagingTarget)}/subscribed_apps`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
        },
      ).catch(() => null);
      appWebhookSubscribed = await verifySub().catch(() => false);
    }

    // 3. Refresh Meta billing & WABA profile
    const wabaInfo = await this.fetchWabaMetaInfo(messagingTarget, token);
    const billingInspection = await this.inspectMetaBillingAndBusiness(
      wabaInfo,
      waba.businessId,
      token,
    );

    const remoteNumbers: any[] = Array.isArray(numJson?.data) ? numJson.data : [];
    let registrationPending = false;
    const now = new Date();
    for (const rn of remoteNumbers) {
      const remoteStatus = String(rn.status || '').toUpperCase();
      if (
        !waba.isCoexistence &&
        ['PENDING', 'DISCONNECTED', 'UNVERIFIED'].includes(remoteStatus)
      ) {
        registrationPending = true;
      }
      await this.prisma.whatsappNumber.updateMany({
        where: {
          organizationId: BigInt(organizationId),
          wabaAccountId: waba.id,
          phoneNumberId: String(rn.id),
        },
        data: {
          displayName: String(rn.verified_name || rn.display_phone_number || 'WhatsApp Number'),
          displayNameStatus: String(
            rn.name_status || (rn.verified_name ? 'APPROVED' : 'UNKNOWN'),
          ).toUpperCase(),
          requestedDisplayName: rn.new_display_name ? String(rn.new_display_name) : null,
          qualityRating: String(rn.quality_rating || 'GREEN'),
          verificationStatus: String(rn.status || 'verified').toLowerCase(),
          messagingLimitTier: rn.messaging_limit_tier ? String(rn.messaging_limit_tier) : null,
          lastVerifiedAt: now,
          statusUpdatedAt: now,
        },
      });
    }

    let nextOnboardingStatus: WabaOnboardingStatus = WABA_ONBOARDING_STATUS.CONNECTED;
    if (!appWebhookSubscribed) {
      nextOnboardingStatus = WABA_ONBOARDING_STATUS.WEBHOOK_PENDING;
    } else if (registrationPending) {
      nextOnboardingStatus = WABA_ONBOARDING_STATUS.REGISTRATION_PENDING;
    } else if (billingInspection.metaBillingStatus === 'ACTION_REQUIRED') {
      nextOnboardingStatus = WABA_ONBOARDING_STATUS.PAYMENT_REQUIRED;
    }

    const updatedWaba = await this.prisma.wabaAccount.update({
      where: { id: waba.id },
      data: {
        status: mapOnboardingStatusToLegacyStatus(nextOnboardingStatus),
        onboardingStatus: nextOnboardingStatus,
        appWebhookSubscribed,
        provisioningError: !appWebhookSubscribed
          ? 'Webhook subscription could not be verified on Meta.'
          : null,
        businessName: billingInspection.businessName || waba.businessName,
        metaVerificationStatus: billingInspection.accountReviewStatus,
        metaBillingStatus: billingInspection.metaBillingStatus,
        metaBillingCheckedAt: now,
        metaPrimaryFundingId: billingInspection.metaPrimaryFundingId,
        lastVerifiedAt: now,
        lastTokenErrorAt: null,
      },
      include: { numbers: true },
    });

    return {
      verified:
        nextOnboardingStatus === WABA_ONBOARDING_STATUS.CONNECTED ||
        nextOnboardingStatus === WABA_ONBOARDING_STATUS.PAYMENT_REQUIRED,
      onboardingStatus: nextOnboardingStatus,
      appWebhookSubscribed,
      registrationPending,
      waba: this.sanitizeWaba(updatedWaba),
      numbers: updatedWaba.numbers,
    };
  }

  /**
   * Fetch and store display-name review status for a specific tenant phone number
   * according to Meta Graph API without modifying unrelated phone settings.
   */
  async refreshDisplayNameStatus(organizationId: number, numberId: number) {
    const num = await this.prisma.whatsappNumber.findFirst({
      where: {
        id: BigInt(numberId),
        organizationId: BigInt(organizationId),
      },
      include: { wabaAccount: true },
    });
    if (!num || !num.wabaAccount) {
      throw new NotFoundException('WhatsApp phone number not found');
    }

    const token = this.decryptWabaToken(num.wabaAccount);
    const res = await fetch(
      `${this.graphBaseUrl}/${encodeURIComponent(num.phoneNumberId)}?fields=id,display_phone_number,verified_name,name_status,new_display_name,new_name_status,quality_rating,status`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      },
    );
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json?.error) {
      const errMsg = sanitizeGraphApiErrorForClient(json, `HTTP ${res.status}`);
      if (isMetaTokenExpiredOrInvalid(res.status, json)) {
        await this.markTokenReauthorizationRequired(
          organizationId,
          Number(num.wabaAccount.id),
          errMsg,
        );
      }
      throw new BadRequestException(`Failed to refresh display name status: ${errMsg}`);
    }

    const displayNameStatus = String(
      json.new_name_status || json.name_status || (json.verified_name ? 'APPROVED' : 'UNKNOWN'),
    ).toUpperCase();
    const updated = await this.prisma.whatsappNumber.update({
      where: { id: num.id },
      data: {
        displayName: String(json.verified_name || num.displayName),
        displayNameStatus,
        requestedDisplayName: json.new_display_name ? String(json.new_display_name) : null,
        qualityRating: json.quality_rating ? String(json.quality_rating) : num.qualityRating,
        verificationStatus: json.status ? String(json.status).toLowerCase() : num.verificationStatus,
        statusUpdatedAt: new Date(),
        lastVerifiedAt: new Date(),
      },
    });

    const noticeMap: Record<string, string> = {
      APPROVED: 'Verified display name is approved and active on WhatsApp.',
      PENDING_REVIEW: 'Display name review is pending approval from Meta.',
      DECLINED:
        'Display name was declined by Meta. Submit a compliant business display name in Meta WhatsApp Manager.',
      NONE: 'No display name has completed Meta review yet.',
    };

    return {
      number: updated,
      displayNameStatus,
      requestedDisplayName: updated.requestedDisplayName,
      guidance:
        noticeMap[displayNameStatus] ||
        `Current Meta display name status: ${displayNameStatus}.`,
    };
  }

  async completeOnboarding(organizationId: number) {
    const status = await this.getOnboardingStatus(organizationId);
    if (!status.whatsapp.connected) {
      throw new BadRequestException(
        'Connect and verify your WhatsApp Business number before opening the dashboard.',
      );
    }
    if (!status.organization.onboardingCompleted) {
      await this.prisma.organization.update({
        where: { id: BigInt(organizationId) },
        data: {
          onboardingCompleted: true,
          onboardingCompletedAt: new Date(),
        },
      });
    }
    return this.getOnboardingStatus(organizationId);
  }
}
