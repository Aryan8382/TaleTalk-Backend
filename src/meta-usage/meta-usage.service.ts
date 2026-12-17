import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { MessengerService } from '../messages/messenger.service';
import { WabaService } from '../waba/waba.service';

export const META_USAGE_DISCLAIMER =
  'These are informational estimates only. WhatsApp messaging charges are billed directly by Meta to your connected WhatsApp Business Account. WhatsApp Wiz does not collect these charges.';

const COUNTRY_PREFIX_MAP: Array<[string, string]> = [
  ['971', 'United Arab Emirates'],
  ['966', 'Saudi Arabia'],
  ['91', 'India'],
  ['44', 'United Kingdom'],
  ['65', 'Singapore'],
  ['61', 'Australia'],
  ['49', 'Germany'],
  ['33', 'France'],
  ['55', 'Brazil'],
  ['52', 'Mexico'],
  ['1', 'North America (US/CA)'],
];

@Injectable()
export class MetaUsageService {
  private readonly logger = new Logger(MetaUsageService.name);

  constructor(
    private prisma: PrismaService,
    private messenger: MessengerService,
    private waba: WabaService,
  ) {}

  extractCountry(phone?: string | null): { code: string; name: string } {
    const digits = (phone || '').replace(/\D/g, '');
    for (const [prefix, name] of COUNTRY_PREFIX_MAP) {
      if (digits.startsWith(prefix)) {
        return { code: prefix, name };
      }
    }
    return { code: 'GLOBAL', name: 'Rest of World' };
  }

  private async resolveRateCard(
    countryCode: string,
    category: string,
    at: Date,
  ) {
    const upperCat = category.toUpperCase();
    const card = await this.prisma.metaRateCard.findFirst({
      where: {
        countryCode,
        category: upperCat,
        effectiveFrom: { lte: at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }],
      },
      orderBy: { effectiveFrom: 'desc' },
    });
    if (card) return card;

