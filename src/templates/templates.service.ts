import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { WebhookDispatchService } from '../webhooks/webhook-dispatch.service';
import { CreateTemplateDto, UpdateTemplateDto } from './dto/template.dto';
import { MessengerService } from '../messages/messenger.service';
import { WabaService } from '../waba/waba.service';

@Injectable()
export class TemplatesService {
  private lastSyncByOrg = new Map<number, number>();

  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeGateway,
    private webhooks: WebhookDispatchService,
    private messenger: MessengerService,
    private waba: WabaService,
  ) {}

  async syncWithRemote(organizationId: number) {
    try {
      const creds = await this.waba.getDecryptedCredentials(organizationId);
      const remoteRes = await this.messenger.getTemplates(100, creds);
      let remote: any[] = [];
      if (Array.isArray(remoteRes)) {
        remote = remoteRes;
      } else if (Array.isArray(remoteRes?.data)) {
        remote = remoteRes.data;
      } else if (Array.isArray(remoteRes?.data?.data)) {
        remote = remoteRes.data.data;
      } else if (Array.isArray(remoteRes?.templates)) {
        remote = remoteRes.templates;
      }

      if (remote.length === 0) {
        return { success: true, count: 0, total: 0, raw: remoteRes };
      }

      let syncedCount = 0;
      for (const t of remote) {
        let headerText: string | null = null;
        let bodyText = '';
        let footerText: string | null = null;

        if (Array.isArray(t.components)) {
          for (const comp of t.components) {
            if (comp.type === 'HEADER' && comp.text) headerText = comp.text;
            if (comp.type === 'BODY' && comp.text) bodyText = comp.text;
            if (comp.type === 'FOOTER' && comp.text) footerText = comp.text;
          }
        }

        if (!bodyText) bodyText = t.body || t.name;

        const existing = await this.prisma.template.findFirst({
          where: {
            organizationId: BigInt(organizationId),
            name: t.name,
          },
        });

        const status = (t.status || 'APPROVED').toLowerCase();
        const category = (t.category || 'MARKETING').toUpperCase();
        const language = t.language || 'en';

        if (existing) {
          await this.prisma.template.update({
            where: { id: existing.id },
            data: {
              category,
              language,
              status,
              header: headerText,
              body: bodyText,
              footer: footerText,
              metaTemplateId: t.id ? String(t.id) : existing.metaTemplateId,
            },
          });
        } else {
          await this.prisma.template.create({
            data: {
              organizationId: BigInt(organizationId),
              name: t.name,
              category,
              language,
              status,
              header: headerText,
              body: bodyText,
              footer: footerText,
              metaTemplateId: t.id ? String(t.id) : null,
            },
          });
        }
        syncedCount++;
      }
      return { success: true, count: syncedCount, total: remote.length };
    } catch (err: any) {
      return { success: false, error: err.message || 'Failed to sync templates' };
    }
  }

  async list(
    organizationId: number,
    category?: string,
    status?: string,
    search?: string,
  ) {
    // Live sync with remote Meta at most once every 5 seconds per organization
    const now = Date.now();
    const lastSync = this.lastSyncByOrg.get(organizationId) || 0;
    if (now - lastSync > 5000) {
      this.lastSyncByOrg.set(organizationId, now);
      await this.syncWithRemote(organizationId);
    }

    const where: any = { organizationId: BigInt(organizationId) };
    if (category) where.category = category.toUpperCase();
    if (status) where.status = status.toLowerCase();
    if (search) where.name = { contains: search };
    return this.prisma.template.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
    });
  }


  async create(organizationId: number, dto: CreateTemplateDto) {
    if (!dto.body?.trim()) {
      throw new BadRequestException('Template body is required');
    }
    const cleanName = dto.name.toLowerCase().replace(/[^\w]/g, '_');
    const created = await this.prisma.template.create({
      data: {
        organizationId: BigInt(organizationId),
        name: cleanName,
        category: (dto.category || 'UTILITY').toUpperCase(),
        language: dto.language || 'en',
        header: dto.header || null,
        body: dto.body,
        footer: dto.footer || null,
        status: 'draft',
      },
    });

    // Auto submit to Meta API for approval
    try {
      await this.submit(organizationId, Number(created.id));
    } catch (err: any) {
      // Keep template in DB so user can inspect error/rejection details
    }

    return this.findOwned(organizationId, Number(created.id));
  }

  async update(organizationId: number, id: number, dto: UpdateTemplateDto) {
    const template = await this.findOwned(organizationId, id);
    if (!['draft', 'rejected'].includes(template.status)) {
      throw new BadRequestException('Only draft or rejected templates can be edited');
    }
    return this.prisma.template.update({
      where: { id: template.id },
      data: {
        name: dto.name !== undefined ? dto.name.toLowerCase().replace(/[^\w]/g, '_') : undefined,
        category: dto.category ? dto.category.toUpperCase() : undefined,
        language: dto.language !== undefined ? dto.language : undefined,
        header: dto.header !== undefined ? dto.header : undefined,
        body: dto.body !== undefined ? dto.body : undefined,
        footer: dto.footer !== undefined ? dto.footer : undefined,
        status: 'draft',
      },
    });
  }

  async submit(organizationId: number, id: number) {
    const template = await this.findOwned(organizationId, id);
    if (template.status === 'approved') {
      throw new BadRequestException('Template is already approved');
    }

    const creds = await this.waba.getDecryptedCredentials(organizationId);
    const res = await this.messenger.createTemplate(
      {
        name: template.name,
        category: template.category,
        language: template.language || 'en',
        header: template.header,
        body: template.body,
        footer: template.footer,
      },
      creds,
    );

    if (!res.success) {
      const updatedRejected = await this.prisma.template.update({
        where: { id: template.id },
        data: {
          status: 'rejected',
          rejectionReason: res.error || 'Meta template submission failed',
        },
      });
      throw new BadRequestException({
        message: res.error || 'Meta template submission failed',
        data: updatedRejected,
      });
    }

    const metaTemplateId = res.data?.id ? String(res.data.id) : null;
    const status = String(res.data?.status || 'pending').toLowerCase();

    const updated = await this.prisma.template.update({
      where: { id: template.id },
      data: {
        status,
        metaTemplateId,
        rejectionReason: null,
      },
    });

    this.realtime.emitToOrg(organizationId, 'template:status', {
      templateId: Number(template.id),
      status,
    });
    this.webhooks.dispatch(organizationId, 'template.submitted', updated);

    return { success: true, status, data: updated };
  }

  async remove(organizationId: number, id: number) {
    const template = await this.findOwned(organizationId, id);
    await this.prisma.template.delete({ where: { id: template.id } });
    return { success: true };
  }

  async findApprovedForCampaign(organizationId: number, id: number) {
    const template = await this.findOwned(organizationId, id);
    const statusLower = (template.status || 'approved').toLowerCase();
    if (!['approved', 'active', 'pending', 'draft'].includes(statusLower)) {
      throw new BadRequestException(`Template "${template.name}" cannot be used in campaigns`);
    }
    return template;
  }

  private async findOwned(organizationId: number, id: number) {
    const template = await this.prisma.template.findFirst({
      where: { id: BigInt(id), organizationId: BigInt(organizationId) },
    });
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }
}
