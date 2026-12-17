import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { validateSafeUrl } from '../common/ssrf.validator';
import {
  isMetaTokenExpiredOrInvalid,
  META_DEFAULT_GRAPH_VERSION,
  sanitizeSecretLogs,
} from '../waba/embedded-signup-v5.helper';

export interface MetaCredentials {
  accessToken: string;
  wabaId?: string | null;
  messagingAccountId?: string | null;
  waacId?: string | null;
  phoneNumberId?: string | null;
}

export interface MessengerSendResult {
  metaMessageId: string;
  status: 'sent' | 'failed' | 'accepted';
  rawResponse?: any;
  error?: string;
  reauthorizationRequired?: boolean;
}

export type BotButtonType = 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER';

export interface BotButton {
  id?: string;
  type: BotButtonType;
  text: string;
  value?: string;
}

export interface BotHeaderMedia {
  type: 'image' | 'video' | 'document';
  url: string;
  filename?: string;
}

/**
 * Multi-tenant Meta WhatsApp Cloud API client.
 * Every API call requires explicit per-organization MetaCredentials resolved from
 * encrypted WabaAccount records. Global .env WABA tokens are NEVER used as a fallback.
 */
@Injectable()
export class MessengerService {
  private readonly logger = new Logger(MessengerService.name);

  constructor(private config: ConfigService) {}

  private get baseUrl(): string {
    return (
      this.config.get<string>('MESSENGER_API_BASE_URL') ||
      `https://graph.facebook.com/${META_DEFAULT_GRAPH_VERSION}`
    ).replace(/\/+$/, '');
  }

  private get appSecret(): string {
    return (this.config.get<string>('META_APP_SECRET') || '').trim();
  }

  private assertToken(creds?: MetaCredentials): string {
    const token = creds?.accessToken?.trim();
    if (!token) {
      throw new BadRequestException(
        'Organization WhatsApp Business Account access token is missing. Connect your WABA via Meta Embedded Signup.',
      );
    }
    return token;
  }

  private assertPhoneNumberId(creds?: MetaCredentials): string {
    const id = creds?.phoneNumberId?.trim();
    if (!id) {
      throw new BadRequestException(
        'Organization WhatsApp Phone Number ID is missing. Connect a verified number via Meta Embedded Signup.',
      );
    }
    return id;
  }

  private assertWabaId(creds?: MetaCredentials): string {
    const id = (creds?.messagingAccountId || creds?.wabaId || '').trim();
    if (!id) {
      throw new BadRequestException(
        'Organization WhatsApp Business Account (WABA / Messaging Account) ID is missing.',
      );
    }
    return id;
  }

