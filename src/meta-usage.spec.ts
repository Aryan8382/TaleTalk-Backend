import { MetaUsageService, META_USAGE_DISCLAIMER } from './meta-usage/meta-usage.service';

describe('Meta PMP Usage & Cost Transparency (Informational Only)', () => {
  it('computes country-wise Meta PMP estimates, honors free windows, prevents delivered+read double counting, and never touches wallet', async () => {
    const rateCardIndMarketing = {
      id: BigInt(1),
      countryCode: '91',
      countryName: 'India',
      category: 'MARKETING',
      rateInr: 0.88,
      rateUsd: 0.0105,
    };

    const upsertedLogs = new Map<string, any>();

    const mockPrisma = {
      metaRateCard: {
        findFirst: jest.fn().mockImplementation(({ where }: any) => {
          if (where.countryCode === '91' && where.category === 'MARKETING') {
            return Promise.resolve(rateCardIndMarketing);
          }
          return Promise.resolve(null);
        }),
        findMany: jest.fn().mockResolvedValue([rateCardIndMarketing]),
      },
      metaUsageLog: {
        findFirst: jest.fn().mockImplementation(({ where }: any) => {
          const existing = Array.from(upsertedLogs.values()).find(
            (l) =>
              l.metaMessageId === where.metaMessageId &&
              (Number(l.estimatedCostInr) > 0 || l.deliveryStatus === 'delivered'),
          );
          return Promise.resolve(existing || null);
        }),
        upsert: jest.fn().mockImplementation(({ where, create, update }: any) => {
          const key = `${where.organizationId_metaMessageId_deliveryStatus.metaMessageId}:${where.organizationId_metaMessageId_deliveryStatus.deliveryStatus}`;
          const prev = upsertedLogs.get(key);
          const next = prev ? { ...prev, ...update } : { id: BigInt(upsertedLogs.size + 1), ...create };
          upsertedLogs.set(key, next);
          return Promise.resolve(next);
        }),
        findMany: jest.fn().mockImplementation(() => Promise.resolve(Array.from(upsertedLogs.values()))),
      },
      message: {
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([
          {
            id: BigInt(1),
            senderType: 'agent',
            senderOrigin: 'api',
            status: 'read',
            messageType: 'template',
            metaPricingCategory: 'marketing',
            metaPricingType: 'regular',
            isBillable: true,
            createdAt: new Date(),
          },
          {
            id: BigInt(2),
            senderType: 'agent',
            senderOrigin: 'api',
            status: 'delivered',
            messageType: 'text',
            metaPricingCategory: 'service',
            metaPricingType: 'free_customer_service',
            isBillable: false,
            createdAt: new Date(),
          },
        ]),
      },
      wallet: { update: jest.fn() },
      walletTransaction: { create: jest.fn() },
    } as any;

    const svc = new MetaUsageService(mockPrisma, {} as any, {} as any);

    // 1. Billable India Marketing message delivered -> Rs 0.88 estimate
    await svc.recordWebhookStatusUsage({
      organizationId: 10,
      messageId: 1,
      metaMessageId: 'wamid.mkt.1',
      deliveryStatus: 'delivered',
      recipientPhone: '919876543210',
      pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' },
    });

    // 2. Subsequent READ status for same metaMessageId must NOT charge Rs 0.88 a second time
    await svc.recordWebhookStatusUsage({
      organizationId: 10,
      messageId: 1,
      metaMessageId: 'wamid.mkt.1',
      deliveryStatus: 'read',
      recipientPhone: '919876543210',
      pricing: { billable: true, pricing_model: 'PMP', type: 'regular', category: 'marketing' },
    });

    // 3. Free 24h customer service window reply -> Rs 0, billable: false
    await svc.recordWebhookStatusUsage({
      organizationId: 10,
      messageId: 2,
      metaMessageId: 'wamid.svc.2',
      deliveryStatus: 'delivered',
      recipientPhone: '919876543210',
      pricing: { billable: false, pricing_model: 'PMP', type: 'free_customer_service', category: 'service' },
    });

    // 4. Free Click-to-WhatsApp Entry Point window -> Rs 0, billable: false even if raw flag absent
    await svc.recordWebhookStatusUsage({
      organizationId: 10,
      metaMessageId: 'wamid.ctwa.3',
      deliveryStatus: 'delivered',
      recipientPhone: '919876543210',
      pricing: { billable: true, pricing_model: 'PMP', type: 'free_entry_point', category: 'service' },
    });

    const summary = await svc.getSummary(10);

    expect(summary.disclaimer).toBe(META_USAGE_DISCLAIMER);
    expect(summary.totals.estimatedCostInr).toBeCloseTo(0.88, 2);
    expect(summary.byCategory.MARKETING.billable).toBe(1);
    expect(summary.byCategory.MARKETING.estimatedCostInr).toBeCloseTo(0.88, 2);
    expect(summary.freeWindows.freeCustomerServiceCount).toBe(1);
    expect(summary.freeWindows.freeEntryPointCount).toBe(1);

    // Must NEVER touch wallets or walletTransactions
    expect(mockPrisma.wallet.update).not.toHaveBeenCalled();
    expect(mockPrisma.walletTransaction.create).not.toHaveBeenCalled();
  });
});
