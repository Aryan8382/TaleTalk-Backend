import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Inject, Optional, forwardRef } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { MessengerService } from '../messages/messenger.service';
import { WabaService } from '../waba/waba.service';
import { BillingService } from '../billing/billing.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { WebhookDispatchService } from '../webhooks/webhook-dispatch.service';
import { CampaignsService } from './campaigns.service';

@Injectable()
export class CampaignSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CampaignSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private processing = new Set<number>();

  constructor(
    private prisma: PrismaService,
    private messenger: MessengerService,
    private waba: WabaService,
    private realtime: RealtimeGateway,
    private webhooks: WebhookDispatchService,
    @Inject(forwardRef(() => CampaignsService))
    private campaignsService: CampaignsService,
    @Optional() private billing?: BillingService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), 2000);
    this.logger.log('Campaign scheduler started');
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    try {
      await this.startScheduled();
      await this.processRunning();
    } catch (e) {
      this.logger.error(`Scheduler tick error: ${(e as Error).message}`);
    }
  }

  private async startScheduled() {
    const now = new Date();
    const campaigns = await this.prisma.campaign.findMany({
      where: {
        status: 'scheduled',
        scheduledAt: { lte: now },
      },
    });
    for (const campaign of campaigns) {
      if (this.billing) {
        const subAccess = await this.billing.checkAccess(Number(campaign.organizationId));
        if (!subAccess.allowed) {
          this.logger.warn(
            `Scheduled campaign ${campaign.id} skipped: Org #${campaign.organizationId} subscription inactive (${subAccess.status})`,
          );
          continue;
        }
      }
      const contacts = await this.campaignsService.getAudienceContacts(
        Number(campaign.organizationId),
        campaign.audience,
      );
      if (contacts.length === 0) {
        await this.prisma.campaign.update({
          where: { id: campaign.id },
          data: { status: 'completed', completedAt: new Date() },
        });
        continue;
      }
      await this.prisma.campaignLog.createMany({
        data: contacts.map((c) => ({
          campaignId: campaign.id,
          contactId: c.id,
          status: 'pending',
        })),
      });
      await this.prisma.campaign.update({
        where: { id: campaign.id },
        data: {
          status: 'running',
          startedAt: new Date(),
          totalContacts: contacts.length,
        },
      });
      const running = await this.prisma.campaign.findUnique({
        where: { id: campaign.id },
      });
      this.realtime.emitToOrg(Number(campaign.organizationId), 'campaign:updated', running);
      this.webhooks.dispatch(Number(campaign.organizationId), 'campaign.started', running);
    }
  }

  private async processRunning() {
    const campaigns = await this.prisma.campaign.findMany({
      where: { status: 'running' },
      include: { template: true },
    });
    for (const campaign of campaigns) {
      const id = Number(campaign.id);
      if (this.processing.has(id)) continue;
      this.processing.add(id);
      try {
        await this.processCampaign(campaign);
      } catch (e) {
        this.logger.error(`Campaign ${id} processing error: ${(e as Error).message}`);
      } finally {
        this.processing.delete(id);
      }
    }
  }

  private async processCampaign(campaign: any) {
    const orgId = Number(campaign.organizationId);
    if (this.billing) {
      const subAccess = await this.billing.checkAccess(orgId);
      if (!subAccess.allowed) {
        const pausedCampaign = await this.prisma.campaign.update({
          where: { id: campaign.id },
          data: { status: 'paused' },
        });
        this.realtime.emitToOrg(orgId, 'campaign:updated', pausedCampaign);
        this.webhooks.dispatch(orgId, 'campaign.paused', {
          id: Number(campaign.id),
          reason: subAccess.message || 'SaaS subscription expired or suspended',
        });
        this.logger.warn(`Campaign ${campaign.id} paused: subscription ${subAccess.status}`);
        return;
      }
    }
    let creds: any;
    try {
      creds = await this.waba.getDecryptedCredentials(orgId);
    } catch (err: any) {
      const pausedCampaign = await this.prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: 'paused' },
      });
      this.realtime.emitToOrg(orgId, 'campaign:updated', pausedCampaign);
      this.webhooks.dispatch(orgId, 'campaign.paused', {
        id: Number(campaign.id),
        reason: err?.message || 'No connected WhatsApp Business Account',
      });
      this.logger.warn(`Campaign ${campaign.id} paused: ${err?.message}`);
      return;
    }

    // Respect Coexistence throughput cap (20 MPS -> cap per 2s tick)
    const rawBatchSize = Math.max(1, Math.round((campaign.ratePerMinute || 60) / 30));
    const batchSize = creds.coexistenceActive
      ? Math.min(rawBatchSize, Math.max(1, creds.throughputCapMps || 20))
      : rawBatchSize;

    const pendingLogs = await this.prisma.campaignLog.findMany({
      where: { campaignId: campaign.id, status: 'pending' },
      include: { contact: true },
      take: batchSize,
    });

    if (pendingLogs.length === 0) {
      const updated = await this.prisma.campaign.update({
        where: { id: campaign.id },
        data: { status: 'completed', completedAt: new Date() },
      });
      this.realtime.emitToOrg(orgId, 'campaign:updated', updated);
      this.webhooks.dispatch(orgId, 'campaign.completed', updated);
      return;
    }

    for (const log of pendingLogs) {
      const text = this.personalize(campaign.template?.body || '', log.contact);

      // 1. Build template body parameters if template has {{1}}, {{2}} variables
      const components: any[] = [];
      const bodyVars = (campaign.template?.body || '').match(/\{\{(\d+)\}\}/g);
      if (bodyVars && bodyVars.length > 0) {
        const uniqueVars = Array.from(new Set(bodyVars));
        const parameters = uniqueVars.map(() => {
          let val = log.contact.firstName || '';
          if (!val || val.trim() === '') val = log.contact.lastName || '';
          if (!val || val.trim() === '') val = 'Customer';
          return {
            type: 'text',
            text: val.trim(),
          };
        });
        components.push({
          type: 'body',
          parameters,
        });
      }

      // 2. Format phone number
      let targetMobile = (log.contact.mobile || '').replace(/[^\d]/g, '');
      if (targetMobile.startsWith('0') && targetMobile.length === 11) {
        targetMobile = targetMobile.substring(1);
      }
      if (targetMobile.length === 10) {
        targetMobile = `91${targetMobile}`;
      }

      const result = await this.messenger.sendTemplate(
        targetMobile,
        campaign.template?.name || '',
        campaign.template?.language || 'en',
        components,
        creds,
      );

      if (result.status === 'failed') {
        const errorReason = result.error || 'Meta API send failed';
        await this.prisma.campaignLog.update({
          where: { id: log.id },
          data: { status: 'failed', error: errorReason },
        });
        await this.prisma.campaign.update({
          where: { id: campaign.id },
          data: { failedCount: { increment: 1 } },
        });
        this.webhooks.dispatch(orgId, 'message.failed', {
          campaignId: Number(campaign.id),
          contact: targetMobile,
          error: errorReason,
        });
        continue;
      }

      const message = await this.prisma.message.create({
        data: {
          organizationId: campaign.organizationId,
          conversationId: await this.getOrCreateConversation(
            campaign.organizationId,
            log.contact.id,
            BigInt(creds.whatsappNumberDbId),
          ),
          whatsappNumberId: BigInt(creds.whatsappNumberDbId),
          senderType: 'system',
          senderOrigin: 'api',
          messageType: 'template',
          messageText: text,
          metaMessageId: result.metaMessageId,
          status: 'sent',
          sentAt: new Date(),
        },
      });

      await this.prisma.campaignLog.update({
        where: { id: log.id },
        data: { status: 'sent', messageId: message.id },
      });
      await this.prisma.campaign.update({
        where: { id: campaign.id },
        data: { sentCount: { increment: 1 } },
      });
      this.realtime.emitToOrg(orgId, 'message:new', message);
      this.webhooks.dispatch(orgId, 'message.sent', message);
    }
  }

  private async getOrCreateConversation(
    organizationId: bigint,
    contactId: bigint,
    whatsappNumberId?: bigint,
  ) {
    let conversation = await this.prisma.conversation.findFirst({
      where: {
        organizationId,
        contactId,
        status: { in: ['open', 'pending'] },
      },
      orderBy: { updatedAt: 'desc' },
    });
    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          organizationId,
          contactId,
          whatsappNumberId: whatsappNumberId || null,
          status: 'open',
          channel: 'whatsapp',
        },
      });
    }
    return conversation.id;
  }

  private personalize(body: string, contact: any) {
    let text = body || '';
    const values: Record<string, string> = {
      '{{1}}': contact.firstName || '',
      '{{first_name}}': contact.firstName || '',
      '{{last_name}}': contact.lastName || '',
      '{{name}}': `${contact.firstName} ${contact.lastName || ''}`.trim(),
      '{{mobile}}': contact.mobile,
    };
    for (const [key, value] of Object.entries(values)) {
      text = text.split(key).join(value);
    }
    return text;
  }
}
