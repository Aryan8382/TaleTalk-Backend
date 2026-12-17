import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { WebhookReceiverService } from './webhook-receiver.service';
import { MessengerService } from './messenger.service';
import { WabaService } from '../waba/waba.service';
import { Public } from '../common/decorators/public.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { SubscriptionGuard } from '../billing/subscription.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ROLES } from '../common/types';
import { validateSafeUrlAsync } from '../common/ssrf.validator';

@ApiTags('WhatsApp Webhooks')
@Controller('webhooks')
export class WebhookReceiverController {
  private readonly logger = new Logger(WebhookReceiverController.name);

  constructor(
    private receiver: WebhookReceiverService,
    private messenger: MessengerService,
    private waba: WabaService,
    private config: ConfigService,
  ) {}

  /**
   * Meta & Messenger Webhook Verification (GET /webhooks/messenger and GET /webhooks/meta)
   */
  @Public()
  @Get('messenger')
  verifyMessenger(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') verifyToken: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: any,
  ) {
    return this.handleVerify(mode, verifyToken, challenge, res);
  }

  @Public()
  @Get('meta')
  verifyMeta(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') verifyToken: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: any,
  ) {
    return this.handleVerify(mode, verifyToken, challenge, res);
  }

  private handleVerify(
    mode: string,
    verifyToken: string,
    challenge: string,
    res: any,
  ) {
    const expected =
      this.config.get<string>('MESSENGER_WEBHOOK_VERIFY_TOKEN') ||
      this.config.get<string>('META_WEBHOOK_VERIFY_TOKEN');

    if (!expected) {
      this.logger.error('Neither MESSENGER_WEBHOOK_VERIFY_TOKEN nor META_WEBHOOK_VERIFY_TOKEN is configured.');
      res.status(500).send('Webhook verify token unconfigured');
      return;
    }

    if (mode === 'subscribe' && verifyToken === expected) {
      this.logger.log('Webhook verification successful');
      res.status(200).send(challenge);
      return;
    }
    this.logger.warn(`Webhook verification failed. Token received: ${verifyToken}`);
    res.status(403).send('Verification failed');
    return;
  }