    return this.prisma.metaRateCard.findFirst({
      where: {
        countryCode: 'GLOBAL',
        category: upperCat,
        effectiveFrom: { lte: at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: at } }],
      },
      orderBy: { effectiveFrom: 'desc' },
    });
  }

  /**
   * Records Meta PMP webhook pricing/delivery metadata for informational analytics.
   * Never deducts from wallet or generates a WhatsApp Wiz invoice.
   */
  async recordWebhookStatusUsage(params: {
    organizationId: number;
    wabaAccountId?: number | null;
    whatsappNumberId?: number | null;
    messageId?: number | null;
    metaMessageId: string;
    deliveryStatus: string;
    recipientPhone?: string | null;
    pricing?: {
      billable?: boolean;
      pricing_model?: string;
      type?: string;
      category?: string;
    };
    conversation?: {
      id?: string;
      origin?: { type?: string };
    };
    recordedAt?: Date;
  }) {
    if (!params.metaMessageId) return null;

    const statusLower = (params.deliveryStatus || '').toLowerCase();
    // Only record usage analytics for sent/delivered/read status updates
    if (!['sent', 'delivered', 'read'].includes(statusLower)) {
      return null;
    }

    const at = params.recordedAt || new Date();
    const pricing = params.pricing;
    const rawCat = (
      pricing?.category ||
      params.conversation?.origin?.type ||
      'service'
    ).toUpperCase();
    const category = [
      'MARKETING',
      'UTILITY',
      'AUTHENTICATION',
      'SERVICE',
      'REFERRAL_CONVERSION',
    ].includes(rawCat)
      ? rawCat
      : rawCat.includes('MARKETING')
        ? 'MARKETING'
        : rawCat.includes('AUTH')
          ? 'AUTHENTICATION'
          : rawCat.includes('UTIL')
            ? 'UTILITY'
            : 'SERVICE';

    const pricingModel = String(pricing?.pricing_model || 'PMP').toUpperCase();
    const pricingType = String(pricing?.type || 'regular').toLowerCase();
    const isFreeType =
      pricingType === 'free_entry_point' ||
      pricingType === 'free_customer_service' ||
      category === 'REFERRAL_CONVERSION';

    const billable = pricing ? Boolean(pricing.billable) && !isFreeType : false;
    const country = this.extractCountry(params.recipientPhone);

    // Per Meta PMP rules: charge applies upon delivery (not duplicate on both delivered & read)
    let estimatedCostInr = 0;
    let estimatedCostUsd = 0;
    let rateCardId: bigint | null = null;

    // Avoid counting both delivered and read for the same metaMessageId; estimate on first billable 'delivered' (or 'sent' if pricing sent)
    const alreadyPriced = await this.prisma.metaUsageLog.findFirst({
      where: {
        organizationId: BigInt(params.organizationId),
        metaMessageId: params.metaMessageId,
        OR: [{ estimatedCostInr: { gt: 0 } }, { deliveryStatus: 'delivered' }],
      },
    });

    if (billable && !alreadyPriced && (statusLower === 'delivered' || statusLower === 'sent')) {
      const rateCat = category === 'REFERRAL_CONVERSION' ? 'SERVICE' : category;
      const card = await this.resolveRateCard(country.code, rateCat, at);
      if (card) {
        rateCardId = card.id;
        estimatedCostInr = Number(card.rateInr);
        estimatedCostUsd = Number(card.rateUsd);
      }
    }

    // Update Message pricing fields if messageId known
    if (params.messageId && pricing) {
      await this.prisma.message
        .update({
          where: { id: BigInt(params.messageId) },
          data: {
            metaPricingCategory: category.toLowerCase(),
            metaPricingModel: pricingModel,
            metaPricingType: pricingType,
            isBillable: billable,
          },
        })
        .catch(() => {});
    }

    return this.prisma.metaUsageLog.upsert({
      where: {
        organizationId_metaMessageId_deliveryStatus: {
          organizationId: BigInt(params.organizationId),
          metaMessageId: params.metaMessageId,
          deliveryStatus: statusLower,
        },
      },
      create: {
        organizationId: BigInt(params.organizationId),
        wabaAccountId: params.wabaAccountId ? BigInt(params.wabaAccountId) : null,
        whatsappNumberId: params.whatsappNumberId ? BigInt(params.whatsappNumberId) : null,
        messageId: params.messageId ? BigInt(params.messageId) : null,
        metaMessageId: params.metaMessageId,
        direction: 'outbound',
        countryCode: country.code,
        category,
        pricingModel,
        pricingType,
        billable,
        deliveryStatus: statusLower,
        estimatedCostInr,
        estimatedCostUsd,
        rateCardId,
        recordedAt: at,
      },
      update: {
        billable,
        category,
        pricingModel,
        pricingType,
        ...(estimatedCostInr > 0
          ? { estimatedCostInr, estimatedCostUsd, rateCardId }
          : {}),
      },
    });
  }

  async recordInboundUsage(params: {
    organizationId: number;
    wabaAccountId?: number | null;
    whatsappNumberId?: number | null;
    messageId?: number | null;
    metaMessageId: string;
    fromPhone?: string | null;
    recordedAt?: Date;
  }) {
    const country = this.extractCountry(params.fromPhone);
    return this.prisma.metaUsageLog
      .upsert({
        where: {
          organizationId_metaMessageId_deliveryStatus: {
            organizationId: BigInt(params.organizationId),
            metaMessageId: params.metaMessageId,
            deliveryStatus: 'received',
          },
        },
        create: {
          organizationId: BigInt(params.organizationId),
          wabaAccountId: params.wabaAccountId ? BigInt(params.wabaAccountId) : null,
          whatsappNumberId: params.whatsappNumberId ? BigInt(params.whatsappNumberId) : null,
          messageId: params.messageId ? BigInt(params.messageId) : null,
          metaMessageId: params.metaMessageId,
          direction: 'inbound',
          countryCode: country.code,
          category: 'SERVICE',
          pricingModel: 'PMP',
          pricingType: 'free_customer_service',
          billable: false,
          deliveryStatus: 'received',
          estimatedCostInr: 0,
          estimatedCostUsd: 0,
          recordedAt: params.recordedAt || new Date(),
        },
        update: {},
      })
      .catch(() => null);
  }

  async getSummary(
    organizationId: number,
    opts: { from?: string; to?: string } = {},
  ) {
    const orgId = BigInt(organizationId);
    const dateRange: any = {};
    if (opts.from) dateRange.gte = new Date(opts.from);
    if (opts.to) dateRange.lte = new Date(opts.to);

    const msgWhere: any = { organizationId: orgId };
    const logWhere: any = { organizationId: orgId };
    if (opts.from || opts.to) {
      msgWhere.createdAt = dateRange;
      logWhere.recordedAt = dateRange;
    }

    const [messages, usageLogs, rateCards] = await Promise.all([
      this.prisma.message.findMany({
        where: msgWhere,
        select: {
          id: true,
          senderType: true,
          senderOrigin: true,
          status: true,
          messageType: true,
          metaPricingCategory: true,
          metaPricingType: true,
          isBillable: true,
          createdAt: true,
        },
      }),
      this.prisma.metaUsageLog.findMany({
        where: logWhere,
        orderBy: { recordedAt: 'desc' },
      }),
      this.prisma.metaRateCard.findMany({
        orderBy: [{ countryCode: 'asc' }, { category: 'asc' }],
      }),
    ]);

    const outbound = messages.filter((m) => m.senderType !== 'customer');
    const inbound = messages.filter((m) => m.senderType === 'customer');
    const delivered = outbound.filter((m) => m.status === 'delivered' || m.status === 'read');
    const read = outbound.filter((m) => m.status === 'read');
    const failed = outbound.filter((m) => m.status === 'failed');

    // Deduplicate usage logs per metaMessageId (preferring delivered > sent > read for outbound cost)
    const perMessageBest = new Map<string, typeof usageLogs[number]>();
    const rank: Record<string, number> = { delivered: 3, sent: 2, read: 1, received: 0 };
    for (const log of usageLogs) {
      const prev = perMessageBest.get(log.metaMessageId);
      if (
        !prev ||
        Number(log.estimatedCostInr) > Number(prev.estimatedCostInr) ||
        (rank[log.deliveryStatus] || 0) > (rank[prev.deliveryStatus] || 0)
      ) {
        perMessageBest.set(log.metaMessageId, log);
      }
    }

    const categories: Record<
      string,
      { total: number; billable: number; free: number; estimatedCostInr: number; estimatedCostUsd: number }
    > = {
      MARKETING: { total: 0, billable: 0, free: 0, estimatedCostInr: 0, estimatedCostUsd: 0 },
      UTILITY: { total: 0, billable: 0, free: 0, estimatedCostInr: 0, estimatedCostUsd: 0 },
      AUTHENTICATION: { total: 0, billable: 0, free: 0, estimatedCostInr: 0, estimatedCostUsd: 0 },
      SERVICE: { total: 0, billable: 0, free: 0, estimatedCostInr: 0, estimatedCostUsd: 0 },
    };

    const countryMap = new Map<
      string,
      {
        countryCode: string;
        countryName: string;
        totalMessages: number;
        billableMessages: number;
        estimatedCostInr: number;
        estimatedCostUsd: number;
      }
    >();

    const monthlyMap = new Map<
      string,
      {
        month: string;
        outboundMessages: number;
        inboundMessages: number;
        billableMessages: number;
        marketing: number;
        utility: number;
        authentication: number;
        service: number;
        estimatedCostInr: number;
        estimatedCostUsd: number;
      }
    >();

    let freeEntryPointCount = 0;
    let freeCustomerServiceCount = 0;
    let totalEstimatedCostInr = 0;
    let totalEstimatedCostUsd = 0;

    const countryNames = new Map<string, string>();
    for (const rc of rateCards) {
      countryNames.set(rc.countryCode, rc.countryName);
    }

    for (const log of perMessageBest.values()) {
      const monthKey = log.recordedAt.toISOString().slice(0, 7);
      const mBucket = monthlyMap.get(monthKey) || {
        month: monthKey,
        outboundMessages: 0,
        inboundMessages: 0,
        billableMessages: 0,
        marketing: 0,
        utility: 0,
        authentication: 0,
        service: 0,
        estimatedCostInr: 0,
        estimatedCostUsd: 0,
      };

      if (log.direction === 'inbound') {
        mBucket.inboundMessages++;
        monthlyMap.set(monthKey, mBucket);
        continue;
      }

      mBucket.outboundMessages++;
      const catKey =
        log.category === 'MARKETING' ||
        log.category === 'UTILITY' ||
        log.category === 'AUTHENTICATION'
          ? log.category
          : 'SERVICE';
      const inr = Number(log.estimatedCostInr || 0);
      const usd = Number(log.estimatedCostUsd || 0);

      categories[catKey].total++;
      if (log.billable) {
        categories[catKey].billable++;
        mBucket.billableMessages++;
      } else {
        categories[catKey].free++;
      }
      categories[catKey].estimatedCostInr += inr;
      categories[catKey].estimatedCostUsd += usd;

      if (log.pricingType === 'free_entry_point') freeEntryPointCount++;
      if (log.pricingType === 'free_customer_service') freeCustomerServiceCount++;

      if (catKey === 'MARKETING') mBucket.marketing++;
      else if (catKey === 'UTILITY') mBucket.utility++;
      else if (catKey === 'AUTHENTICATION') mBucket.authentication++;
      else mBucket.service++;

      mBucket.estimatedCostInr += inr;
      mBucket.estimatedCostUsd += usd;
      monthlyMap.set(monthKey, mBucket);

      const cRow = countryMap.get(log.countryCode) || {
        countryCode: log.countryCode,
        countryName: countryNames.get(log.countryCode) || log.countryCode,
        totalMessages: 0,
        billableMessages: 0,
        estimatedCostInr: 0,
        estimatedCostUsd: 0,
      };
      cRow.totalMessages++;
      if (log.billable) cRow.billableMessages++;
      cRow.estimatedCostInr += inr;
      cRow.estimatedCostUsd += usd;
      countryMap.set(log.countryCode, cRow);

      totalEstimatedCostInr += inr;
      totalEstimatedCostUsd += usd;
    }

    return {
      disclaimer: META_USAGE_DISCLAIMER,
      totals: {
        sent: outbound.length,
        received: inbound.length,
        delivered: delivered.length,
        read: read.length,
        failed: failed.length,
        businessAppEchoes: outbound.filter((m) => m.senderOrigin === 'whatsapp_business_app').length,
        estimatedCostInr: Number(totalEstimatedCostInr.toFixed(2)),
        estimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(4)),
      },
      freeWindows: {
        freeCustomerServiceCount,
        freeEntryPointCount,
        inboundFreeCount: inbound.length,
        monthlyFreeServiceAllowancePerNumber: 1000,
      },
      byCategory: Object.fromEntries(
        Object.entries(categories).map(([k, v]) => [
          k,
          {
            ...v,
            estimatedCostInr: Number(v.estimatedCostInr.toFixed(2)),
            estimatedCostUsd: Number(v.estimatedCostUsd.toFixed(4)),
          },
        ]),
      ),
      byCountry: Array.from(countryMap.values()).map((c) => ({
        ...c,
        estimatedCostInr: Number(c.estimatedCostInr.toFixed(2)),
        estimatedCostUsd: Number(c.estimatedCostUsd.toFixed(4)),
      })),
      monthlyReports: Array.from(monthlyMap.values())
        .sort((a, b) => b.month.localeCompare(a.month))
        .map((m) => ({
          ...m,
          estimatedCostInr: Number(m.estimatedCostInr.toFixed(2)),
          estimatedCostUsd: Number(m.estimatedCostUsd.toFixed(4)),
        })),
    };
  }

  async syncOfficialGraphAnalytics(organizationId: number, days = 30) {
    const creds = await this.waba.getDecryptedCredentials(organizationId);
    const endUnix = Math.floor(Date.now() / 1000);
    const startUnix = endUnix - days * 86400;
    const [pricingAnalytics, messageAnalytics] = await Promise.all([
      this.messenger.getPricingAnalytics(creds, startUnix, endUnix, 'DAILY'),
      this.messenger.getMessageAnalytics(creds, startUnix, endUnix, 'DAILY'),
    ]);
    return {
      disclaimer: META_USAGE_DISCLAIMER,
      wabaId: creds.wabaId,
      pricingAnalytics,
      messageAnalytics,
    };
  }

  async listRateCards() {
    return this.prisma.metaRateCard.findMany({
      orderBy: [{ countryCode: 'asc' }, { category: 'asc' }, { effectiveFrom: 'desc' }],
    });
  }
}
