import { createHash } from 'crypto';

export const META_EMBEDDED_SIGNUP_VERSION = 'v5' as const;
export const META_DEFAULT_GRAPH_VERSION = 'v27.0' as const;

export const WABA_ONBOARDING_STATUS = {
  NOT_CONNECTED: 'NOT_CONNECTED',
  CONNECTING: 'CONNECTING',
  AUTHORIZATION_PENDING: 'AUTHORIZATION_PENDING',
  PROVISIONING: 'PROVISIONING',
  WEBHOOK_PENDING: 'WEBHOOK_PENDING',
  REGISTRATION_PENDING: 'REGISTRATION_PENDING',
  PAYMENT_REQUIRED: 'PAYMENT_REQUIRED',
  CONNECTED: 'CONNECTED',
  ERROR: 'ERROR',
  DISCONNECTED: 'DISCONNECTED',
  REAUTHORIZATION_REQUIRED: 'REAUTHORIZATION_REQUIRED',
} as const;

export type WabaOnboardingStatus =
  (typeof WABA_ONBOARDING_STATUS)[keyof typeof WABA_ONBOARDING_STATUS];

export interface ParsedEmbeddedSignupSession {
  wabaId?: string;
  messagingAccountId?: string;
  messagingAccountIds: string[];
  waacId?: string;
  primaryWaacIds: string[];
  businessId?: string;
  phoneNumberId?: string;
  isOnBizApp: boolean;
  finishEvent: string;
  sessionVersion: string;
}

const VALID_TOKEN_SUBCODES_EXPIRED = new Set([460, 463, 467, 490]);

function normalizeIdList(values: any[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (Array.isArray(val)) {
      for (const nested of normalizeIdList(val)) {
        if (!seen.has(nested)) {
          seen.add(nested);
          out.push(nested);
        }
      }
      continue;
    }
    const clean = typeof val === 'string' || typeof val === 'number' ? String(val).trim() : '';
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Backward-compatible Meta Embedded Signup v5 & legacy v3/v4 session parser.
 * Handles both v5 arrays (messaging_account_ids, primary_waac_ids, is_on_biz_app)
 * and legacy scalar fields (waba_id, waba_ids, waac_id) without failing when
 * transitional fields like primary_waac_ids are empty.
 */
export function parseEmbeddedSignupSession(input: {
  wabaId?: string;
  businessId?: string;
  phoneNumberId?: string;
  waacId?: string;
  messagingAccountId?: string;
  messagingAccountIds?: string[];
  primaryWaacIds?: string[];
  isOnBizApp?: boolean;
  finishEvent?: string;
  onboardingMode?: string;
  sessionInfo?: Record<string, any>;
}): ParsedEmbeddedSignupSession {
  const s = input.sessionInfo && typeof input.sessionInfo === 'object' ? input.sessionInfo : {};

  const messagingAccountIds = normalizeIdList([
    input.messagingAccountIds,
    s.messaging_account_ids,
    s.messagingAccountIds,
    input.messagingAccountId,
    s.messaging_account_id,
    input.wabaId,
    s.waba_id,
    s.wabaId,
    s.waba_ids,
  ]);

  const primaryWaacIds = normalizeIdList([
    input.primaryWaacIds,
    s.primary_waac_ids,
    s.primaryWaacIds,
    input.waacId,
    s.waac_id,
    s.waacId,
  ]);

  const primaryMessagingAccountId = messagingAccountIds[0];
  const explicitWabaId =
    [input.wabaId, s.waba_id, s.wabaId, primaryMessagingAccountId]
      .find((v) => typeof v === 'string' && v.trim())
      ?.trim() || undefined;

  const phoneNumberId =
    [input.phoneNumberId, s.phone_number_id, s.phoneNumberId]
      .find((v) => typeof v === 'string' && v.trim())
      ?.trim() || undefined;

  const businessId =
    [input.businessId, s.business_id, s.businessId]
      .find((v) => typeof v === 'string' && v.trim())
      ?.trim() || undefined;

  const finishEventRaw =
    String(input.finishEvent || s.finish_event || '').trim().toUpperCase();

  const explicitBizAppFlag =
    typeof input.isOnBizApp === 'boolean'
      ? input.isOnBizApp
      : typeof s.is_on_biz_app === 'boolean'
        ? s.is_on_biz_app
        : undefined;

  const isOnBizApp =
    explicitBizAppFlag !== undefined
      ? explicitBizAppFlag
      : finishEventRaw === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';

  const finishEvent =
    finishEventRaw ||
    (isOnBizApp ? 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' : 'FINISH');

  return {
    wabaId: explicitWabaId,
    messagingAccountId: primaryMessagingAccountId || explicitWabaId,
    messagingAccountIds,
    waacId: primaryWaacIds[0] || undefined,
    primaryWaacIds,
    businessId,
    phoneNumberId,
    isOnBizApp,
    finishEvent,
    sessionVersion: String(s.version || META_EMBEDDED_SIGNUP_VERSION),
  };
}

export function mapOnboardingStatusToLegacyStatus(
  onboardingStatus: WabaOnboardingStatus,
): string {
  switch (onboardingStatus) {
    case WABA_ONBOARDING_STATUS.CONNECTED:
    case WABA_ONBOARDING_STATUS.PAYMENT_REQUIRED:
      return 'connected';
    case WABA_ONBOARDING_STATUS.REAUTHORIZATION_REQUIRED:
      return 'reauth_required';
    case WABA_ONBOARDING_STATUS.DISCONNECTED:
      return 'disconnected';
    case WABA_ONBOARDING_STATUS.WEBHOOK_PENDING:
      return 'webhook_pending';
    case WABA_ONBOARDING_STATUS.REGISTRATION_PENDING:
      return 'registration_pending';
    case WABA_ONBOARDING_STATUS.ERROR:
      return 'error';
    default:
      return 'provisioning';
  }
}

export function isMetaTokenExpiredOrInvalid(httpStatus: number, payload: any): boolean {
  const err = payload?.error;
  const code = Number(err?.code || 0);
  const subcode = Number(err?.error_subcode || 0);
  const type = String(err?.type || '');
  if (httpStatus === 401) return true;
  if (code === 190) return true;
  if (type === 'OAuthException' && (VALID_TOKEN_SUBCODES_EXPIRED.has(subcode) || code === 102)) {
    return true;
  }
  return false;
}

export function hashOAuthCodeForDedup(code: string): string {
  return createHash('sha256').update(code.trim()).digest('hex');
}

export function sanitizeSecretLogs(input: string): string {
  if (!input) return '';
  return input
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [REDACTED]')
    .replace(/(access_token|client_secret|code|pin)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/EAA[A-Za-z0-9]{12,}/g, '[REDACTED_META_TOKEN]');
}

export function sanitizeGraphApiErrorForClient(
  payloadOrMessage: any,
  fallback = 'Meta WhatsApp API request failed.',
): string {
  let raw = '';
  if (typeof payloadOrMessage === 'string') {
    raw = payloadOrMessage;
  } else if (payloadOrMessage?.error && typeof payloadOrMessage.error === 'object') {
    const e = payloadOrMessage.error;
    raw =
      e.error_user_msg ||
      [e.message, e.error_data?.details].filter(Boolean).join(' - ') ||
      fallback;
  } else if (payloadOrMessage?.message) {
    raw = String(payloadOrMessage.message);
  }
  const clean = sanitizeSecretLogs(raw || fallback).trim();
  return clean.slice(0, 320) || fallback;
}