  private getHeaders(
    accessToken: string,
    contentType: string | null = 'application/json',
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
    };
    if (contentType) headers['Content-Type'] = contentType;
    return headers;
  }

  private sanitizePhoneNumber(to: string): string {
    let clean = (to || '').replace(/[^\d]/g, '');
    if (clean.startsWith('0') && clean.length === 11) {
      clean = clean.substring(1);
    }
    if (clean.startsWith('9191') && clean.length === 14) {
      clean = clean.substring(2);
    }
    if (clean.length === 10) {
      clean = `91${clean}`;
    }
    return clean;
  }

  private extractError(responseData: any, status: number): string {
    const e = responseData?.error;
    if (e && typeof e === 'object') {
      const details = e.error_data?.details;
      return sanitizeSecretLogs(
        e.error_user_msg ||
          [e.message, details].filter(Boolean).join(' - ') ||
          JSON.stringify(e),
      );
    }
    if (typeof e === 'string') return sanitizeSecretLogs(e);
    return sanitizeSecretLogs(
      responseData?.message ||
        `Meta API error (HTTP ${status}): ${JSON.stringify(responseData)}`,
    );
  }

  private buildMediaHeader(media: BotHeaderMedia): any {
    if (media.type === 'document') {
      return {
        type: 'document',
        document: {
          link: media.url,
          ...(media.filename ? { filename: media.filename } : {}),
        },
      };
    }
    return {
      type: media.type,
      [media.type]: { link: media.url },
    };
  }

  /**
   * Verify X-Hub-Signature-256 on incoming Meta webhooks (fail-closed).
   */
  verifyWebhookSignature(rawBody: Buffer | string, signatureHeader?: string): boolean {
    if (!this.appSecret || this.appSecret.includes('placeholder') || this.appSecret.includes('your_')) {
      this.logger.warn('META_APP_SECRET not set; rejecting webhook signature (fail-closed).');
      return false;
    }
    if (!rawBody || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
      return false;
    }
    const expected = createHmac('sha256', this.appSecret).update(rawBody).digest('hex');
    const received = signatureHeader.slice('sha256='.length);
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(received, 'hex');
    return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Connectivity & token check for a specific organization's credentials.
   */
  async getStatus(creds?: MetaCredentials): Promise<{
    tokenValid: boolean;
    reauthorizationRequired?: boolean;
    wabaId?: string;
    messagingAccountId?: string;
    phoneNumberId?: string;
    nameStatus?: string;
    qualityRating?: string;
    baseUrl: string;
    error?: string;
  }> {
    if (!creds?.accessToken || !creds?.phoneNumberId) {
      return {
        tokenValid: false,
        baseUrl: this.baseUrl,
        error: 'No connected organization WABA credentials',
      };
    }
    try {
      const res = await fetch(
        `${this.baseUrl}/${encodeURIComponent(creds.phoneNumberId)}?fields=display_phone_number,verified_name,name_status,quality_rating,status`,
        { method: 'GET', headers: this.getHeaders(creds.accessToken) },
      );
      const data: any = await res.json().catch(() => ({}));
      const reauth = !res.ok && isMetaTokenExpiredOrInvalid(res.status, data);
      return {
        tokenValid: res.ok,
        reauthorizationRequired: reauth,
        wabaId: creds.wabaId || undefined,
        messagingAccountId: creds.messagingAccountId || undefined,
        phoneNumberId: creds.phoneNumberId || undefined,
        nameStatus: data?.name_status,
        qualityRating: data?.quality_rating,
        baseUrl: this.baseUrl,
        ...(res.ok ? {} : { error: this.extractError(data, res.status) }),
      };
    } catch (err: any) {
      return {
        tokenValid: false,
        wabaId: creds.wabaId || undefined,
        messagingAccountId: creds.messagingAccountId || undefined,
        phoneNumberId: creds.phoneNumberId || undefined,
        baseUrl: this.baseUrl,
        error: sanitizeSecretLogs(err?.message || 'Status lookup failed'),
      };
    }
  }

  // ==========================================
  // 1. TEMPLATES (Per-Organization WABA)
  // ==========================================

  async getTemplates(limit: number = 1000, creds: MetaCredentials): Promise<any> {
    const token = this.assertToken(creds);
    const targetWabaId = this.assertWabaId(creds);
    const all: any[] = [];
    let after: string | undefined;
    const pageSize = 100;

    try {
      while (all.length < limit) {
        const params = new URLSearchParams({
          limit: String(Math.min(pageSize, limit - all.length)),
          fields: 'id,name,status,category,language,components,rejected_reason',
        });
        if (after) params.set('after', after);

        const res = await fetch(
          `${this.baseUrl}/${encodeURIComponent(targetWabaId)}/message_templates?${params.toString()}`,
          { method: 'GET', headers: this.getHeaders(token) },
        );
        const json: any = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(this.extractError(json, res.status));
        }
        all.push(...(json.data || []));
        after = json?.paging?.cursors?.after;
        if (!json?.paging?.next || !after) break;
      }
      return { data: all };
    } catch (err: any) {
      this.logger.error(`getTemplates error (WABA ${targetWabaId}): ${err.message}`);
      throw err;
    }
  }

  private sampleValues(text: string): string[] {
    const nums = [...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
    const max = nums.length ? Math.max(...nums) : 0;
    return Array.from({ length: max }, (_, i) => `sample${i + 1}`);
  }

  async createTemplate(
    data: {
      name: string;
      category: string;
      language: string;
      header?: string | null;
      body: string;
      footer?: string | null;
      buttons?: any[];
    },
    creds: MetaCredentials,
  ): Promise<{ success: boolean; data?: any; error?: string }> {
    const token = this.assertToken(creds);
    const targetWabaId = this.assertWabaId(creds);

    const cleanName = data.name.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    const components: any[] = [];

    if (data.header && data.header.trim()) {
      const headerText = data.header.trim();
      const headerSamples = this.sampleValues(headerText);
      components.push({
        type: 'HEADER',
        format: 'TEXT',
        text: headerText,
        ...(headerSamples.length ? { example: { header_text: [headerSamples[0]] } } : {}),
      });
    }

    const bodyText = data.body.trim();
    const bodySamples = this.sampleValues(bodyText);
    components.push({
      type: 'BODY',
      text: bodyText,
      ...(bodySamples.length ? { example: { body_text: [bodySamples] } } : {}),
    });

    if (data.footer && data.footer.trim()) {
      components.push({ type: 'FOOTER', text: data.footer.trim() });
    }

    if (data.buttons && data.buttons.length > 0) {
      const formattedBtns = data.buttons.map((b) => {
        if (b.type === 'URL') {
          const isDynamic = typeof b.value === 'string' && b.value.includes('{{');
          return {
            type: 'URL',
            text: b.text,
            url: b.value,
            ...(isDynamic
              ? { example: [String(b.value).replace(/\{\{\d+\}\}/g, 'sample')] }
              : {}),
          };
        } else if (b.type === 'PHONE_NUMBER') {
          return {
            type: 'PHONE_NUMBER',
            text: b.text,
            phone_number: `+${String(b.value).replace(/[^\d]/g, '')}`,
          };
        }
        return { type: 'QUICK_REPLY', text: b.text };
      });
      components.push({ type: 'BUTTONS', buttons: formattedBtns });
    }

    const payload = {
      name: cleanName,
      category: (data.category || 'UTILITY').toUpperCase(),
      language: data.language || 'en',
      components,
    };

    const url = `${this.baseUrl}/${encodeURIComponent(targetWabaId)}/message_templates`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this.getHeaders(token, 'application/json'),
        body: JSON.stringify(payload),
      });
      const responseData: any = await res.json().catch(() => ({}));
      if (!res.ok || responseData?.error) {
        const errorMsg = this.extractError(responseData, res.status);
        this.logger.error(`Meta Template Creation FAILED (${res.status}): ${errorMsg}`);
        return { success: false, error: errorMsg, data: responseData };
      }
      return { success: true, data: responseData };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  // ==========================================
  // 2. SEND APIS (Per-Organization Phone Number & Token)
  // ==========================================

  private async executeSend(
    rawPayload: any,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const token = this.assertToken(creds);
    const phoneNumberId = this.assertPhoneNumberId(creds);
    const payload = {
      messaging_product: 'whatsapp',
      ...(creds.messagingAccountId ? { messaging_account_id: creds.messagingAccountId } : {}),
      ...rawPayload,
    };
    const url = `${this.baseUrl}/${encodeURIComponent(phoneNumberId)}/messages`;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this.getHeaders(token, 'application/json'),
        body: JSON.stringify(payload),
      });
      const responseData: any = await res.json().catch(() => ({}));

      if (!res.ok || responseData?.error) {
        const errorMsg = this.extractError(responseData, res.status);
        const reauth = isMetaTokenExpiredOrInvalid(res.status, responseData);
        this.logger.error(`Meta Send FAILED (${res.status}) via ${phoneNumberId}: ${errorMsg}`);
        return {
          metaMessageId: `wamid.failed.${Date.now()}`,
          status: 'failed',
          error: errorMsg,
          reauthorizationRequired: reauth,
          rawResponse: responseData,
        };
      }

      const messageId =
        responseData?.messages?.[0]?.id || `wamid.${randomUUID().replace(/-/g, '')}`;
      return { metaMessageId: messageId, status: 'sent', rawResponse: responseData };
    } catch (error: any) {
      this.logger.error(`Meta API call exception: ${error.message}`);
      return {
        metaMessageId: `wamid.err.${Date.now()}`,
        status: 'failed',
        error: error.message,
      };
    }
  }

  async sendText(
    to: string,
    text: string | { body?: string; text?: string },
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const cleanTo = this.sanitizePhoneNumber(to);
    let bodyText = '';
    if (typeof text === 'string') {
      bodyText = text;
    } else if (text && typeof text === 'object') {
      bodyText = text.body || text.text || '';
    } else if (text) {
      bodyText = String(text);
    }
    bodyText = bodyText.trim() || 'Hello';

    return this.executeSend(
      {
        recipient_type: 'individual',
        to: cleanTo,
        type: 'text',
        text: { body: bodyText },
      },
      creds,
    );
  }

  async sendImage(
    to: string,
    imageUrl: string,
    caption: string | undefined,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const payload: any = {
      recipient_type: 'individual',
      to: this.sanitizePhoneNumber(to),
      type: 'image',
      image: { link: imageUrl },
    };
    if (caption && caption.trim()) payload.image.caption = caption.trim();
    return this.executeSend(payload, creds);
  }

  async sendVideo(
    to: string,
    videoUrl: string,
    caption: string | undefined,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const payload: any = {
      recipient_type: 'individual',
      to: this.sanitizePhoneNumber(to),
      type: 'video',
      video: { link: videoUrl },
    };
    if (caption && caption.trim()) payload.video.caption = caption.trim();
    return this.executeSend(payload, creds);
  }

  async sendDocument(
    to: string,
    documentUrl: string,
    filename: string | undefined,
    caption: string | undefined,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const payload: any = {
      recipient_type: 'individual',
      to: this.sanitizePhoneNumber(to),
      type: 'document',
      document: { link: documentUrl },
    };
    if (filename && filename.trim()) payload.document.filename = filename.trim();
    if (caption && caption.trim()) payload.document.caption = caption.trim();
    return this.executeSend(payload, creds);
  }

  async sendAudio(
    to: string,
    audioUrl: string,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    return this.executeSend(
      {
        recipient_type: 'individual',
        to: this.sanitizePhoneNumber(to),
        type: 'audio',
        audio: { link: audioUrl },
      },
      creds,
    );
  }

  async sendLocation(
    to: string,
    location: { longitude: number; latitude: number; name?: string; address?: string },
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    return this.executeSend(
      {
        recipient_type: 'individual',
        to: this.sanitizePhoneNumber(to),
        type: 'location',
        location: {
          longitude: location.longitude,
          latitude: location.latitude,
          name: location.name || 'Location',
          address: location.address || '',
        },
      },
      creds,
    );
  }

  async sendTemplate(
    to: string,
    templateName: string,
    languageCode: string = 'en',
    components: any[] = [],
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const payload: any = {
      recipient_type: 'individual',
      to: this.sanitizePhoneNumber(to),
      type: 'template',
      template: {
        name: (templateName || '').trim(),
        language: { code: (languageCode || 'en').trim() },
      },
    };
    if (components && components.length > 0) {
      const finalComponents = [...components];
      const hasButton = finalComponents.some((c: any) => c.type === 'button');
      if (!hasButton && (templateName === 'nextdeal_auth_code' || templateName.includes('auth_code'))) {
        const bodyComp = finalComponents.find((c: any) => c.type === 'body');
        const otpCode = bodyComp?.parameters?.[0]?.text;
        if (otpCode) {
          finalComponents.push({
            type: 'button',
            sub_type: 'url',
            index: '0',
            parameters: [{ type: 'text', text: otpCode }],
          });
        }
      }
      payload.template.components = finalComponents;
    }
    return this.executeSend(payload, creds);
  }

  async sendAuthOtpTemplate(
    to: string,
    otpCode: string,
    templateName: string = 'nextdeal_auth_code',
    languageCode: string = 'en_US',
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const cleanTo = this.sanitizePhoneNumber(to);
    const cleanOtp = String(otpCode || '').trim();
    return this.executeSend(
      {
        recipient_type: 'individual',
        to: cleanTo,
        type: 'template',
        template: {
          name: (templateName || 'nextdeal_auth_code').trim(),
          language: { code: (languageCode || 'en_US').trim() },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: cleanOtp }],
            },
            {
              type: 'button',
              sub_type: 'url',
              index: '0',
              parameters: [{ type: 'text', text: cleanOtp }],
            },
          ],
        },
      },
      creds,
    );
  }

  async sendInteractiveButtons(
    to: string,
    text: string,
    buttons: Array<{ id: string; title: string }>,
    opts: { headerText?: string; headerMedia?: BotHeaderMedia; footerText?: string } | undefined,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const interactive: any = {
      type: 'button',
      body: { text },
      action: {
        buttons: buttons.map((b) => ({
          type: 'reply',
          reply: { id: b.id, title: b.title.slice(0, 20) },
        })),
      },
    };
    if (opts?.headerMedia) {
      interactive.header = this.buildMediaHeader(opts.headerMedia);
    } else if (opts?.headerText) {
      interactive.header = { type: 'text', text: opts.headerText };
    }
    if (opts?.footerText) interactive.footer = { text: opts.footerText };

    return this.executeSend(
      {
        recipient_type: 'individual',
        to: this.sanitizePhoneNumber(to),
        type: 'interactive',
        interactive,
      },
      creds,
    );
  }

  async sendInteractiveCtaUrl(
    to: string,
    bodyText: string,
    displayText: string,
    url: string,
    headerText: string | undefined,
    footerText: string | undefined,
    headerMedia: BotHeaderMedia | undefined,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const interactive: any = {
      type: 'cta_url',
      body: { text: bodyText },
      action: {
        name: 'cta_url',
        parameters: { display_text: displayText, url },
      },
    };
    if (headerMedia) {
      interactive.header = this.buildMediaHeader(headerMedia);
    } else if (headerText) {
      interactive.header = { type: 'text', text: headerText };
    }
    if (footerText) interactive.footer = { text: footerText };

    return this.executeSend(
      {
        recipient_type: 'individual',
        to: this.sanitizePhoneNumber(to),
        type: 'interactive',
        interactive,
      },
      creds,
    );
  }

  async sendInteractiveList(
    to: string,
    bodyText: string,
    buttonText: string,
    sections: Array<{
      title: string;
      rows: Array<{ id: string; title: string; description?: string }>;
    }>,
    headerText: string | undefined,
    footerText: string | undefined,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const interactive: any = {
      type: 'list',
      body: { text: bodyText },
      action: { button: buttonText, sections },
    };
    if (headerText) interactive.header = { type: 'text', text: headerText };
    if (footerText) interactive.footer = { text: footerText };

    return this.executeSend(
      {
        recipient_type: 'individual',
        to: this.sanitizePhoneNumber(to),
        type: 'interactive',
        interactive,
      },
      creds,
    );
  }

  async sendInteractiveAddress(
    to: string,
    bodyText: string,
    country: 'IN' | 'SG',
    customerName: string,
    phoneNumber: string,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    return this.executeSend(
      {
        recipient_type: 'individual',
        to: this.sanitizePhoneNumber(to),
        type: 'interactive',
        interactive: {
          type: 'address_message',
          body: { text: bodyText },
          action: {
            name: 'address_message',
            parameters: {
              country,
              values: {
                name: customerName,
                phone_number: this.sanitizePhoneNumber(phoneNumber),
              },
            },
          },
        },
      },
      creds,
    );
  }

  async sendInteractiveFlow(
    to: string,
    flowData: {
      flowId: string;
      flowCta: string;
      flowToken?: string;
      flowAction?: string;
      screen?: string;
      header?: string;
      body: string;
      footer?: string;
    },
    creds: MetaCredentials,
  ): Promise<MessengerSendResult> {
    const interactive: any = {
      type: 'flow',
      body: { text: flowData.body },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_token: flowData.flowToken || `flow_${Date.now()}`,
          flow_id: flowData.flowId,
          flow_cta: flowData.flowCta,
          flow_action: flowData.flowAction || 'navigate',
          flow_action_payload: { screen: flowData.screen || 'welcome' },
        },
      },
    };
    if (flowData.header) interactive.header = { type: 'text', text: flowData.header };
    if (flowData.footer) interactive.footer = { text: flowData.footer };

    return this.executeSend(
      {
        recipient_type: 'individual',
        to: this.sanitizePhoneNumber(to),
        type: 'interactive',
        interactive,
      },
      creds,
    );
  }

  async sendButtonsMessage(
    to: string,
    bodyText: string,
    buttons: BotButton[],
    opts: { headerText?: string; footerText?: string; headerMedia?: BotHeaderMedia } | undefined,
    creds: MetaCredentials,
  ): Promise<MessengerSendResult & { requiresTemplate?: boolean }> {
    const cleaned = (buttons || [])
      .map((b) => ({
        id: b.id || randomUUID(),
        type: b.type,
        text: (b.text || '').trim(),
        value: (b.value || '').trim(),
      }))
      .filter((b) => b.text)
      .slice(0, 3);

    if (cleaned.length === 0) {
      return this.sendText(to, bodyText, creds);
    }

    const hasPhone = cleaned.some((b) => b.type === 'PHONE_NUMBER');
    const urlButtons = cleaned.filter((b) => b.type === 'URL');
    const quickReplyButtons = cleaned.filter((b) => b.type === 'QUICK_REPLY');
    const typeCount = [hasPhone, urlButtons.length > 0, quickReplyButtons.length > 0].filter(
      Boolean,
    ).length;

    if (hasPhone || typeCount > 1 || urlButtons.length > 1) {
      return {
        metaMessageId: `wamid.skipped.${Date.now()}`,
        status: 'failed',
        error:
          'This button combination requires an approved WhatsApp message template.',
        requiresTemplate: true,
      };
    }

    if (urlButtons.length === 1) {
      const btn = urlButtons[0];
      const rawUrl = (btn.value || '').trim();
      const normalizedUrl = /^https?:\/\//i.test(rawUrl)
        ? rawUrl
        : rawUrl
          ? `https://${rawUrl}`
          : '';
      const displayText = (btn.text || '').trim().slice(0, 20);
      return this.sendInteractiveCtaUrl(
        to,
        bodyText,
        displayText || 'Open Link',
        normalizedUrl,
        opts?.headerText,
        opts?.footerText,
        opts?.headerMedia,
        creds,
      );
    }

    return this.sendInteractiveButtons(
      to,
      bodyText,
      quickReplyButtons.map((b) => ({ id: b.id, title: b.text })),
      {
        headerText: opts?.headerText,
        headerMedia: opts?.headerMedia,
        footerText: opts?.footerText,
      },
      creds,
    );
  }

  // ==========================================
  // 3. MEDIA APIS (Per-Organization)
  // ==========================================

  async uploadMedia(formData: FormData, creds: MetaCredentials): Promise<any> {
    const token = this.assertToken(creds);
    const phoneNumberId = this.assertPhoneNumberId(creds);
    const url = `${this.baseUrl}/${encodeURIComponent(phoneNumberId)}/media`;
    if (!formData.has('messaging_product')) {
      formData.append('messaging_product', 'whatsapp');
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: this.getHeaders(token, null),
      body: formData as any,
    });
    return res.json();
  }

  async getMedia(mediaId: string, creds: MetaCredentials): Promise<any> {
    const token = this.assertToken(creds);
    const url = `${this.baseUrl}/${encodeURIComponent(mediaId)}`;
    const res = await fetch(url, { method: 'GET', headers: this.getHeaders(token) });
    return res.json();
  }

  async downloadMedia(
    mediaId: string,
    creds: MetaCredentials,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const token = this.assertToken(creds);
    const meta = await this.getMedia(mediaId, creds);
    if (!meta?.url) {
      throw new Error(`Media URL not found: ${JSON.stringify(meta)}`);
    }
    const res = await fetch(meta.url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Media download failed (${res.status})`);
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      mimeType: meta.mime_type || res.headers.get('content-type') || 'application/octet-stream',
    };
  }

  // ==========================================
  // 4. WEBHOOK SUBSCRIPTION APIS (Per-Organization)
  // ==========================================

  async getWebhookInfo(creds: MetaCredentials): Promise<any> {
    const token = this.assertToken(creds);
    const targetWabaId = this.assertWabaId(creds);
    const res = await fetch(
      `${this.baseUrl}/${encodeURIComponent(targetWabaId)}/subscribed_apps`,
      { method: 'GET', headers: this.getHeaders(token) },
    );
    return res.json();
  }

  async registerWebhook(creds: MetaCredentials, webhookUrl?: string): Promise<any> {
    if (webhookUrl) {
      validateSafeUrl(webhookUrl);
    }
    const token = this.assertToken(creds);
    const targetWabaId = this.assertWabaId(creds);
    const body: any = {};
    if (webhookUrl) {
      body.override_callback_uri = webhookUrl;
      body.verify_token =
        this.config.get<string>('META_WEBHOOK_VERIFY_TOKEN') ||
        this.config.get<string>('MESSENGER_WEBHOOK_VERIFY_TOKEN') ||
        '';
    }
    const res = await fetch(
      `${this.baseUrl}/${encodeURIComponent(targetWabaId)}/subscribed_apps`,
      {
        method: 'POST',
        headers: this.getHeaders(token, 'application/json'),
        body: JSON.stringify(body),
      },
    );
    const data = await res.json().catch(() => ({}));
    return { success: res.ok, data };
  }

  async deleteWebhook(creds: MetaCredentials): Promise<any> {
    const token = this.assertToken(creds);
    const targetWabaId = this.assertWabaId(creds);
    const res = await fetch(
      `${this.baseUrl}/${encodeURIComponent(targetWabaId)}/subscribed_apps`,
      { method: 'DELETE', headers: this.getHeaders(token) },
    );
    return res.json();
  }

  // ==========================================
  // 5. ANALYTICS & PRICING ANALYTICS (Supported APIs; NO conversation_analytics)
  // ==========================================

  async getPricingAnalytics(
    creds: MetaCredentials,
    startUnix: number,
    endUnix: number,
    granularity: 'HALF_HOUR' | 'DAILY' | 'MONTHLY' = 'DAILY',
  ): Promise<any> {
    const token = this.assertToken(creds);
    const targetWabaId = this.assertWabaId(creds);
    const params = new URLSearchParams({
      start: String(startUnix),
      end: String(endUnix),
      granularity,
      metric_types: JSON.stringify(['VOLUME', 'COST']),
      dimensions: JSON.stringify([
        'PHONE',
        'COUNTRY',
        'PRICING_TYPE',
        'PRICING_CATEGORY',
        'TIER',
      ]),
    });
    const res = await fetch(
      `${this.baseUrl}/${encodeURIComponent(targetWabaId)}/pricing_analytics?${params.toString()}`,
      { method: 'GET', headers: this.getHeaders(token) },
    );
    return res.json();
  }

  async getMessageAnalytics(
    creds: MetaCredentials,
    startUnix: number,
    endUnix: number,
    granularity: 'HALF_HOUR' | 'DAILY' | 'MONTHLY' = 'DAILY',
  ): Promise<any> {
    const token = this.assertToken(creds);
    const targetWabaId = this.assertWabaId(creds);
    const params = new URLSearchParams({
      start: String(startUnix),
      end: String(endUnix),
      granularity,
    });
    const res = await fetch(
      `${this.baseUrl}/${encodeURIComponent(targetWabaId)}/analytics?${params.toString()}`,
      { method: 'GET', headers: this.getHeaders(token) },
    );
    return res.json();
  }
}