  /**
   * Verify Meta HMAC SHA-256 Signature (x-hub-signature-256) - fail closed
   */
  private verifyMetaSignature(rawBody: Buffer | string | undefined, signatureHeader?: string): boolean {
    const appSecret = (this.config.get<string>('META_APP_SECRET') || '').trim();
    if (!appSecret || appSecret.includes('placeholder') || appSecret.includes('your_')) {
      this.logger.error('META_APP_SECRET is not configured in .env. Rejecting Meta webhook (fail-closed).');
      return false;
    }

    if (!rawBody) {
      this.logger.warn('Incoming Meta webhook rejected: missing raw request body.');
      return false;
    }

    if (!signatureHeader) {
      this.logger.warn('Incoming Meta webhook rejected: missing x-hub-signature-256 header.');
      return false;
    }

    const [scheme, signature] = signatureHeader.split('=');
    if (scheme !== 'sha256' || !signature) {
      this.logger.warn(`Incoming Meta webhook rejected: invalid signature scheme (${signatureHeader}).`);
      return false;
    }

    const hmac = crypto.createHmac('sha256', appSecret);
    if (Buffer.isBuffer(rawBody)) {
      hmac.update(rawBody);
    } else {
      hmac.update(rawBody || '', 'utf8');
    }
    const expectedSignature = hmac.digest('hex');

    try {
      const sigBuf = Buffer.from(signature, 'utf8');
      const expBuf = Buffer.from(expectedSignature, 'utf8');
      if (sigBuf.length !== expBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(sigBuf, expBuf);
    } catch {
      return false;
    }
  }

  private extractContent(msg: any): {
    text: string;
    mediaUrl?: string;
    rawMetadata: Record<string, any>;
  } {
    const msgType = msg?.type || 'text';
    let text = msg?.text?.body || '';
    let mediaUrl: string | undefined;
    const rawMetadata: Record<string, any> = { type: msgType };

    if (msgType === 'image') {
      text = msg.image?.caption || 'Image message';
      mediaUrl = msg.image?.link || msg.image?.url || msg.image?.id;
      rawMetadata.mediaId = msg.image?.id || null;
      rawMetadata.mimeType = msg.image?.mime_type || null;
      rawMetadata.caption = msg.image?.caption || null;
      rawMetadata.sha256 = msg.image?.sha256 || null;
    } else if (msgType === 'video') {
      text = msg.video?.caption || 'Video message';
      mediaUrl = msg.video?.link || msg.video?.url || msg.video?.id;
      rawMetadata.mediaId = msg.video?.id || null;
      rawMetadata.mimeType = msg.video?.mime_type || null;
      rawMetadata.caption = msg.video?.caption || null;
      rawMetadata.sha256 = msg.video?.sha256 || null;
    } else if (msgType === 'document') {
      text = msg.document?.caption || msg.document?.filename || 'Document message';
      mediaUrl = msg.document?.link || msg.document?.url || msg.document?.id;
      rawMetadata.mediaId = msg.document?.id || null;
      rawMetadata.mimeType = msg.document?.mime_type || null;
      rawMetadata.filename = msg.document?.filename || null;
      rawMetadata.caption = msg.document?.caption || null;
    } else if (msgType === 'audio') {
      text = 'Audio message';
      mediaUrl = msg.audio?.link || msg.audio?.url || msg.audio?.id;
      rawMetadata.mediaId = msg.audio?.id || null;
      rawMetadata.mimeType = msg.audio?.mime_type || null;
    } else if (msgType === 'interactive') {
      text =
        msg.interactive?.button_reply?.title ||
        msg.interactive?.list_reply?.title ||
        msg.interactive?.nfm_reply?.response_json ||
        'Interactive response';
      rawMetadata.interactiveType = msg.interactive?.type || null;
      rawMetadata.interactiveReply =
        msg.interactive?.button_reply ||
        msg.interactive?.list_reply ||
        msg.interactive?.nfm_reply ||
        null;
    } else if (msgType === 'button') {
      text = msg.button?.text || msg.button?.payload || 'Button reply';
      rawMetadata.buttonPayload = msg.button?.payload || null;
    } else if (msgType === 'location' && msg.location) {
      text = msg.location.name || msg.location.address || 'Location shared';
      rawMetadata.location = msg.location;
    }
    return { text, mediaUrl, rawMetadata };
  }

  /**
   * Meta & Messenger Webhook Events (POST /webhooks/messenger and POST /webhooks/meta)
   */
  @Public()
  @Post('messenger')
  receiveMessenger(
    @Body() payload: any,
    @Headers('x-hub-signature-256') signature: string,
    @Req() req: any,
  ) {
    const rawBody = Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : typeof req.rawBody === 'string'
        ? req.rawBody
        : undefined;
    if (!this.verifyMetaSignature(rawBody, signature)) {
      throw new UnauthorizedException('Invalid Meta webhook signature');
    }
    return this.handleReceive(payload);
  }

  @Public()
  @Post('meta')
  receiveMeta(
    @Body() payload: any,
    @Headers('x-hub-signature-256') signature: string,
    @Req() req: any,
  ) {
    const rawBody = Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : typeof req.rawBody === 'string'
        ? req.rawBody
        : undefined;
    if (!this.verifyMetaSignature(rawBody, signature)) {
      throw new UnauthorizedException('Invalid Meta webhook signature');
    }
    return this.handleReceive(payload);
  }

  private async handleReceive(payload: any) {
    this.logger.debug(`Meta Webhook Event Received (entries=${Array.isArray(payload?.entry) ? payload.entry.length : 1})`);

    if (!payload || typeof payload !== 'object') {
      throw new BadRequestException('Invalid webhook payload');
    }

    const entries = Array.isArray(payload.entry) ? payload.entry : [payload];
    const results: any[] = [];
    const errors: Array<{ phoneNumberId: string; wabaId?: string; error: string }> = [];

    for (const entry of entries) {
      const wabaId = entry?.id ? String(entry.id) : '';
      const changes = Array.isArray(entry?.changes) ? entry.changes : [entry];

      for (const change of changes) {
        const field = String(change?.field || '').toLowerCase();
        const value = change?.value || change || {};
        const phoneNumberId =
          value.metadata?.phone_number_id || value.metadata?.phoneNumberId || '';

        let tenantCtx;
        try {
          tenantCtx = await this.receiver.resolveTenantContext(phoneNumberId, wabaId);
        } catch (err: any) {
          this.logger.error(
            `Skipping webhook change for phone_number_id=${phoneNumberId} waba=${wabaId}: ${err.message}`,
          );
          errors.push({ phoneNumberId, wabaId, error: err.message });
          continue;
        }

        const organizationId = tenantCtx.organizationId;

        try {
          if (field === 'history') {
            results.push(
              await this.receiver.processHistorySync({
                organizationId,
                whatsappNumberId: tenantCtx.whatsappNumberId,
                phoneNumberId: tenantCtx.phoneNumberId,
                value,
              }),
            );
            continue;
          }

          if (field === 'smb_app_state_sync') {
            results.push(
              await this.receiver.processSmbAppStateSync({
                organizationId,
                whatsappNumberId: tenantCtx.whatsappNumberId,
                value,
              }),
            );
            continue;
          }

          if (
            field === 'account_update' ||
            field === 'phone_number_quality_update' ||
            field === 'phone_number_name_update' ||
            field === 'account_alerts'
          ) {
            results.push(
              await this.receiver.processAccountUpdate({
                organizationId,
                wabaAccountId: tenantCtx.wabaAccountId,
                whatsappNumberId: tenantCtx.whatsappNumberId,
                field,
                value,
              }),
            );
            continue;
          }

          if (field === 'message_template_status_update') {
            results.push(
              await this.receiver.processTemplateStatusUpdate({
                organizationId,
                value,
              }),
            );
            continue;
          }

          // Coexistence outbound echoes from WhatsApp Business App
          for (const echo of value.message_echoes || []) {
            const { text, mediaUrl } = this.extractContent(echo);
            const savedEcho = await this.receiver.processBusinessAppEcho({
              organizationId,
              whatsappNumberId: tenantCtx.phoneNumberId || phoneNumberId,
              to: echo.to || '',
              messageType: echo.type || 'text',
              text,
              mediaUrl,
              metaMessageId: echo.id,
              recordedAt: echo.timestamp
                ? new Date(Number(echo.timestamp) * 1000)
                : new Date(),
            });
            if (savedEcho) results.push(savedEcho);
          }

          // Message statuses (sent, delivered, read, failed) + PMP pricing capture
          for (const status of value.statuses || []) {
            const timestamp = status.timestamp
              ? new Date(Number(status.timestamp) * 1000)
              : new Date();
            await this.receiver.processStatus(
              organizationId,
              status.id,
              status.status,
              timestamp,
              status.pricing,
              status.conversation,
              tenantCtx,
            );
          }

          // Incoming WhatsApp customer messages
          const contactMap = new Map<string, string>();
          for (const c of value.contacts || []) {
            const cId = String(c?.wa_id || c?.user_id || '').trim();
            if (cId && c?.profile?.name) {
              contactMap.set(cId.replace(/\D/g, '') || cId, String(c.profile.name));
            }
          }

          for (const msg of value.messages || []) {
            const { text, mediaUrl, rawMetadata } = this.extractContent(msg);
            const rawFrom =
              msg.from ||
              msg.from_user_id ||
              value.contacts?.[0]?.wa_id ||
              value.contacts?.[0]?.user_id ||
              '';
            const cleanFrom = String(rawFrom).replace(/\D/g, '') || String(rawFrom);
            const savedMessage = await this.receiver.processIncomingMessage({
              organizationId,
              whatsappNumberId: tenantCtx.phoneNumberId || phoneNumberId,
              wabaAccountId: tenantCtx.wabaAccountId,
              from: String(rawFrom),
              contactName: contactMap.get(cleanFrom),
              messageType: msg.type || 'text',
              text,
              mediaUrl,
              rawMetadata,
              metaMessageId: msg.id,
              recordedAt: msg.timestamp
                ? new Date(Number(msg.timestamp) * 1000)
                : new Date(),
            });

            results.push(savedMessage);
          }
        } catch (err: any) {
          this.logger.error(
            `Error processing webhook change for phone_number_id=${phoneNumberId}: ${err.message}`,
          );
          errors.push({ phoneNumberId, wabaId, error: err.message });
        }
      }
    }

    return { success: errors.length === 0, resultsCount: results.length, errors };
  }

  /**
   * Simulate Incoming Message (POST /webhooks/messenger/simulate-incoming)
   * Restricted to Org Admin / Super Admin to prevent unauthorized inbound message forgery.
   */
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('messenger/simulate-incoming')
  @Post('meta/simulate-incoming')
  async simulateIncoming(@CurrentUser() user: any, @Body() body: any) {
    if (!body.from) {
      throw new BadRequestException('from is required');
    }
    const phoneNumberId = body.phoneNumberId || '';
    const targetOrgId =
      user.role === ROLES.SUPER_ADMIN && body.organizationId
        ? Number(body.organizationId)
        : Number(user.organizationId);

    const message = await this.receiver.processIncomingMessage({
      organizationId: targetOrgId,
      whatsappNumberId: phoneNumberId || undefined,
      from: body.from,
      messageType: body.type || 'text',
      text: body.text || 'Hello',
      mediaUrl: body.mediaUrl,
      metaMessageId: body.metaMessageId || `wamid.simulated.${Date.now()}`,
    });

    return { success: true, message };
  }

  /**
   * Per-Tenant Webhook Subscription Endpoints
   */
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
  @Roles(ROLES.SUPER_ADMIN)
  @Post('register')
  async registerWebhook(
    @CurrentUser() user: any,
    @Body() body: { url: string; organizationId?: number; whatsappNumberId?: number },
  ) {
    if (!body.url) {
      throw new BadRequestException('url is required');
    }
    const safeUrl = await validateSafeUrlAsync(body.url);
    const targetOrgId = body.organizationId
      ? Number(body.organizationId)
      : Number(user.organizationId);
    const creds = await this.waba.getDecryptedCredentials(targetOrgId, body.whatsappNumberId);
    return this.messenger.registerWebhook(creds, safeUrl);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
  @Roles(ROLES.SUPER_ADMIN)
  @Get('inspect')
  async inspectWebhook(
    @CurrentUser() user: any,
    @Query('organizationId') organizationId?: string,
    @Query('whatsappNumberId') whatsappNumberId?: string,
  ) {
    const targetOrgId = organizationId
      ? Number(organizationId)
      : Number(user.organizationId);
    const creds = await this.waba.getDecryptedCredentials(
      targetOrgId,
      whatsappNumberId ? Number(whatsappNumberId) : undefined,
    );
    return this.messenger.getWebhookInfo(creds);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
  @Roles(ROLES.SUPER_ADMIN)
  @Delete('unregister')
  async unregisterWebhook(
    @CurrentUser() user: any,
    @Query('organizationId') organizationId?: string,
    @Query('whatsappNumberId') whatsappNumberId?: string,
  ) {
    const targetOrgId = organizationId
      ? Number(organizationId)
      : Number(user.organizationId);
    const creds = await this.waba.getDecryptedCredentials(
      targetOrgId,
      whatsappNumberId ? Number(whatsappNumberId) : undefined,
    );
    return this.messenger.deleteWebhook(creds);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('whatsapp/send-otp')
  async sendOtpDirect(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      otp: string;
      templateName?: string;
      languageCode?: string;
      whatsappNumberId?: number;
      organizationId?: number;
    },
  ) {
    if (!body?.to || !body?.otp) {
      throw new BadRequestException('Recipient mobile number (to) and otp are required');
    }
    const targetOrgId =
      user.role === ROLES.SUPER_ADMIN && body.organizationId
        ? Number(body.organizationId)
        : Number(user.organizationId);
    const creds = await this.waba.getDecryptedCredentials(
      targetOrgId,
      body.whatsappNumberId,
    );
    return this.messenger.sendAuthOtpTemplate(
      body.to,
      body.otp,
      body.templateName || 'nextdeal_auth_code',
      body.languageCode || 'en_US',
      creds,
    );
  }
}
