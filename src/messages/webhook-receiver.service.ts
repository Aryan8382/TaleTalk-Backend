import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { WebhookDispatchService } from '../webhooks/webhook-dispatch.service';
import { MetaUsageService } from '../meta-usage/meta-usage.service';
import { BotEngineService } from './bot-engine.service';
import { NextDealBridgeService } from './nextdeal-bridge.service';

export interface ResolvedTenantWebhookContext {
  organizationId: number;
  wabaAccountId: number | null;
  whatsappNumberId: number | null;
  phoneNumberId: string;
}

export function getPhoneVariants(phone: string): string[] {
  const digits = (phone || '').replace(/\D/g, '');
  if (!digits) return [];
  const variants = new Set<string>();
  variants.add(digits);
  variants.add(`+${digits}`);
  if (digits.length === 10) {
    variants.add(`91${digits}`);
    variants.add(`+91${digits}`);
    variants.add(`0${digits}`);
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    const without91 = digits.slice(2);
    variants.add(without91);
    variants.add(`+${without91}`);
    variants.add(`0${without91}`);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    const without0 = digits.slice(1);
    variants.add(without0);
    variants.add(`91${without0}`);
    variants.add(`+91${without0}`);
  }
  return Array.from(variants);
}

@Injectable()
export class WebhookReceiverService {
  private readonly logger = new Logger(WebhookReceiverService.name);

  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeGateway,
    private webhooks: WebhookDispatchService,
    private botEngine: BotEngineService,
    private metaUsage: MetaUsageService,
    @Optional() private nextDealBridge?: NextDealBridgeService,
  ) {}

  async processStatus(
    organizationId: number,
    metaMessageId: string,
    status: string,
    timestamp: Date = new Date(),
    pricing?: {
      billable?: boolean;
      pricing_model?: string;
      type?: string;
      category?: string;
    },
    conversation?: {
      id?: string;
      origin?: { type?: string };
    },
    tenantCtx?: ResolvedTenantWebhookContext,
  ) {
    const message = await this.prisma.message.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        metaMessageId,
      },
      include: {
        conversation: { include: { contact: true } },
      },
    });

    await this.metaUsage
      .recordWebhookStatusUsage({
        organizationId,
        wabaAccountId: tenantCtx?.wabaAccountId || null,
        whatsappNumberId: message?.whatsappNumberId
          ? Number(message.whatsappNumberId)
          : tenantCtx?.whatsappNumberId || null,
        messageId: message ? Number(message.id) : null,
        metaMessageId,
        deliveryStatus: status,
        recipientPhone: message?.conversation?.contact?.mobile || null,
        pricing,
        conversation,
        recordedAt: timestamp,
      })
      .catch((err) => {
        this.logger.warn(
          `Failed to record Meta PMP usage for ${metaMessageId}: ${err.message}`,
        );
      });

    if (!message || message.status === status) return;
    const rank: Record<string, number> = {
      queued: 1,
      accepted: 1,
      sent: 2,
      delivered: 3,
      read: 4,
      failed: 5,
    };
    const currRank = rank[message.status] || 0;
    const nextRank = rank[status] || 0;
    if (currRank > 0 && nextRank > 0 && nextRank < currRank && status !== 'failed') {
      return;
    }

    const data: any = { status };
    if (status === 'sent' && !message.sentAt) data.sentAt = timestamp;
    if (status === 'delivered') data.deliveredAt = timestamp;
    if (status === 'read') data.readAt = timestamp;

    const updated = await this.prisma.message.update({
      where: { id: message.id },
      data,
    });

    this.realtime.emitToOrg(organizationId, 'message:status', {
      conversationId: Number(message.conversationId),
      messageId: Number(message.id),
      status,
    });

    const eventMap: Record<string, string> = {
      delivered: 'message.delivered',
      read: 'message.read',
      failed: 'message.failed',
      sent: 'message.sent',
    };
    if (eventMap[status]) {
      this.webhooks.dispatch(organizationId, eventMap[status], updated);
    }

    await this.updateCampaignCounters(message.id, status);

    if (
      this.nextDealBridge?.isAssetScopedToNextDeal(
        tenantCtx?.phoneNumberId || null,
        organizationId,
      )
    ) {
      this.nextDealBridge
        .forwardEvent('message.status', {
          organizationId,
          phoneNumberId: tenantCtx?.phoneNumberId || null,
          metaMessageId,
          status,
          recipientPhone: message?.conversation?.contact?.mobile || null,
          timestamp: timestamp.toISOString(),
        })
        .catch(() => {});
    }
  }

  private async updateCampaignCounters(messageId: bigint, status: string) {
    const log = await this.prisma.campaignLog.findFirst({
      where: { messageId },
      include: { campaign: true },
    });
    if (!log) return;

    const campaign = log.campaign;
    const data: any = {};
    if (
      status === 'delivered' &&
      ['running', 'completed'].includes(campaign.status)
    ) {
      data.deliveredCount = { increment: 1 };
    }
    if (status === 'read' && ['running', 'completed'].includes(campaign.status)) {
      data.readCount = { increment: 1 };
    }
    if (status === 'failed') {
      data.failedCount = { increment: 1 };
    }
    await this.prisma.campaignLog.update({
      where: { id: log.id },
      data: { status: status === 'failed' ? 'failed' : 'sent' },
    });
    if (Object.keys(data).length > 0) {
      await this.prisma.campaign.update({
        where: { id: campaign.id },
        data,
      });
    }
  }

  async resolveTenantContext(
    phoneNumberId?: string,
    wabaId?: string,
  ): Promise<ResolvedTenantWebhookContext> {
    if (phoneNumberId) {
      const number = await this.prisma.whatsappNumber.findFirst({
        where: { phoneNumberId },
        select: {
          id: true,
          organizationId: true,
          wabaAccountId: true,
          phoneNumberId: true,
        },
      });
      if (number) {
        return {
          organizationId: Number(number.organizationId),
          wabaAccountId: Number(number.wabaAccountId),
          whatsappNumberId: Number(number.id),
          phoneNumberId: number.phoneNumberId,
        };
      }
    }

    if (wabaId) {
      const waba = await this.prisma.wabaAccount.findFirst({
        where: {
          OR: [{ wabaId }, { messagingAccountId: wabaId }, { waacId: wabaId }],
        },
        include: { numbers: { take: 1, orderBy: { id: 'asc' } } },
      });
      if (waba) {
        return {
          organizationId: Number(waba.organizationId),
          wabaAccountId: Number(waba.id),
          whatsappNumberId: waba.numbers?.[0] ? Number(waba.numbers[0].id) : null,
          phoneNumberId: phoneNumberId || waba.numbers?.[0]?.phoneNumberId || '',
        };
      }
    }

    if (!phoneNumberId && !wabaId) {
      throw new BadRequestException(
        'Missing phone_number_id and WABA entry.id in webhook metadata',
      );
    }

    throw new BadRequestException(
      `Unregistered WhatsApp asset in webhook (phone_number_id=${phoneNumberId || 'none'}, waba_id=${wabaId || 'none'})`,
    );
  }

  async resolveOrganizationIdForWhatsappNumber(phoneNumberId: string): Promise<number> {
    if (!phoneNumberId) {
      throw new BadRequestException('Missing phone_number_id in webhook metadata');
    }
    const number = await this.prisma.whatsappNumber.findFirst({
      where: { phoneNumberId },
      select: { organizationId: true },
    });
    if (!number) {
      throw new BadRequestException(`Unregistered WhatsApp phone_number_id: ${phoneNumberId}`);
    }
    return Number(number.organizationId);
  }

  private async upsertContactAndConversation(
    organizationId: number,
    phone: string,
    whatsappNumberIdParam?: string,
    contactName?: string,
  ) {
    let number = whatsappNumberIdParam
      ? await this.prisma.whatsappNumber.findFirst({
          where: {
            organizationId: BigInt(organizationId),
            phoneNumberId: whatsappNumberIdParam,
          },
        })
      : null;

    if (!number) {
      number = await this.prisma.whatsappNumber.findFirst({
        where: { organizationId: BigInt(organizationId) },
        orderBy: { id: 'asc' },
      });
    }

    const variants = getPhoneVariants(phone);
    const digitsOnly = phone.replace(/\D/g, '') || phone;

    let contact = await this.prisma.contact.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        mobile: { in: variants.length ? variants : [digitsOnly] },
      },
    });
    if (!contact) {
      contact = await this.prisma.contact.create({
        data: {
          organizationId: BigInt(organizationId),
          firstName: contactName?.trim() || digitsOnly,
          mobile: digitsOnly,
          source: 'whatsapp',
        },
      });
    }

    let conversation = await this.prisma.conversation.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        contactId: contact.id,
        status: { in: ['open', 'pending'] },
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          organizationId: BigInt(organizationId),
          contactId: contact.id,
          whatsappNumberId: number?.id || null,
          status: 'open',
          priority: 'medium',
          channel: 'whatsapp',
        },
      });
    } else if (conversation.status === 'pending' || conversation.status === 'closed') {
      conversation = await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { status: 'open', closedAt: null },
      });
    }

    return { contact, conversation, number };
  }

  /**
   * Process an incoming customer message (as delivered by Meta / Messenger API).
   * Includes duplicate protection (Requirement 6).
   */
  async processIncomingMessage(params: {
    organizationId: number;
    whatsappNumberId?: string;
    wabaAccountId?: number | null;
    from: string;
    contactName?: string;
    messageType: string;
    text?: string;
    mediaUrl?: string;
    rawMetadata?: Record<string, any>;
    metaMessageId?: string;
    senderOrigin?: string;
    recordedAt?: Date;
  }) {
    const metaMessageId = params.metaMessageId || `wamid.${Date.now()}.incoming`;

    const auditRepo = (this.prisma as any).nextDealRoutingAudit;

    const retryIfNextDealOwned = async (msgRecord: any) => {
      if (!auditRepo || !this.nextDealBridge) return msgRecord;
      const existingAudit = await auditRepo
        .findUnique({
          where: {
            uniq_nd_routing_org_msg: {
              organizationId: BigInt(params.organizationId),
              metaMessageId,
            },
          },
        })
        .catch(() => null);

      if (
        existingAudit &&
        existingAudit.selectedHandler !== 'bot_engine' &&
        (existingAudit.forwardingResult === 'failed' ||
          existingAudit.forwardingResult === 'pending')
      ) {
        const resolvedPhoneId =
          params.whatsappNumberId || existingAudit.phoneNumberId || '';
        const retryRes = await this.nextDealBridge.forwardEvent(
          'message.received',
          {
            organizationId: params.organizationId,
            wabaAccountId:
              params.wabaAccountId ||
              (msgRecord?.whatsappNumber?.wabaAccountId
                ? Number(msgRecord.whatsappNumber.wabaAccountId)
                : null),
            phoneNumberId: resolvedPhoneId,
            from: params.from,
            contactName: params.contactName || null,
            messageType: params.messageType || 'text',
            text: params.text || '',
            mediaUrl: params.mediaUrl || null,
            rawMetadata: params.rawMetadata || {},
            metaMessageId,
            timestamp: (params.recordedAt || new Date()).toISOString(),
          },
          { skipAllowlistCheck: true },
        );
        await auditRepo
          .update({
            where: { id: existingAudit.id },
            data: {
              forwardingResult: retryRes.forwarded ? 'retry_forwarded' : 'failed',
              ...(retryRes.outboundMessageId
                ? { outboundMessageId: retryRes.outboundMessageId }
                : {}),
              ...(retryRes.error ? { decisionReason: retryRes.error } : {}),
            },
          })
          .catch(() => {});
      }
      return msgRecord;
    };

    // Requirement 6: DUPLICATE WEBHOOK PROTECTION + DURABLE OWNERSHIP RETRY
    const existingMessage = await this.prisma.message.findFirst({
      where: {
        organizationId: BigInt(params.organizationId),
        metaMessageId,
      },
      include: { conversation: { include: { contact: true } } },
    });
    if (existingMessage) {
      this.logger.log(`Duplicate webhook detected for metaMessageId ${metaMessageId}. Ignoring.`);
      return retryIfNextDealOwned(existingMessage);
    }

    const { contact, conversation, number } = await this.upsertContactAndConversation(
      params.organizationId,
      params.from,
      params.whatsappNumberId,
      params.contactName,
    );

    const sentAt = params.recordedAt || new Date();
    let message;
    try {
      message = await this.prisma.message.create({
        data: {
          organizationId: BigInt(params.organizationId),
          conversationId: conversation.id,
          whatsappNumberId: number?.id || null,
          senderType: 'customer',
          senderOrigin: params.senderOrigin || 'whatsapp_customer',
          messageType: params.messageType || 'text',
          messageText: params.text || null,
          mediaUrl: params.mediaUrl || null,
          metaMessageId,
          status: 'received',
          sentAt,
        },
        include: { conversation: { include: { contact: true } } },
      });
    } catch (err: any) {
      if (err.code === 'P2002') {
        this.logger.log(
          `Duplicate webhook (race condition) detected for metaMessageId ${metaMessageId}. Ignoring.`,
        );
        const dupMsg = await this.prisma.message.findFirst({
          where: {
            organizationId: BigInt(params.organizationId),
            metaMessageId,
          },
          include: { conversation: { include: { contact: true } } },
        });
        return retryIfNextDealOwned(dupMsg);
      }
      throw err;
    }

    await this.prisma.contact
      .update({
        where: { id: contact.id },
        data: { lastInteraction: sentAt },
      })
      .catch(() => {});

    await this.prisma.conversation
      .update({
        where: { id: conversation.id },
        data: { updatedAt: new Date() },
      })
      .catch(() => {});

    await this.metaUsage
      .recordInboundUsage({
        organizationId: params.organizationId,
        wabaAccountId: number ? Number(number.wabaAccountId) : params.wabaAccountId || null,
        whatsappNumberId: number ? Number(number.id) : null,
        messageId: Number(message.id),
        metaMessageId,
        fromPhone: params.from,
        recordedAt: sentAt,
      })
      .catch(() => {});

    this.realtime.emitToOrg(params.organizationId, 'message:new', message);
    this.webhooks.dispatch(params.organizationId, 'message.received', message);

    const resolvedPhoneNumberId =
      params.whatsappNumberId || number?.phoneNumberId || '';

    const routingDecision = this.nextDealBridge
      ? await this.nextDealBridge.resolveRoutingDecision({
          organizationId: params.organizationId,
          phoneNumberId: resolvedPhoneNumberId,
          from: params.from,
          messageType: params.messageType,
          text: params.text,
          metaMessageId,
        })
      : {
          selectedHandler: 'bot_engine' as const,
          routingDecision: 'no_bridge_configured',
          decisionReason: 'NextDealBridgeService not available',
        };

    // Claim durable routing ownership before executing either handler so retries or
    // concurrent requests can never switch a message between NextDeal and BotEngine.
    let claimedAuditId: bigint | null = null;
    if (auditRepo) {
      try {
        const auditRow = await auditRepo.create({
          data: {
            organizationId: BigInt(params.organizationId),
            metaMessageId,
            senderPhone: String(params.from || ''),
            phoneNumberId: resolvedPhoneNumberId,
            selectedHandler: routingDecision.selectedHandler,
            routingDecision: routingDecision.routingDecision,
            decisionReason: routingDecision.decisionReason || null,
            forwardingResult:
              routingDecision.selectedHandler === 'bot_engine'
                ? 'not_applicable'
                : 'pending',
          },
        });
        claimedAuditId = auditRow?.id ?? null;
      } catch (err: any) {
        if (err?.code === 'P2002') {
          this.logger.log(
            `Concurrent routing claim detected for metaMessageId ${metaMessageId}; respecting original owner.`,
          );
          return retryIfNextDealOwned(message);
        }
        this.logger.warn(
          `Failed creating routing audit for ${metaMessageId}: ${err?.message || err}`,
        );
      }
    }

    if (
      routingDecision.selectedHandler !== 'bot_engine' &&
      this.nextDealBridge
    ) {
      // Forward enriched message payload to NextDeal and bypass WABA BotEngine
      // so the broker never receives duplicate bot replies.
      this.nextDealBridge
        .forwardEvent(
          'message.received',
          {
            organizationId: params.organizationId,
            wabaAccountId: number
              ? Number(number.wabaAccountId)
              : params.wabaAccountId || null,
            phoneNumberId: resolvedPhoneNumberId,
            from: params.from,
            contactName: params.contactName || null,
            messageType: params.messageType || 'text',
            text: params.text || '',
            mediaUrl: params.mediaUrl || null,
            rawMetadata: params.rawMetadata || {},
            metaMessageId,
            routingHandler: routingDecision.selectedHandler,
            routingDecision: routingDecision.routingDecision,
            timestamp: sentAt.toISOString(),
          },
          { skipAllowlistCheck: true },
        )
        .then(async (fwdRes) => {
          if (auditRepo && claimedAuditId !== null) {
            await auditRepo
              .update({
                where: { id: claimedAuditId },
                data: {
                  forwardingResult: fwdRes.forwarded ? 'forwarded' : 'failed',
                  ...(fwdRes.outboundMessageId
                    ? { outboundMessageId: fwdRes.outboundMessageId }
                    : {}),
                  ...(fwdRes.error ? { decisionReason: fwdRes.error } : {}),
                },
              })
              .catch(() => {});
          }
        })
        .catch(async (err) => {
          this.logger.error(
            `NextDeal bridge forward error for ${metaMessageId}: ${err?.message || err}`,
          );
          if (auditRepo && claimedAuditId !== null) {
            await auditRepo
              .update({
                where: { id: claimedAuditId },
                data: {
                  forwardingResult: 'failed',
                  decisionReason: String(err?.message || err),
                },
              })
              .catch(() => {});
          }
        });
    } else {
      // Requirement 7: CHATBOT - Trigger existing Bot Engine asynchronously
      this.botEngine
        .handleIncoming(
          params.organizationId,
          Number(conversation.id),
          params.text || '',
        )
        .catch((err) => {
          this.logger.error(`Error in botEngine.handleIncoming: ${err.message}`);
        });
    }

    return message;
  }

  /**
   * Coexistence: Outbound messages typed on the shop owner's WhatsApp Business App
   * arrive via `smb_message_echoes` webhooks and stay in sync inside the CRM inbox.
   */
  async processBusinessAppEcho(params: {
    organizationId: number;
    whatsappNumberId?: string;
    to: string;
    messageType: string;
    text?: string;
    mediaUrl?: string;
    metaMessageId?: string;
    recordedAt?: Date;
  }) {
    if (!params.to) return null;
    const metaMessageId = params.metaMessageId || `wamid.echo.${Date.now()}`;

    const existing = await this.prisma.message.findFirst({
      where: {
        organizationId: BigInt(params.organizationId),
        metaMessageId,
      },
      include: { conversation: { include: { contact: true } } },
    });
    if (existing) return existing;

    const { conversation, number } = await this.upsertContactAndConversation(
      params.organizationId,
      params.to,
      params.whatsappNumberId,
    );

    const sentAt = params.recordedAt || new Date();
    let message;
    try {
      message = await this.prisma.message.create({
        data: {
          organizationId: BigInt(params.organizationId),
          conversationId: conversation.id,
          whatsappNumberId: number?.id || null,
          senderType: 'business_app',
          senderOrigin: 'whatsapp_business_app',
          messageType: params.messageType || 'text',
          messageText: params.text || null,
          mediaUrl: params.mediaUrl || null,
          metaMessageId,
          status: 'sent',
          sentAt,
        },
        include: { conversation: { include: { contact: true } } },
      });
    } catch (err: any) {
      if (err.code === 'P2002') {
        return this.prisma.message.findFirst({
          where: {
            organizationId: BigInt(params.organizationId),
            metaMessageId,
          },
          include: { conversation: { include: { contact: true } } },
        });
      }
      throw err;
    }

    if (number) {
      await this.prisma.whatsappNumber
        .update({
          where: { id: number.id },
          data: { lastBizAppSyncAt: new Date(), coexistenceActive: true },
        })
        .catch(() => {});
    }

    this.realtime.emitToOrg(params.organizationId, 'message:new', message);
    return message;
  }

  /**
   * Coexistence: `history` webhook chunks sent by Meta after user consents to history backfill.
   */
  async processHistorySync(params: {
    organizationId: number;
    whatsappNumberId?: number | null;
    phoneNumberId?: string;
    value: any;
  }) {
    const histories = Array.isArray(params.value?.history) ? params.value.history : [];
    let importedCount = 0;

    for (const chunk of histories) {
      const threads = Array.isArray(chunk?.threads) ? chunk.threads : [];
      for (const thread of threads) {
        const peerPhone = thread?.id || '';
        const messages = Array.isArray(thread?.messages) ? thread.messages : [];
        if (!peerPhone) continue;

        for (const msg of messages) {
          const isEcho = Boolean(msg?.from === params.phoneNumberId || msg?.to);
          const targetPhone = isEcho ? msg?.to || peerPhone : msg?.from || peerPhone;
          const recordedAt = msg?.timestamp
            ? new Date(Number(msg.timestamp) * 1000)
            : new Date();
          const text =
            msg?.text?.body ||
            msg?.image?.caption ||
            msg?.document?.filename ||
            (msg?.type ? `[${msg.type}]` : '');

          const { conversation, number } = await this.upsertContactAndConversation(
            params.organizationId,
            targetPhone,
            params.phoneNumberId,
          );

          const metaMessageId = msg?.id || `history.${params.organizationId}.${targetPhone}.${recordedAt.getTime()}`;
          await this.prisma.message
            .create({
              data: {
                organizationId: BigInt(params.organizationId),
                conversationId: conversation.id,
                whatsappNumberId: number?.id || null,
                senderType: isEcho ? 'business_app' : 'customer',
                senderOrigin: 'whatsapp_business_app_history',
                messageType: msg?.type || 'text',
                messageText: text || null,
                metaMessageId,
                status: isEcho ? 'sent' : 'received',
                sentAt: recordedAt,
              },
            })
            .then(() => {
              importedCount += 1;
            })
            .catch(() => {});
        }
      }
    }

    if (params.whatsappNumberId) {
      const progress = Number(histories[0]?.metadata?.progress ?? 100);
      await this.prisma.whatsappNumber
        .update({
          where: { id: BigInt(params.whatsappNumberId) },
          data: {
            historySyncStatus: progress >= 100 ? 'completed' : 'in_progress',
            lastBizAppSyncAt: new Date(),
          },
        })
        .catch(() => {});
    }

    return { importedCount };
  }

  /**
   * Coexistence: `smb_app_state_sync` webhook syncs contacts saved on the business mobile app.
   */
  async processSmbAppStateSync(params: {
    organizationId: number;
    whatsappNumberId?: number | null;
    value: any;
  }) {
    const states = Array.isArray(params.value?.state_sync) ? params.value.state_sync : [];
    let syncedContacts = 0;

    for (const item of states) {
      if (item?.type !== 'contact' || !item?.contact?.phone_number) continue;
      const digitsOnly = String(item.contact.phone_number).replace(/\D/g, '');
      if (!digitsOnly) continue;

      const variants = getPhoneVariants(digitsOnly);
      const fullName = String(item.contact.full_name || '').trim();
      const firstName = String(item.contact.first_name || fullName || digitsOnly).trim();

      const existing = await this.prisma.contact.findFirst({
        where: {
          organizationId: BigInt(params.organizationId),
          mobile: { in: variants.length ? variants : [digitsOnly] },
        },
      });

      if (!existing && item.action !== 'remove') {
        await this.prisma.contact
          .create({
            data: {
              organizationId: BigInt(params.organizationId),
              firstName: firstName || digitsOnly,
              mobile: digitsOnly,
              source: 'whatsapp_business_app_sync',
            },
          })
          .then(() => {
            syncedContacts += 1;
          })
          .catch(() => {});
      } else if (existing && firstName && existing.firstName === existing.mobile) {
        await this.prisma.contact
          .update({
            where: { id: existing.id },
            data: { firstName },
          })
          .catch(() => {});
      }
    }

    if (params.whatsappNumberId) {
      await this.prisma.whatsappNumber
        .update({
          where: { id: BigInt(params.whatsappNumberId) },
          data: {
            contactsSyncStatus: 'completed',
            lastBizAppSyncAt: new Date(),
          },
        })
        .catch(() => {});
    }

    return { syncedContacts };
  }

  /**
   * Handles WABA account_update / phone_number_quality_update / phone_number_name_update / Coexistence offboarding webhooks.
   * NOTE: Per Meta documentation, do NOT blindly trigger /register on account_update notifications.
   */
  async processAccountUpdate(params: {
    organizationId: number;
    wabaAccountId?: number | null;
    whatsappNumberId?: number | null;
    field?: string;
    value: any;
  }) {
    const field = String(params.field || '').toLowerCase();
    const event = String(
      params.value?.event || params.value?.decision || (field === 'phone_number_name_update' ? 'NAME_UPDATE' : ''),
    ).toUpperCase();
    const qualityRating =
      params.value?.current_limit ||
      params.value?.quality_score?.score ||
      params.value?.current_quality_rating;

    if (params.wabaAccountId) {
      const wabaUpdate: any = {};
      if (
        event.includes('OFFBOARD') ||
        event === 'PARTNER_REMOVED' ||
        event === 'ACCOUNT_DELETED' ||
        event === 'DISABLED_UPDATE'
      ) {
        wabaUpdate.status = 'disconnected';
        wabaUpdate.onboardingStatus = 'DISCONNECTED';
        wabaUpdate.appWebhookSubscribed = false;
      } else if (event.includes('RESTRICT') || event.includes('BANNED')) {
        wabaUpdate.status = 'restricted';
        wabaUpdate.onboardingStatus = 'ERROR';
        wabaUpdate.provisioningError = `Meta WABA account update: ${event}`;
      }
      if (params.value?.quality_score?.score) {
        wabaUpdate.qualityRating = String(params.value.quality_score.score).slice(0, 30);
      }

      if (Object.keys(wabaUpdate).length > 0) {
        await this.prisma.wabaAccount
          .update({
            where: { id: BigInt(params.wabaAccountId) },
            data: wabaUpdate,
          })
          .catch(() => {});
      }
    }

    if (params.whatsappNumberId) {
      const numUpdate: any = {};
      if (event.includes('OFFBOARD') || event === 'PARTNER_REMOVED') {
        numUpdate.coexistenceActive = false;
      }
      if (params.value?.current_limit) {
        numUpdate.messagingLimitTier = String(params.value.current_limit).slice(0, 50);
      }
      if (typeof qualityRating === 'string' && qualityRating.length <= 30) {
        numUpdate.qualityRating = qualityRating.toUpperCase();
      }
      if (field === 'phone_number_name_update' || params.value?.decision || params.value?.requested_verified_name) {
        const decision = String(params.value?.decision || event || 'PENDING_REVIEW').toUpperCase();
        numUpdate.displayNameStatus = decision;
        if (decision === 'APPROVED' && params.value?.requested_verified_name) {
          numUpdate.displayName = String(params.value.requested_verified_name).slice(0, 150);
          numUpdate.requestedDisplayName = null;
          numUpdate.nameRejectionReason = null;
        } else {
          if (params.value?.requested_verified_name) {
            numUpdate.requestedDisplayName = String(params.value.requested_verified_name).slice(0, 150);
          }
          if (params.value?.rejection_reason) {
            numUpdate.nameRejectionReason = String(params.value.rejection_reason);
          }
        }
      }
      if (Object.keys(numUpdate).length > 0) {
        numUpdate.statusUpdatedAt = new Date();
        await this.prisma.whatsappNumber
          .update({
            where: { id: BigInt(params.whatsappNumberId) },
            data: numUpdate,
          })
          .catch(() => {});
      }
    }

    this.realtime.emitToOrg(params.organizationId, 'waba:status', {
      field,
      event,
      wabaAccountId: params.wabaAccountId,
      whatsappNumberId: params.whatsappNumberId,
    });

    return { handled: true, event, field };
  }

  /**
   * Syncs template approval/rejection status from Meta `message_template_status_update`.
   */
  async processTemplateStatusUpdate(params: { organizationId: number; value: any }) {
    const event = String(params.value?.event || '').toLowerCase();
    const metaTemplateId = params.value?.message_template_id
      ? String(params.value.message_template_id)
      : null;
    const name = params.value?.message_template_name
      ? String(params.value.message_template_name)
      : null;
    const reason = params.value?.reason ? String(params.value.reason) : null;

    if (!event) return { updated: 0 };

    const whereClause: any = { organizationId: BigInt(params.organizationId) };
    if (metaTemplateId && name) {
      whereClause.OR = [{ metaTemplateId }, { name }];
    } else if (metaTemplateId) {
      whereClause.metaTemplateId = metaTemplateId;
    } else if (name) {
      whereClause.name = name;
    } else {
      return { updated: 0 };
    }

    const res = await this.prisma.template
      .updateMany({
        where: whereClause,
        data: {
          status: event,
          ...(reason ? { rejectionReason: reason } : {}),
        },
      })
      .catch(() => ({ count: 0 }));

    return { updated: res.count };
  }
}
