import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { PrismaService } from '../common/prisma.service';
import { RazorpayBaseClient } from '../wallet/razorpay-base.client';
import { RazorpayService } from '../wallet/razorpay.service';
import { RazorpayOneTimeService } from './razorpay-onetime.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  AdminSubscriptionActionDto,
  AdminUserAccessOverrideDto,
  CancelSubscriptionDto,
  ChangePlanDto,
  CreatePlanDto,
  CreateRefundDto,
  OneTimeOrderDto,
  RecordPaymentFailureDto,
  SubscribeDto,
  UpdateBillingProfileDto,
  UpdatePlanDto,
  UpdatePlatformBillingConfigDto,
  VerifyOneTimePaymentDto,
  VerifySubscriptionPaymentDto,
} from './dto/billing.dto';
import { InvoicePdfInput } from './invoice-pdf.service';

export interface PlanGstBreakdown {
  subtotal: number;
  gstRate: number;
  gstAmount: number;
  total: number;
  amountPaise: number;
  gstInclusive: boolean;
}

export interface SubscriptionAccessResult {
  allowed: boolean;
  status: string;
  paymentStatus?: string;
  autoPayStatus?: string;
  accessStatus?: string;
  refundStatus?: string | null;
  billingProvider?: string | null;
  code?: string;
  message?: string;
  trialEndsAt?: Date | null;
  currentPeriodEnd?: Date | null;
  paidThroughAt?: Date | null;
  nextBillingAt?: Date | null;
  lastPaymentAt?: Date | null;
  graceEndsAt?: Date | null;
  platformFeeAmount?: number | null;
  manualAccessOverride?: boolean;
  subscription?: any;
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  private readonly inFlightVerifyLocks = new Set<string>();
  private readonly inFlightRefundLocks = new Set<number>();

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private razorpay: RazorpayService,
    private realtime: RealtimeGateway,
    @Optional() private razorpayOneTime?: RazorpayOneTimeService,
  ) {}

  /**
   * Returns the isolated One-Time Payment Gateway in Nest DI runtime.
   * Falls back only when optional DI is omitted in legacy 4-arg unit tests.
   */
  private getOneTimeGateway(): RazorpayBaseClient {
    return this.razorpayOneTime ?? this.razorpay;
  }

  private round2(n: number): number {
    return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
  }

  private get saasEnabled(): boolean {
    return this.config.get<string>('ENABLE_SAAS_SUBSCRIPTIONS', 'true') !== 'false';
  }

  async getOrCreatePlatformConfig() {
    const model = (this.prisma as any).platformBillingConfig;
    if (!model || typeof model.findUnique !== 'function') {
      return {
        id: 1,
        monthlyFeeInr: 1,
        gstRate: 18,
        gstInclusive: true,
        billingCycle: 'monthly',
        gracePeriodDays: 3,
        mandatoryPaymentGate: true,
        platformPlanId: null as bigint | null,
      };
    }

    let cfg = await model.findUnique({ where: { id: 1 } });
    if (!cfg) {
      let platformPlan = await this.prisma.plan.findFirst({
        where: { code: 'platform_monthly' },
      });
      if (!platformPlan && typeof (this.prisma.plan as any).create === 'function') {
        platformPlan = await this.prisma.plan.create({
          data: {
            code: 'platform_monthly',
            name: 'WABA Platform Monthly Access',
            description:
              'Mandatory monthly platform access fee unlocking all WABA SaaS features.',
            billingInterval: 'monthly',
            priceInr: 1.0,
            gstRate: 18.0,
            gstInclusive: true,
            trialDays: 0,
            graceDays: 3,
            isActive: true,
            isDraft: false,
            sortOrder: 0,
          },
        });
      }
      cfg = await model.create({
        data: {
          id: 1,
          monthlyFeeInr: Number(platformPlan?.priceInr || 1),
          gstRate: Number(platformPlan?.gstRate || 18),
          gstInclusive: Boolean(platformPlan?.gstInclusive ?? true),
          billingCycle: 'monthly',
          gracePeriodDays: Number(platformPlan?.graceDays ?? 3),
          mandatoryPaymentGate: true,
          platformPlanId: platformPlan?.id || null,
        },
      });
    }
    return cfg;
  }

  calculatePlanAmounts(plan: {
    priceInr: any;
    gstRate?: any;
    gstInclusive?: boolean;
  }): PlanGstBreakdown {
    const rawPrice = Number(plan.priceInr || 0);
    const gstRate = Number(plan.gstRate ?? 18);
    const gstInclusive = Boolean(plan.gstInclusive);

    let subtotal = 0;
    let gstAmount = 0;
    let total = 0;

    if (gstInclusive) {
      total = this.round2(rawPrice);
      subtotal = this.round2(total / (1 + gstRate / 100));
      gstAmount = this.round2(total - subtotal);
    } else {
      subtotal = this.round2(rawPrice);
      gstAmount = this.round2(subtotal * (gstRate / 100));
      total = this.round2(subtotal + gstAmount);
    }

    return {
      subtotal,
      gstRate,
      gstAmount,
      total,
      amountPaise: Math.round(total * 100),
      gstInclusive,
    };
  }

  private computeTaxSplit(gstAmount: number, customerStateCode?: string | null) {
    const sellerStateCode = (
      this.config.get<string>('SELLER_STATE_CODE', '27') || '27'
    ).trim();
    const custCode = (customerStateCode || '').trim();
    if (custCode && custCode !== sellerStateCode) {
      return { cgst: 0, sgst: 0, igst: this.round2(gstAmount) };
    }
    const cgst = this.round2(gstAmount / 2);
    const sgst = this.round2(gstAmount - cgst);
    return { cgst, sgst, igst: 0 };
  }

  private addBillingInterval(from: Date, interval: string): Date {
    const d = new Date(from.getTime());
    if (interval === 'yearly') {
      d.setFullYear(d.getFullYear() + 1);
    } else {
      d.setMonth(d.getMonth() + 1);
    }
    return d;
  }

  private addDays(from: Date, days: number): Date {
    return new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
  }

  private formatPlan(plan: any) {
    return {
      ...plan,
      priceInr: Number(plan.priceInr),
      gstRate: Number(plan.gstRate),
      gstBreakdown: this.calculatePlanAmounts(plan),
    };
  }

  private async generateNextInvoiceNumber(tx: any, at = new Date()): Promise<string> {
    const year = at.getFullYear();
    const month = at.getMonth() + 1;
    const startYear = month >= 4 ? year : year - 1;
    const endShort = String((startYear + 1) % 100).padStart(2, '0');
    const prefix = `WIZ/${startYear}-${endShort}/`;

    const last = await tx.invoice.findFirst({
      where: { invoiceNumber: { startsWith: prefix } },
      orderBy: { id: 'desc' },
      select: { invoiceNumber: true },
    });

    let seq = 1;
    if (last?.invoiceNumber) {
      const tail = last.invoiceNumber.slice(prefix.length);
      const parsed = parseInt(tail, 10);
      if (!Number.isNaN(parsed)) {
        seq = parsed + 1;
      }
    }
    return `${prefix}${String(seq).padStart(6, '0')}`;
  }

  private async createSaaSInvoiceTx(
    tx: any,
    params: {
      organizationId: number;
      subscriptionId: number;
      paymentAttemptId: number;
      plan: any;
      gst: PlanGstBreakdown;
      razorpayPaymentId: string;
      periodStart?: Date | null;
      periodEnd?: Date | null;
      paidAt?: Date;
    },
  ) {
    const existing = await tx.invoice.findFirst({
      where: { razorpayPaymentId: params.razorpayPaymentId },
    });
    if (existing) return existing;

    const org = await tx.organization.findUnique({
      where: { id: BigInt(params.organizationId) },
    });

    const split = this.computeTaxSplit(params.gst.gstAmount, org?.billingStateCode);
    const paidAt = params.paidAt || new Date();
    const invoiceNumber = await this.generateNextInvoiceNumber(tx, paidAt);

    return tx.invoice.create({
      data: {
        organizationId: BigInt(params.organizationId),
        subscriptionId: BigInt(params.subscriptionId),
        paymentAttemptId: BigInt(params.paymentAttemptId),
        invoiceType: 'saas_subscription',
        invoiceNumber,
        currency: 'INR',
        subtotal: params.gst.subtotal,
        gstRate: params.gst.gstRate,
        cgst: split.cgst,
        sgst: split.sgst,
        igst: split.igst,
        tax: params.gst.gstAmount,
        total: params.gst.total,
        status: 'paid',
        customerGstin: org?.gstin || null,
        billingName: org?.billingName || org?.name || null,
        billingAddress: org?.billingAddress || null,
        razorpayPaymentId: params.razorpayPaymentId,
        paidAt,
        lineItems: [
          {
            description: `WhatsApp Wiz SaaS - ${params.plan.name} (${params.plan.billingInterval})`,
            sacCode: '998314',
            quantity: 1,
            unitPrice: params.gst.subtotal,
            amount: params.gst.subtotal,
            periodStart: params.periodStart?.toISOString() || null,
            periodEnd: params.periodEnd?.toISOString() || null,
          },
        ],
      },
    });
  }

  // ==========================================
  // PLATFORM FEE REGISTRATION & ACCESS ENFORCEMENT
  // ==========================================

  async startTrialForOrganizationTx(
    tx: any,
    organizationId: number,
    planCode = 'platform_monthly',
    userId?: number,
  ) {
    const existing = await tx.subscription.findFirst({
      where: { organizationId: BigInt(organizationId) },
    });
    if (existing) return existing;

    const plan =
      (await tx.plan.findFirst({ where: { code: planCode } })) ||
      (await tx.plan.findFirst({ where: { code: 'platform_monthly' } })) ||
      (await tx.plan.findFirst({ where: { isActive: true, isDraft: false }, orderBy: { sortOrder: 'asc' } })) ||
      (await tx.plan.findFirst({ orderBy: { sortOrder: 'asc' } }));
    if (!plan) return null;

    const gst = this.calculatePlanAmounts(plan);
    return tx.subscription.create({
      data: {
        organizationId: BigInt(organizationId),
        userId: userId ? BigInt(userId) : null,
        planId: plan.id,
        status: 'unpaid',
        paymentStatus: 'UNPAID',
        autoPayStatus: 'NOT_ENABLED',
        accessStatus: 'LOCKED',
        billingProvider: 'razorpay',
        platformFeeAmount: gst.total,
        billingCycle: plan.billingInterval || 'monthly',
      },
    });
  }

  async selectTrialPlan(organizationId: number, planId: number) {
    const cfg = await this.getOrCreatePlatformConfig();
    if (cfg.mandatoryPaymentGate !== false) {
      throw new BadRequestException(
        'Free trial is disabled. Complete the monthly platform fee payment to unlock features.',
      );
    }

    const plan = await this.prisma.plan.findUnique({
      where: { id: BigInt(planId) },
    });
    if (!plan) {
      throw new NotFoundException('Plan not found');
    }

    const existing = await this.prisma.subscription.findFirst({
      where: { organizationId: BigInt(organizationId) },
      orderBy: { id: 'desc' },
    });

    if (existing?.status === 'active') {
      throw new BadRequestException(
        'Your organization already has an active paid subscription.',
      );
    }

    if (existing) {
      await this.prisma.subscription.update({
        where: { id: existing.id },
        data: { planId: plan.id },
      });
    }

    return this.getCustomerSummary(organizationId);
  }

  private async syncSubLockState(
    subId: bigint,
    data: {
      status?: string;
      paymentStatus?: string;
      autoPayStatus?: string;
      accessStatus?: string;
      refundStatus?: string | null;
      cancelAtPeriodEnd?: boolean;
      cancelledAt?: Date | null;
      nextBillingAt?: Date | null;
      graceEndsAt?: Date | null;
      endedAt?: Date | null;
    },
  ) {
    if (typeof (this.prisma.subscription as any).update !== 'function') return;
    await this.prisma.subscription
      .update({
        where: { id: subId },
        data,
      })
      .catch(() => {});
  }

  private resolveAutoPayStatus(
    sub: any,
  ): 'ACTIVE' | 'CANCELLED' | 'NOT_ENABLED' {
    if (!sub) return 'NOT_ENABLED';
    if (sub.billingProvider === 'razorpay_onetime') return 'NOT_ENABLED';
    if (sub.autoPayStatus === 'CANCELLED') return 'CANCELLED';
    if (sub.cancelAtPeriodEnd) return 'CANCELLED';
    if (['cancelled', 'halted', 'expired'].includes(sub.status)) {
      return 'CANCELLED';
    }
    if (sub.autoPayStatus === 'ACTIVE') return 'ACTIVE';
    if (
      sub.razorpaySubscriptionId &&
      ['active', 'past_due', 'authenticated'].includes(sub.status)
    ) {
      return 'ACTIVE';
    }
    return 'NOT_ENABLED';
  }

  async checkAccess(organizationId: number): Promise<SubscriptionAccessResult> {
    if (!this.saasEnabled) {
      return {
        allowed: true,
        status: 'feature_flag_disabled',
        paymentStatus: 'PAID',
        accessStatus: 'ACTIVE',
      };
    }

    const [org, cfg, latestSub] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: BigInt(organizationId) },
        select: { id: true, status: true, deletedAt: true },
      }),
      this.getOrCreatePlatformConfig(),
      this.prisma.subscription.findFirst({
        where: {
          organizationId: BigInt(organizationId),
          status: {
            in: [
              'active',
              'unpaid',
              'trialing',
              'past_due',
              'cancelled',
              'halted',
              'expired',
              'suspended',
              'created',
              'authenticated',
            ],
          },
        },
        include: { plan: true },
        orderBy: { id: 'desc' },
      }),
    ]);

    let sub = latestSub;
    if (sub && this.isTentativeOrOnetimeSub(sub)) {
      const authoritativeSub = await this.prisma.subscription.findFirst({
        where: {
          organizationId: BigInt(organizationId),
          status: {
            in: [
              'active',
              'past_due',
              'cancelled',
              'expired',
              'halted',
              'suspended',
            ],
          },
        },
        include: { plan: true },
        orderBy: { id: 'desc' },
      });
      if (authoritativeSub && !this.isTentativeOrOnetimeSub(authoritativeSub)) {
        sub = authoritativeSub;
      }
    }

    const autoPayStatus = this.resolveAutoPayStatus(sub);
    const refundStatus = sub?.refundStatus || null;

    if (!org || org.status !== 'active' || org.deletedAt) {
      return {
        allowed: false,
        status: 'suspended',
        paymentStatus: sub?.paymentStatus || 'UNPAID',
        autoPayStatus,
        accessStatus: 'LOCKED',
        refundStatus,
        billingProvider: sub?.billingProvider || null,
        code: 'ORGANIZATION_INACTIVE',
        message: 'Organization account is suspended or inactive.',
      };
    }

    const platformFeeAmount = this.calculatePlanAmounts({
      priceInr: cfg.monthlyFeeInr,
      gstRate: cfg.gstRate,
      gstInclusive: cfg.gstInclusive,
    }).total;

    if (!sub) {
      return {
        allowed: false,
        status: 'unpaid',
        paymentStatus: 'UNPAID',
        autoPayStatus: 'NOT_ENABLED',
        accessStatus: 'LOCKED',
        refundStatus: null,
        billingProvider: null,
        platformFeeAmount,
        code: 'SUBSCRIPTION_REQUIRED',
        message:
          'Mandatory monthly platform access fee payment is required before using WABA platform features.',
      };
    }

    const now = new Date();
    const effectivePeriodEnd = sub.paidThroughAt || sub.currentPeriodEnd;
    const isOneTimePlatform = sub.billingProvider === 'razorpay_onetime';
    const graceDays = isOneTimePlatform
      ? 0
      : Math.max(0, Number(cfg.gracePeriodDays ?? sub.plan?.graceDays ?? 3));

    if (sub.manualAccessOverride && sub.status === 'active') {
      if (!effectivePeriodEnd || effectivePeriodEnd.getTime() >= now.getTime()) {
        return {
          allowed: true,
          status: 'active',
          paymentStatus: sub.paymentStatus || 'UNPAID',
          autoPayStatus,
          accessStatus: 'ACTIVE',
          refundStatus,
          billingProvider: sub.billingProvider,
          currentPeriodEnd: effectivePeriodEnd,
          paidThroughAt: effectivePeriodEnd,
          nextBillingAt:
            autoPayStatus === 'ACTIVE'
              ? sub.nextBillingAt || effectivePeriodEnd
              : null,
          lastPaymentAt: sub.lastPaymentAt || null,
          platformFeeAmount: sub.platformFeeAmount
            ? Number(sub.platformFeeAmount)
            : platformFeeAmount,
          manualAccessOverride: true,
          subscription: sub,
        };
      }
      await this.syncSubLockState(sub.id, {
        status: 'expired',
        accessStatus: 'EXPIRED',
        autoPayStatus,
        nextBillingAt: null,
        endedAt: sub.endedAt || now,
      });
      return {
        allowed: false,
        status: 'expired',
        paymentStatus: sub.paymentStatus || 'UNPAID',
        autoPayStatus,
        accessStatus: 'EXPIRED',
        refundStatus,
        billingProvider: sub.billingProvider,
        currentPeriodEnd: effectivePeriodEnd,
        paidThroughAt: effectivePeriodEnd,
        platformFeeAmount,
        manualAccessOverride: true,
        code: 'SUBSCRIPTION_EXPIRED',
        message:
          'Manual platform access grant has expired. Monthly payment is required to continue.',
        subscription: sub,
      };
    }

    if (sub.paymentStatus === 'REFUNDED') {
      return {
        allowed: false,
        status: 'refunded',
        paymentStatus: 'REFUNDED',
        autoPayStatus,
        accessStatus: 'LOCKED',
        refundStatus: refundStatus || 'PROCESSED',
        billingProvider: sub.billingProvider,
        currentPeriodEnd: effectivePeriodEnd,
        paidThroughAt: effectivePeriodEnd,
        lastPaymentAt: sub.lastPaymentAt || null,
        platformFeeAmount,
        code: 'PAYMENT_REFUNDED',
        message:
          'Your platform payment has been refunded. Complete a new payment in Billing to unlock features.',
        subscription: sub,
      };
    }

    if (
      sub.status === 'active' ||
      sub.status === 'authenticated' ||
      sub.status === 'cancelled'
    ) {
      if (sub.paymentStatus && !['PAID', 'PAST_DUE'].includes(sub.paymentStatus)) {
        const isFailed = sub.paymentStatus === 'FAILED';
        return {
          allowed: false,
          status: isFailed
            ? 'failed'
            : sub.status === 'cancelled'
              ? 'cancelled'
              : 'pending',
          paymentStatus: sub.paymentStatus,
          autoPayStatus,
          accessStatus: 'LOCKED',
          refundStatus,
          billingProvider: sub.billingProvider,
          currentPeriodEnd: effectivePeriodEnd,
          paidThroughAt: effectivePeriodEnd,
          lastPaymentAt: sub.lastPaymentAt || null,
          platformFeeAmount: sub.platformFeeAmount
            ? Number(sub.platformFeeAmount)
            : platformFeeAmount,
          code: isFailed ? 'PAYMENT_FAILED' : 'PAYMENT_PENDING',
          message: isFailed
            ? 'Payment failed. Complete monthly payment in Billing to unlock features.'
            : 'Payment verification is pending settlement. Features remain locked until verified.',
          subscription: sub,
        };
      }

      if (!effectivePeriodEnd || effectivePeriodEnd.getTime() >= now.getTime()) {
        if (
          sub.accessStatus !== 'ACTIVE' ||
          sub.autoPayStatus !== autoPayStatus ||
          sub.endedAt
        ) {
          await this.syncSubLockState(sub.id, {
            accessStatus: 'ACTIVE',
            autoPayStatus,
            endedAt: null,
          });
        }
        return {
          allowed: true,
          status: sub.status,
          paymentStatus: sub.paymentStatus || 'PAID',
          autoPayStatus,
          accessStatus: 'ACTIVE',
          refundStatus,
          billingProvider: sub.billingProvider,
          currentPeriodEnd: effectivePeriodEnd,
          paidThroughAt: effectivePeriodEnd,
          nextBillingAt:
            autoPayStatus === 'ACTIVE'
              ? sub.nextBillingAt || effectivePeriodEnd
              : null,
          lastPaymentAt: sub.lastPaymentAt || null,
          platformFeeAmount: sub.platformFeeAmount
            ? Number(sub.platformFeeAmount)
            : platformFeeAmount,
          manualAccessOverride: Boolean(sub.manualAccessOverride),
          subscription: sub,
        };
      }

      const fallbackGrace =
        graceDays > 0
          ? this.addDays(effectivePeriodEnd, graceDays)
          : effectivePeriodEnd;
      const effectiveGrace = sub.graceEndsAt || fallbackGrace;
      if (graceDays > 0 && effectiveGrace.getTime() >= now.getTime()) {
        const nextStatus = sub.status === 'cancelled' ? 'cancelled' : 'past_due';
        const nextPaymentStatus =
          sub.paymentStatus === 'PAID' && sub.status === 'cancelled'
            ? 'PAID'
            : 'PAST_DUE';
        await this.syncSubLockState(sub.id, {
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
          accessStatus: 'PAYMENT_OVERDUE',
          autoPayStatus,
          graceEndsAt: effectiveGrace,
        });
        return {
          allowed: true,
          status: nextStatus,
          paymentStatus: nextPaymentStatus,
          autoPayStatus,
          accessStatus: 'PAYMENT_OVERDUE',
          refundStatus,
          billingProvider: sub.billingProvider,
          currentPeriodEnd: effectivePeriodEnd,
          paidThroughAt: effectivePeriodEnd,
          nextBillingAt:
            autoPayStatus === 'ACTIVE'
              ? sub.nextBillingAt || effectivePeriodEnd
              : null,
          lastPaymentAt: sub.lastPaymentAt || null,
          graceEndsAt: effectiveGrace,
          platformFeeAmount,
          subscription: sub,
        };
      }

      const finalPaymentStatus =
        isOneTimePlatform || sub.status === 'cancelled'
          ? sub.paymentStatus || 'PAID'
          : 'PAST_DUE';
      await this.syncSubLockState(sub.id, {
        status: 'expired',
        paymentStatus: finalPaymentStatus,
        accessStatus: 'EXPIRED',
        autoPayStatus,
        nextBillingAt: null,
        endedAt: sub.endedAt || now,
      });
      return {
        allowed: false,
        status: 'expired',
        paymentStatus: finalPaymentStatus,
        autoPayStatus,
        accessStatus: 'EXPIRED',
        refundStatus,
        billingProvider: sub.billingProvider,
        currentPeriodEnd: effectivePeriodEnd,
        paidThroughAt: effectivePeriodEnd,
        lastPaymentAt: sub.lastPaymentAt || null,
        graceEndsAt: effectiveGrace,
        platformFeeAmount,
        code: 'SUBSCRIPTION_EXPIRED',
        message: isOneTimePlatform
          ? 'Your one-month platform pass has expired. Purchase another month or subscribe via AutoPay in Billing.'
          : 'Your monthly platform access period and grace window have expired. Renew in Billing.',
        subscription: sub,
      };
    }

    if (sub.status === 'trialing') {
      if (
        cfg.mandatoryPaymentGate === false &&
        sub.trialEndsAt &&
        sub.trialEndsAt.getTime() >= now.getTime()
      ) {
        return {
          allowed: true,
          status: 'trialing',
          paymentStatus: sub.paymentStatus || 'UNPAID',
          autoPayStatus: 'NOT_ENABLED',
          accessStatus: 'ACTIVE',
          refundStatus,
          billingProvider: sub.billingProvider,
          trialEndsAt: sub.trialEndsAt,
          subscription: sub,
        };
      }
      return {
        allowed: false,
        status: 'unpaid',
        paymentStatus: sub.paymentStatus || 'UNPAID',
        autoPayStatus: 'NOT_ENABLED',
        accessStatus: 'LOCKED',
        refundStatus,
        billingProvider: sub.billingProvider,
        platformFeeAmount,
        code: 'SUBSCRIPTION_REQUIRED',
        message:
          'Monthly platform fee payment is required to unlock WABA platform features.',
        subscription: sub,
      };
    }

    if (sub.status === 'past_due') {
      if (sub.graceEndsAt && sub.graceEndsAt.getTime() >= now.getTime()) {
        return {
          allowed: true,
          status: 'past_due',
          paymentStatus: sub.paymentStatus || 'PAST_DUE',
          autoPayStatus,
          accessStatus: 'PAYMENT_OVERDUE',
          refundStatus,
          billingProvider: sub.billingProvider,
          graceEndsAt: sub.graceEndsAt,
          currentPeriodEnd: effectivePeriodEnd,
          paidThroughAt: effectivePeriodEnd,
          nextBillingAt:
            autoPayStatus === 'ACTIVE'
              ? sub.nextBillingAt || effectivePeriodEnd
              : null,
          lastPaymentAt: sub.lastPaymentAt || null,
          platformFeeAmount,
          subscription: sub,
        };
      }
      await this.syncSubLockState(sub.id, {
        status: 'expired',
        paymentStatus: 'FAILED',
        accessStatus: 'EXPIRED',
        autoPayStatus,
        nextBillingAt: null,
        endedAt: sub.endedAt || now,
      });
      return {
        allowed: false,
        status: 'expired',
        paymentStatus: 'FAILED',
        autoPayStatus,
        accessStatus: 'EXPIRED',
        refundStatus,
        billingProvider: sub.billingProvider,
        graceEndsAt: sub.graceEndsAt,
        currentPeriodEnd: effectivePeriodEnd,
        paidThroughAt: effectivePeriodEnd,
        lastPaymentAt: sub.lastPaymentAt || null,
        platformFeeAmount,
        code: 'PAYMENT_PAST_DUE',
        message:
          'Renewal payment failed and your grace period has ended. Complete monthly payment in Billing to unlock access.',
        subscription: sub,
      };
    }

    const derivedPaymentStatus =
      sub.paymentStatus ||
      (sub.status === 'unpaid'
        ? 'UNPAID'
        : sub.status === 'created'
          ? 'PENDING'
          : 'FAILED');
    const derivedAccessStatus =
      sub.status === 'expired' || sub.status === 'halted'
        ? 'EXPIRED'
        : 'LOCKED';

    return {
      allowed: false,
      status: sub.status,
      paymentStatus: derivedPaymentStatus,
      autoPayStatus,
      accessStatus: derivedAccessStatus,
      refundStatus,
      billingProvider: sub.billingProvider,
      currentPeriodEnd: effectivePeriodEnd,
      paidThroughAt: effectivePeriodEnd,
      lastPaymentAt: sub.lastPaymentAt || null,
      platformFeeAmount,
      code:
        derivedAccessStatus === 'EXPIRED'
          ? 'SUBSCRIPTION_EXPIRED'
          : derivedPaymentStatus === 'PENDING'
            ? 'PAYMENT_PENDING'
            : 'SUBSCRIPTION_REQUIRED',
      message:
        sub.status === 'unpaid'
          ? 'Please complete the monthly platform fee payment to unlock your WABA dashboard and tools.'
          : derivedPaymentStatus === 'PENDING'
            ? 'Payment verification is pending confirmation with Razorpay. Features remain locked until settled.'
            : `Platform access is ${derivedAccessStatus}. Complete monthly payment in Billing to continue.`,
      subscription: sub,
    };
  }

  async assertAccess(organizationId: number) {
    const check = await this.checkAccess(organizationId);
    if (!check.allowed) {
      throw new HttpException(
        {
          code: check.code || 'SUBSCRIPTION_REQUIRED',
          subscriptionStatus: check.status,
          paymentStatus: check.paymentStatus || 'UNPAID',
          accessStatus: check.accessStatus || 'LOCKED',
          message: check.message || 'Active monthly platform subscription required',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    return check;
  }

  // ==========================================
  // CUSTOMER PLANS, SUMMARY & PROFILE
  // ==========================================

  async getPublicPlans(includeDrafts = false) {
    const where: any = includeDrafts ? {} : { isActive: true, isDraft: false };
    const plans = await this.prisma.plan.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { priceInr: 'asc' }],
    });
    return plans.map((p) => this.formatPlan(p));
  }

  async getCustomerSummary(organizationId: number) {
    const [org, cfg, access, activePlans, draftPlans, payments, invoices] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: BigInt(organizationId) },
        select: {
          id: true,
          name: true,
          gstin: true,
          billingName: true,
          billingAddress: true,
          billingState: true,
          billingStateCode: true,
        },
      }),
      this.getOrCreatePlatformConfig(),
      this.checkAccess(organizationId),
      this.getPublicPlans(false),
      this.prisma.plan.findMany({
        where: { OR: [{ isActive: false }, { isDraft: true }] },
        orderBy: [{ sortOrder: 'asc' }, { priceInr: 'asc' }],
      }),
      this.prisma.paymentAttempt.findMany({
        where: { organizationId: BigInt(organizationId) },
        include: {
          plan: true,
          refunds: { orderBy: { createdAt: 'desc' } },
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      this.prisma.invoice.findMany({
        where: {
          organizationId: BigInt(organizationId),
          invoiceType: 'saas_subscription',
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
    ]);

    const feeBreakdown = this.calculatePlanAmounts({
      priceInr: cfg.monthlyFeeInr,
      gstRate: cfg.gstRate,
      gstInclusive: cfg.gstInclusive,
    });

    const latestRefund =
      payments.flatMap((p: any) => p.refunds || [])[0] || null;

    return {
      organization: org,
      access: {
        ...access,
        refundStatus:
          access.refundStatus ||
          (latestRefund
            ? String(latestRefund.status || '').toUpperCase()
            : null),
      },
      latestRefund,
      platformConfig: {
        monthlyFeeInr: Number(cfg.monthlyFeeInr),
        gstRate: Number(cfg.gstRate),
        gstInclusive: Boolean(cfg.gstInclusive),
        billingCycle: cfg.billingCycle || 'monthly',
        gracePeriodDays: Number(cfg.gracePeriodDays ?? 3),
        mandatoryPaymentGate: Boolean(cfg.mandatoryPaymentGate ?? true),
        platformPlanId: cfg.platformPlanId ? Number(cfg.platformPlanId) : null,
        feeBreakdown,
      },
      currentSubscription: access.subscription
        ? {
            ...access.subscription,
            plan: access.subscription.plan ? this.formatPlan(access.subscription.plan) : null,
          }
        : null,
      availablePlans: activePlans,
      draftPlansPreview: draftPlans.map((p) => this.formatPlan(p)),
      draftPlansPendingApproval: activePlans.length === 0,
      razorpayMode: this.razorpay.getMode(),
      razorpayKeyId: this.razorpay.getKeyId(),
      subscriptionGatewayMode: this.razorpay.getMode(),
      subscriptionGatewayKeyId: this.razorpay.getKeyId(),
      oneTimeGatewayMode: this.getOneTimeGateway().getMode(),
      oneTimeGatewayKeyId: this.getOneTimeGateway().getKeyId(),
      recentPayments: payments,
      recentInvoices: invoices,
      disclaimer:
        'WhatsApp Wiz bills a mandatory monthly software platform access fee only. WhatsApp messaging charges are billed directly by Meta to your connected WABA.',
    };
  }

  async updateBillingProfile(organizationId: number, dto: UpdateBillingProfileDto) {
    return this.prisma.organization.update({
      where: { id: BigInt(organizationId) },
      data: {
        ...(dto.gstin !== undefined ? { gstin: dto.gstin.trim() || null } : {}),
        ...(dto.billingName !== undefined ? { billingName: dto.billingName.trim() || null } : {}),
        ...(dto.billingAddress !== undefined ? { billingAddress: dto.billingAddress.trim() || null } : {}),
        ...(dto.billingState !== undefined ? { billingState: dto.billingState.trim() || null } : {}),
        ...(dto.billingStateCode !== undefined ? { billingStateCode: dto.billingStateCode.trim() || null } : {}),
      },
      select: {
        id: true,
        name: true,
        gstin: true,
        billingName: true,
        billingAddress: true,
        billingState: true,
        billingStateCode: true,
      },
    });
  }

  // ==========================================
  // RAZORPAY CHECKOUT: SUBSCRIBE / VERIFY / CHANGE / CANCEL
  // ==========================================

  private async ensureRazorpayPlan(plan: any): Promise<string> {
    if (plan.razorpayPlanId) return plan.razorpayPlanId;
    const gst = this.calculatePlanAmounts(plan);
    const created = await this.razorpay.createPlan({
      name: `${plan.name} (${plan.billingInterval}) - Incl GST`,
      period: plan.billingInterval === 'yearly' ? 'yearly' : 'monthly',
      interval: 1,
      amountInPaise: gst.amountPaise,
      description: plan.description || `WhatsApp Wiz ${plan.name} SaaS Plan`,
      notes: {
        planId: String(plan.id),
        planCode: plan.code,
        subtotalInr: String(gst.subtotal),
        gstRate: String(gst.gstRate),
      },
    });
    await this.prisma.plan.update({
      where: { id: plan.id },
      data: { razorpayPlanId: created.id },
    });
    return created.id;
  }

  private async loadPurchasablePlan(planId?: number) {
    if (!this.saasEnabled) {
      throw new BadRequestException('SaaS subscriptions are currently disabled.');
    }

    let plan: any = null;
    if (planId) {
      plan = await this.prisma.plan.findUnique({
        where: { id: BigInt(planId) },
      });
    } else {
      const cfg = await this.getOrCreatePlatformConfig();
      if (cfg.platformPlanId) {
        plan = await this.prisma.plan.findUnique({
          where: { id: BigInt(cfg.platformPlanId) },
        });
      }
      if (!plan) {
        plan =
          (await this.prisma.plan.findFirst({ where: { code: 'platform_monthly', isActive: true } })) ||
          (await this.prisma.plan.findFirst({ where: { isActive: true, isDraft: false }, orderBy: { sortOrder: 'asc' } }));
      }
    }
    if (!plan) throw new NotFoundException('Subscription plan not found');
    if (plan.isDraft || !plan.isActive) {
      throw new BadRequestException(
        'This plan is currently an inactive draft and cannot be purchased yet. An administrator must approve and activate pricing first.',
      );
    }
    return plan;
  }

  private async initiateOneTimeOrderCheckout(
    organizationId: number,
    userId: number,
    plan: any,
    paymentMethodHint?: string,
  ) {
    const oneTimeClient = this.getOneTimeGateway();
    const gst = this.calculatePlanAmounts(plan);
    const upiRecurringSupported = gst.total <= 15000;

    const sub = await this.prisma.subscription.create({
      data: {
        organizationId: BigInt(organizationId),
        userId: BigInt(userId),
        planId: plan.id,
        status: 'created',
        paymentStatus: 'PENDING',
        autoPayStatus: 'NOT_ENABLED',
        accessStatus: 'LOCKED',
        billingProvider: 'razorpay_onetime',
        platformFeeAmount: gst.total,
        billingCycle: plan.billingInterval || 'monthly',
        paymentMode: paymentMethodHint || 'one_time_order',
        cancelAtPeriodEnd: false,
      },
    });

    const order = await oneTimeClient.createSaaSOrder({
      amountInPaise: gst.amountPaise,
      receipt: `saas_${organizationId}_${Date.now()}`,
      notes: {
        type: 'saas_subscription',
        gateway: 'razorpay_onetime',
        organizationId: String(organizationId),
        userId: String(userId),
        planId: String(plan.id),
        subscriptionDbId: String(sub.id),
        billingInterval: plan.billingInterval,
      },
    });

    await this.prisma.paymentAttempt.create({
      data: {
        organizationId: BigInt(organizationId),
        userId: BigInt(userId),
        subscriptionId: sub.id,
        planId: plan.id,
        gateway: 'razorpay_onetime',
        razorpayOrderId: order.id,
        subtotal: gst.subtotal,
        gstAmount: gst.gstAmount,
        totalAmount: gst.total,
        currency: 'INR',
        status: 'created',
      },
    });

    return {
      flow: 'order',
      gateway: 'razorpay_onetime',
      keyId: oneTimeClient.getKeyId(),
      razorpayMode: oneTimeClient.getMode(),
      orderId: order.id,
      subscriptionDbId: Number(sub.id),
      amountPaise: gst.amountPaise,
      currency: 'INR',
      plan: this.formatPlan(plan),
      gstBreakdown: gst,
      upiRecurringSupported,
    };
  }

  async createOneTimeOrder(
    organizationId: number,
    userId: number,
    dto: OneTimeOrderDto,
  ) {
    const plan = await this.loadPurchasablePlan(dto.planId);
    return this.initiateOneTimeOrderCheckout(
      organizationId,
      userId,
      plan,
      dto.paymentMethodHint,
    );
  }

  async subscribe(organizationId: number, userId: number, dto: SubscribeDto) {
    const plan = await this.loadPurchasablePlan(dto.planId);
    const gst = this.calculatePlanAmounts(plan);
    const upiRecurringSupported = gst.total <= 15000;

    // Explicit one-time RocayPay checkout remains available separately for customer one-time orders
    const useOrderFlow =
      dto.preferredMode === 'order' ||
      Boolean(dto.oneTimeAnnual) ||
      (!upiRecurringSupported && dto.paymentMethodHint === 'upi');

    if (useOrderFlow) {
      return this.initiateOneTimeOrderCheckout(
        organizationId,
        userId,
        plan,
        dto.paymentMethodHint,
      );
    }

    const rzpPlanId = await this.ensureRazorpayPlan(plan);

    let razorpayCustomerId: string | undefined;
    try {
      const [usr, org] = await Promise.all([
        typeof (this.prisma as any).user?.findUnique === 'function'
          ? this.prisma.user.findUnique({
              where: { id: BigInt(userId) },
              select: { firstName: true, lastName: true, email: true, mobile: true },
            })
          : null,
        typeof (this.prisma as any).organization?.findUnique === 'function'
          ? this.prisma.organization.findUnique({
              where: { id: BigInt(organizationId) },
              select: { name: true, email: true, phone: true },
            })
          : null,
      ]);
      const custName =
        `${usr?.firstName || ''} ${usr?.lastName || ''}`.trim() ||
        org?.name ||
        `Workspace ${organizationId}`;
      const custEmail = usr?.email || org?.email || undefined;
      const custPhone = usr?.mobile || org?.phone || undefined;
      if (typeof (this.razorpay as any).createCustomer === 'function' && (custEmail || custPhone)) {
        const customer = await this.razorpay.createCustomer({
          name: custName,
          email: custEmail,
          contact: custPhone,
          notes: {
            organizationId: String(organizationId),
            userId: String(userId),
          },
        });
        razorpayCustomerId = customer?.id || undefined;
      }
    } catch (custErr: any) {
      this.logger.warn(`Non-fatal Razorpay createCustomer skipped: ${custErr?.message}`);
    }

    const rzpSub = await this.razorpay.createSubscription({
      planId: rzpPlanId,
      totalCount: plan.billingInterval === 'yearly' ? 10 : 120,
      customerNotify: true,
      ...(razorpayCustomerId ? { customerId: razorpayCustomerId } : {}),
      notes: {
        type: 'saas_subscription',
        gateway: 'razorpay',
        organizationId: String(organizationId),
        userId: String(userId),
        planId: String(plan.id),
        planCode: plan.code,
      },
    });

    const sub = await this.prisma.subscription.create({
      data: {
        organizationId: BigInt(organizationId),
        userId: BigInt(userId),
        planId: plan.id,
        status: 'created',
        paymentStatus: 'PENDING',
        autoPayStatus: 'NOT_ENABLED',
        accessStatus: 'LOCKED',
        billingProvider: 'razorpay',
        razorpayCustomerId: razorpayCustomerId || null,
        razorpayPlanId: rzpPlanId,
        razorpaySubscriptionId: rzpSub.id,
        platformFeeAmount: gst.total,
        billingCycle: plan.billingInterval || 'monthly',
        paymentMode: dto.paymentMethodHint || null,
      },
    });

    await this.prisma.paymentAttempt.create({
      data: {
        organizationId: BigInt(organizationId),
        userId: BigInt(userId),
        subscriptionId: sub.id,
        planId: plan.id,
        gateway: 'razorpay',
        razorpaySubscriptionId: rzpSub.id,
        subtotal: gst.subtotal,
        gstAmount: gst.gstAmount,
        totalAmount: gst.total,
        currency: 'INR',
        status: 'created',
      },
    });

    return {
      flow: 'subscription',
      gateway: 'razorpay',
      keyId: this.razorpay.getKeyId(),
      razorpayMode: this.razorpay.getMode(),
      razorpaySubscriptionId: rzpSub.id,
      razorpayCustomerId: razorpayCustomerId || null,
      razorpayPlanId: rzpPlanId,
      shortUrl: rzpSub.short_url || null,
      subscriptionDbId: Number(sub.id),
      amountPaise: gst.amountPaise,
      currency: 'INR',
      plan: this.formatPlan(plan),
      gstBreakdown: gst,
      upiRecurringSupported,
      recommendedOrderFallback: !upiRecurringSupported,
    };
  }

  async verifyOneTimePayment(
    organizationId: number,
    userId: number,
    dto: VerifyOneTimePaymentDto,
  ) {
    return this.verifyPayment(organizationId, userId, {
      razorpayOrderId: dto.razorpayOrderId,
      razorpayPaymentId: dto.razorpayPaymentId,
      razorpaySignature: dto.razorpaySignature,
      subscriptionDbId: dto.subscriptionDbId,
    });
  }

  async verifyPayment(
    organizationId: number,
    userId: number,
    dto: VerifySubscriptionPaymentDto,
  ) {
    if (this.inFlightVerifyLocks.has(dto.razorpayPaymentId)) {
      throw new BadRequestException('Payment verification is already in progress.');
    }
    this.inFlightVerifyLocks.add(dto.razorpayPaymentId);

    try {
      const isSubscriptionCheckout = Boolean(dto.razorpaySubscriptionId);
      const client: RazorpayBaseClient = isSubscriptionCheckout
        ? this.razorpay
        : this.getOneTimeGateway();

      let sigOk = false;
      if (dto.razorpaySubscriptionId) {
        sigOk = this.razorpay.verifySubscriptionSignature(
          dto.razorpayPaymentId,
          dto.razorpaySubscriptionId,
          dto.razorpaySignature,
        );
      } else if (dto.razorpayOrderId) {
        sigOk = client.verifyPaymentSignature(
          dto.razorpayOrderId,
          dto.razorpayPaymentId,
          dto.razorpaySignature,
        );
      } else {
        throw new BadRequestException(
          'Either razorpaySubscriptionId or razorpayOrderId is required.',
        );
      }

      if (!sigOk) {
        throw new BadRequestException('Invalid Razorpay payment signature');
      }

      const payment = await client.fetchPayment(dto.razorpayPaymentId);
      if (!payment) {
        throw new BadRequestException('Unable to fetch payment details from Razorpay.');
      }
      if (payment.status !== 'captured') {
        const isFailure = payment.status === 'failed';
        const open = await this.prisma.paymentAttempt.findFirst({
          where: {
            organizationId: BigInt(organizationId),
            ...(dto.razorpaySubscriptionId
              ? { razorpaySubscriptionId: dto.razorpaySubscriptionId }
              : { razorpayOrderId: dto.razorpayOrderId }),
          },
          include: { subscription: { include: { plan: true } } },
          orderBy: { id: 'desc' },
        });
        if (isFailure) {
          await this.recordVerifiedFailureState({
            organizationId,
            userId,
            subscription: open?.subscription || null,
            attempt: open || null,
            client,
            paymentId: dto.razorpayPaymentId,
            orderId: payment.orderId || dto.razorpayOrderId || null,
            rzpSubId: dto.razorpaySubscriptionId || payment.subscriptionId || null,
            gateway: isSubscriptionCheckout ? 'razorpay' : 'razorpay_onetime',
            method: payment.method || null,
            failureCode: payment.errorCode || 'PAYMENT_FAILED',
            failureReason:
              payment.errorDescription ||
              payment.errorReason ||
              'Razorpay reported payment failed.',
            bankRrn: payment.bankRrn || null,
            amountRefundedPaise: payment.amountRefundedPaise || 0,
            refundStatusHint: payment.refundStatus || null,
            fetchRefundsFromRazorpay: true,
            sourceMetadata: { source: 'verify_endpoint', verifiedByUserId: userId },
          });
        } else {
          if (open && ['created', 'pending'].includes(open.status)) {
            await this.prisma.paymentAttempt
              .update({
                where: { id: open.id },
                data: {
                  razorpayPaymentId: dto.razorpayPaymentId,
                  razorpayOrderId:
                    payment.orderId || dto.razorpayOrderId || open.razorpayOrderId,
                  method: payment.method || open.method,
                  bankRrn: payment.bankRrn || open.bankRrn || null,
                  status: 'pending',
                  failureReason: `Payment is in "${payment.status}" state awaiting confirmation.`,
                },
              })
              .catch(() => {});
          }
          if (open?.subscriptionId) {
            await this.syncSubLockState(open.subscriptionId, {
              paymentStatus: 'PENDING',
              accessStatus: 'LOCKED',
            });
          }
        }
        throw new BadRequestException(
          `Payment is in "${payment.status}" status, expected captured. Platform access stays locked until settled.`,
        );
      }
      if (payment.currency && payment.currency !== 'INR') {
        throw new BadRequestException(`Unsupported currency: ${payment.currency}`);
      }
      if (
        dto.razorpayOrderId &&
        payment.orderId &&
        payment.orderId !== dto.razorpayOrderId
      ) {
        throw new BadRequestException(
          'Payment order reference mismatch on Razorpay verification.',
        );
      }
      if (
        payment.notes?.organizationId &&
        Number(payment.notes.organizationId) !== Number(organizationId)
      ) {
        throw new ForbiddenException('Payment does not belong to this organization');
      }

      // Resolve target subscription strictly within caller's organization
      let sub: any = null;
      if (dto.razorpaySubscriptionId) {
        sub = await this.prisma.subscription.findFirst({
          where: {
            organizationId: BigInt(organizationId),
            razorpaySubscriptionId: dto.razorpaySubscriptionId,
          },
          include: { plan: true },
        });
      } else if (dto.razorpayOrderId) {
        const attempt = await this.prisma.paymentAttempt.findFirst({
          where: {
            organizationId: BigInt(organizationId),
            razorpayOrderId: dto.razorpayOrderId,
          },
          include: { subscription: { include: { plan: true } } },
        });
        if (
          attempt &&
          this.razorpayOneTime &&
          attempt.gateway === 'razorpay'
        ) {
          throw new BadRequestException(
            'Order belongs to the subscription gateway and cannot be verified via the one-time gateway.',
          );
        }
        sub = attempt?.subscription || null;
      }
      if (!sub && dto.subscriptionDbId) {
        sub = await this.prisma.subscription.findFirst({
          where: {
            id: BigInt(dto.subscriptionDbId),
            organizationId: BigInt(organizationId),
          },
          include: { plan: true },
        });
      }

      if (!sub || !sub.plan) {
        throw new NotFoundException('Matching subscription record not found for your organization.');
      }

      const gst = this.calculatePlanAmounts(sub.plan);
      const paidPaise =
        typeof payment.amountPaise === 'number'
          ? payment.amountPaise
          : Math.round(Number(payment.amount || 0) * 100);
      if (paidPaise !== gst.amountPaise) {
        throw new BadRequestException(
          `Captured amount (${paidPaise} paise) does not match plan GST total (${gst.amountPaise} paise).`,
        );
      }
      if (
        payment.refundStatus === 'full' ||
        (typeof payment.amountRefundedPaise === 'number' &&
          payment.amountRefundedPaise >= paidPaise)
      ) {
        throw new BadRequestException(
          'Razorpay reports this payment has already been fully refunded.',
        );
      }

      const existingCaptured = await this.prisma.paymentAttempt.findFirst({
        where: {
          organizationId: BigInt(organizationId),
          razorpayPaymentId: dto.razorpayPaymentId,
          status: 'captured',
        },
        include: { invoices: true },
      });
      if (existingCaptured) {
        return {
          success: true,
          duplicate: true,
          subscription: sub,
          invoice: existingCaptured.invoices?.[0] || null,
        };
      }

      const now = new Date();
      const periodEnd = this.addBillingInterval(now, sub.plan.billingInterval);

      const result = await this.prisma.$transaction(async (tx) => {
        // Expire older trialing/active/past_due/unpaid/cancelled subscriptions on this organization so one active access exists
        await tx.subscription.updateMany({
          where: {
            organizationId: BigInt(organizationId),
            id: { not: sub.id },
            status: { in: ['trialing', 'active', 'past_due', 'unpaid', 'cancelled'] },
          },
          data: {
            status: 'expired',
            accessStatus: 'EXPIRED',
            autoPayStatus: 'CANCELLED',
            nextBillingAt: null,
            endedAt: now,
          },
        });

        const updatedSub = await tx.subscription.update({
          where: { id: sub.id },
          data: {
            userId: sub.userId || BigInt(userId),
            status: 'active',
            paymentStatus: 'PAID',
            autoPayStatus: isSubscriptionCheckout ? 'ACTIVE' : 'NOT_ENABLED',
            accessStatus: 'ACTIVE',
            refundStatus: null,
            manualAccessOverride: false,
            platformFeeAmount: gst.total,
            billingCycle: sub.plan.billingInterval || 'monthly',
            razorpayPlanId: sub.razorpayPlanId || sub.plan.razorpayPlanId || null,
            paymentMode: payment.method || sub.paymentMode || 'online',
            lastPaymentAt: now,
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
            paidThroughAt: periodEnd,
            nextBillingAt: isSubscriptionCheckout ? periodEnd : null,
            graceEndsAt: null,
            cancelAtPeriodEnd: false,
            cancelledAt: null,
            endedAt: null,
          },
          include: { plan: true },
        });

        let attempt = await tx.paymentAttempt.findFirst({
          where: {
            organizationId: BigInt(organizationId),
            subscriptionId: sub.id,
            status: { in: ['created', 'pending'] },
          },
          orderBy: { id: 'desc' },
        });

        if (attempt) {
          attempt = await tx.paymentAttempt.update({
            where: { id: attempt.id },
            data: {
              userId: attempt.userId || BigInt(userId),
              razorpayPaymentId: dto.razorpayPaymentId,
              razorpayOrderId: payment.orderId || dto.razorpayOrderId || attempt.razorpayOrderId,
              method: payment.method || null,
              bankRrn: payment.bankRrn || attempt.bankRrn || null,
              status: 'captured',
              failureCode: null,
              failureReason: null,
              paidAt: now,
              rawMetadata: { verifiedByUserId: userId } as any,
            },
          });
        } else {
          attempt = await tx.paymentAttempt.create({
            data: {
              organizationId: BigInt(organizationId),
              userId: BigInt(userId),
              subscriptionId: sub.id,
              planId: sub.planId,
              gateway: isSubscriptionCheckout ? 'razorpay' : 'razorpay_onetime',
              razorpayOrderId: payment.orderId || dto.razorpayOrderId || null,
              razorpayPaymentId: dto.razorpayPaymentId,
              razorpaySubscriptionId: sub.razorpaySubscriptionId,
              subtotal: gst.subtotal,
              gstAmount: gst.gstAmount,
              totalAmount: gst.total,
              currency: 'INR',
              method: payment.method || null,
              bankRrn: payment.bankRrn || null,
              status: 'captured',
              paidAt: now,
            },
          });
        }

        const invoice = await this.createSaaSInvoiceTx(tx, {
          organizationId,
          subscriptionId: Number(sub.id),
          paymentAttemptId: Number(attempt.id),
          plan: sub.plan,
          gst,
          razorpayPaymentId: dto.razorpayPaymentId,
          periodStart: now,
          periodEnd,
          paidAt: now,
        });

        return { subscription: updatedSub, attempt, invoice };
      });

      this.realtime.emitToOrg(organizationId, 'subscription:updated', {
        status: 'active',
        planCode: sub.plan.code,
        currentPeriodEnd: periodEnd,
      });

      return { success: true, ...result };
    } finally {
      this.inFlightVerifyLocks.delete(dto.razorpayPaymentId);
    }
  }

  private async syncSubAndAttemptRefundSummary(
    tx: any,
    attempt: any,
    options?: { isAutoReversal?: boolean; latestRefund?: any },
  ) {
    const allRefunds: any[] =
      typeof tx.refund?.findMany === 'function'
        ? await tx.refund.findMany({ where: { paymentAttemptId: attempt.id } })
        : options?.latestRefund
          ? [options.latestRefund]
          : [];

    let processedTotal = 0;
    let pendingTotal = 0;
    let hasFailed = false;
    for (const r of allRefunds) {
      const amt = Number(r.amount || 0);
      if (r.status === 'processed') processedTotal = this.round2(processedTotal + amt);
      else if (r.status === 'failed') hasFailed = true;
      else pendingTotal = this.round2(pendingTotal + amt);
    }

    const attemptTotal = Number(attempt.totalAmount || 0);
    const derivedRefundStatus =
      allRefunds.length === 0
        ? attempt.moneyDebited
          ? 'PENDING'
          : null
        : processedTotal >= attemptTotal && attemptTotal > 0
          ? 'PROCESSED'
          : pendingTotal > 0
            ? 'PENDING'
            : processedTotal > 0
              ? 'PARTIAL'
              : hasFailed
                ? 'FAILED'
                : 'NONE';

    const wasFailedPayment = Boolean(options?.isAutoReversal || attempt.status === 'failed');
    const isFullCapturedRefund =
      !wasFailedPayment &&
      attemptTotal > 0 &&
      processedTotal >= attemptTotal;

    const attemptData: any = {
      ...(typeof (attempt as any).refundedAmount !== 'undefined'
        ? { refundedAmount: processedTotal }
        : {}),
      ...(typeof (attempt as any).refundStatus !== 'undefined'
        ? { refundStatus: derivedRefundStatus }
        : {}),
      ...(wasFailedPayment && allRefunds.length > 0 && typeof (attempt as any).moneyDebited !== 'undefined'
        ? { moneyDebited: true }
        : {}),
    };
    if (isFullCapturedRefund) {
      attemptData.status = 'refunded';
    }

    if (
      Object.keys(attemptData).length > 0 &&
      typeof tx.paymentAttempt?.update === 'function'
    ) {
      await tx.paymentAttempt.update({
        where: { id: attempt.id },
        data: attemptData,
      });
    }

    if (isFullCapturedRefund && attempt.invoices?.[0] && typeof tx.invoice?.update === 'function') {
      await tx.invoice.update({
        where: { id: attempt.invoices[0].id },
        data: { status: 'refunded' },
      });
    }

    if (attempt.subscriptionId && typeof tx.subscription?.update === 'function') {
      const subData: any = {};
      if (derivedRefundStatus) subData.refundStatus = derivedRefundStatus;
      if (isFullCapturedRefund) {
        const newerCaptured =
          typeof tx.paymentAttempt?.findFirst === 'function'
            ? await tx.paymentAttempt.findFirst({
                where: {
                  subscriptionId: attempt.subscriptionId,
                  id: { not: attempt.id },
                  status: 'captured',
                },
              })
            : null;
        if (!newerCaptured) {
          subData.paymentStatus = 'REFUNDED';
          subData.accessStatus = 'LOCKED';
          subData.status = 'cancelled';
          subData.autoPayStatus = 'CANCELLED';
          subData.nextBillingAt = null;
          subData.endedAt = new Date();
        }
      }
      if (Object.keys(subData).length > 0) {
        await tx.subscription
          .update({
            where: { id: attempt.subscriptionId },
            data: subData,
          })
          .catch(() => {});
      }
    }

    return { processedTotal, pendingTotal, derivedRefundStatus, isFullCapturedRefund };
  }

  private async recordVerifiedFailureState(params: {
    organizationId: number;
    userId?: number | null;
    subscription?: any;
    attempt?: any;
    client?: RazorpayBaseClient;
    paymentId?: string | null;
    orderId?: string | null;
    rzpSubId?: string | null;
    gateway: 'razorpay' | 'razorpay_onetime';
    method?: string | null;
    failureCode?: string | null;
    failureReason?: string | null;
    bankRrn?: string | null;
    amountPaise?: number | null;
    amountRefundedPaise?: number;
    refundStatusHint?: string | null;
    moneyDebitedHint?: boolean;
    fetchRefundsFromRazorpay?: boolean;
    sourceMetadata?: Record<string, any>;
  }) {
    const orgId = BigInt(params.organizationId);
    const failureCode =
      params.failureCode?.trim().slice(0, 100) || 'PAYMENT_FAILED';
    const failureReason =
      params.failureReason?.trim().slice(0, 500) ||
      'Payment failed at Razorpay';

    let fetchedRefundItems: any[] = [];
    if (
      params.fetchRefundsFromRazorpay &&
      params.paymentId &&
      typeof params.client?.fetchPaymentRefunds === 'function'
    ) {
      const rfRes = await params.client
        .fetchPaymentRefunds(params.paymentId)
        .catch(() => null);
      if (Array.isArray(rfRes?.items)) {
        fetchedRefundItems = rfRes.items;
      }
    }

    const moneyDebited = Boolean(
      params.moneyDebitedHint ||
        (params.amountRefundedPaise && params.amountRefundedPaise > 0) ||
        params.refundStatusHint ||
        fetchedRefundItems.length > 0,
    );

    let attempt =
      params.attempt ||
      (params.paymentId
        ? await this.prisma.paymentAttempt.findFirst({
            where: {
              organizationId: orgId,
              razorpayPaymentId: params.paymentId,
            },
            orderBy: { id: 'desc' },
          })
        : null) ||
      (params.orderId || params.rzpSubId
        ? await this.prisma.paymentAttempt.findFirst({
            where: {
              organizationId: orgId,
              ...(params.orderId
                ? { razorpayOrderId: params.orderId }
                : { razorpaySubscriptionId: params.rzpSubId! }),
            },
            orderBy: { id: 'desc' },
          })
        : null);

    if (attempt && ['captured', 'refunded'].includes(attempt.status)) {
      return { recorded: false, reason: 'Payment attempt is already finalized.', attempt };
    }

    const sub =
      params.subscription ||
      (params.rzpSubId
        ? await this.prisma.subscription.findFirst({
            where: {
              organizationId: orgId,
              razorpaySubscriptionId: params.rzpSubId,
            },
            include: { plan: true },
          })
        : attempt?.subscriptionId
          ? await this.prisma.subscription.findUnique({
              where: { id: attempt.subscriptionId },
              include: { plan: true },
            })
          : null);

    const gst = sub?.plan
      ? this.calculatePlanAmounts(sub.plan)
      : params.amountPaise
        ? {
            subtotal: this.round2(params.amountPaise / 100),
            gstAmount: 0,
            total: this.round2(params.amountPaise / 100),
          }
        : { subtotal: 0, gstAmount: 0, total: 0 };

    if (attempt && ['created', 'pending', 'failed'].includes(attempt.status)) {
      attempt = await this.prisma.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          razorpayPaymentId: params.paymentId || attempt.razorpayPaymentId || null,
          razorpayOrderId: params.orderId || attempt.razorpayOrderId || null,
          method: params.method || attempt.method || null,
          bankRrn: params.bankRrn || attempt.bankRrn || null,
          moneyDebited: Boolean(attempt.moneyDebited || moneyDebited),
          status: 'failed',
          failureCode,
          failureReason,
          ...(params.sourceMetadata ? { rawMetadata: params.sourceMetadata as any } : {}),
        },
      });
    } else {
      attempt = await this.prisma.paymentAttempt.create({
        data: {
          organizationId: orgId,
          userId: params.userId ? BigInt(params.userId) : null,
          subscriptionId: sub?.id || null,
          planId: sub?.planId || null,
          gateway: attempt?.gateway || params.gateway,
          razorpayOrderId: params.orderId || null,
          razorpayPaymentId: params.paymentId || null,
          razorpaySubscriptionId: params.rzpSubId || null,
          subtotal: gst.subtotal,
          gstAmount: gst.gstAmount,
          totalAmount: gst.total,
          currency: 'INR',
          method: params.method || null,
          bankRrn: params.bankRrn || null,
          moneyDebited,
          refundStatus: moneyDebited ? 'PENDING' : null,
          status: 'failed',
          failureCode,
          failureReason,
          ...(params.sourceMetadata ? { rawMetadata: params.sourceMetadata as any } : {}),
        },
      });
    }

    let summaryRefundStatus: string | null = moneyDebited ? 'PENDING' : null;
    if (fetchedRefundItems.length > 0) {
      let lastSaved: any = null;
      for (const item of fetchedRefundItems) {
        const rid = item?.id ? String(item.id) : null;
        const rStatus = String(item?.status || 'pending').toLowerCase();
        const rAmt = this.round2(
          Number(item?.amount || params.amountRefundedPaise || 0) / 100 ||
            Number(attempt.totalAmount || 0),
        );
        if (rid) {
          const existingRf = await this.prisma.refund.findUnique({
            where: { razorpayRefundId: rid },
          });
          lastSaved = existingRf
            ? await this.prisma.refund.update({
                where: { id: existingRf.id },
                data: {
                  amount: rAmt,
                  status: rStatus,
                  refundType: 'auto_reversal',
                  processedAt: rStatus === 'processed' ? existingRf.processedAt || new Date() : null,
                },
              })
            : await this.prisma.refund.create({
                data: {
                  organizationId: orgId,
                  paymentAttemptId: attempt.id,
                  razorpayRefundId: rid,
                  amount: rAmt,
                  refundType: 'auto_reversal',
                  reason:
                    'Automatic bank/Razorpay reversal for failed payment with debit',
                  status: rStatus,
                  processedAt: rStatus === 'processed' ? new Date() : null,
                },
              });
        }
      }
      const synced = await this.syncSyncOrTxSummary(attempt, true, lastSaved);
      summaryRefundStatus = synced.derivedRefundStatus;
    } else if (moneyDebited) {
      const processedRupees = params.amountRefundedPaise
        ? this.round2(params.amountRefundedPaise / 100)
        : 0;
      const fallbackRefundStatus =
        params.refundStatusHint === 'full'
          ? 'PROCESSED'
          : params.refundStatusHint === 'partial'
            ? 'PARTIAL'
            : 'PENDING';
      summaryRefundStatus = fallbackRefundStatus;
      attempt = await this.prisma.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          moneyDebited: true,
          refundedAmount: processedRupees,
          refundStatus: fallbackRefundStatus,
        },
      });
    }

    if (sub) {
      if (['unpaid', 'created'].includes(sub.status)) {
        await this.syncSubLockState(sub.id, {
          status: 'unpaid',
          paymentStatus: 'FAILED',
          accessStatus: 'LOCKED',
          ...(summaryRefundStatus ? { refundStatus: summaryRefundStatus } : {}),
        });
      } else if (
        ['active', 'authenticated', 'past_due'].includes(sub.status) &&
        params.gateway === 'razorpay' &&
        params.rzpSubId &&
        sub.razorpaySubscriptionId === params.rzpSubId
      ) {
        const graceEndsAt =
          sub.graceEndsAt || this.addDays(new Date(), sub.plan?.graceDays ?? 3);
        await this.syncSubLockState(sub.id, {
          status: 'past_due',
          paymentStatus: 'PAST_DUE',
          accessStatus: 'PAYMENT_OVERDUE',
          graceEndsAt,
          ...(summaryRefundStatus ? { refundStatus: summaryRefundStatus } : {}),
        });
        this.realtime.emitToOrg(params.organizationId, 'subscription:updated', {
          status: 'past_due',
          graceEndsAt,
        });
      } else if (summaryRefundStatus) {
        await this.syncSubLockState(sub.id, { refundStatus: summaryRefundStatus });
      }
    }

    return {
      recorded: true,
      attemptId: Number(attempt.id),
      status: 'failed',
      moneyDebited,
      refundStatus: summaryRefundStatus,
      attempt,
    };
  }

  private async syncSyncOrTxSummary(
    attempt: any,
    isAutoReversal: boolean,
    latestRefund?: any,
  ) {
    return this.syncSubAndAttemptRefundSummary(this.prisma, attempt, {
      isAutoReversal,
      latestRefund,
    });
  }

  /**
   * Persist & Razorpay-verify payment checkout failures within caller's organization.
   */
  async recordPaymentFailure(
    organizationId: number,
    userId: number,
    dto: RecordPaymentFailureDto,
  ) {
    if (
      !dto.razorpayOrderId &&
      !dto.razorpaySubscriptionId &&
      !dto.razorpayPaymentId
    ) {
      throw new BadRequestException(
        'At least one of razorpayOrderId, razorpaySubscriptionId, or razorpayPaymentId is required.',
      );
    }

    const resolvedGateway: 'razorpay' | 'razorpay_onetime' =
      dto.gateway ||
      (dto.razorpaySubscriptionId ? 'razorpay' : 'razorpay_onetime');
    const client: RazorpayBaseClient =
      resolvedGateway === 'razorpay_onetime'
        ? this.getOneTimeGateway()
        : this.razorpay;

    let verifiedPayment: any = null;
    if (
      dto.razorpayPaymentId &&
      typeof client?.fetchPayment === 'function' &&
      client.isLive()
    ) {
      verifiedPayment = await client
        .fetchPayment(dto.razorpayPaymentId)
        .catch(() => null);
    }

    if (verifiedPayment?.status === 'captured') {
      await this.reconcileOrganizationSubscription(organizationId, {
        razorpaySubscriptionId:
          dto.razorpaySubscriptionId || verifiedPayment.subscriptionId || undefined,
        razorpayOrderId:
          dto.razorpayOrderId || verifiedPayment.orderId || undefined,
      }).catch(() => null);
      return {
        recorded: false,
        actualStatus: 'captured',
        reason: 'Razorpay verified payment as captured.',
      };
    }

    if (verifiedPayment?.status === 'authorized') {
      const orgId = BigInt(organizationId);
      const open = await this.prisma.paymentAttempt.findFirst({
        where: {
          organizationId: orgId,
          ...(dto.razorpayPaymentId
            ? { razorpayPaymentId: dto.razorpayPaymentId }
            : dto.razorpayOrderId
              ? { razorpayOrderId: dto.razorpayOrderId }
              : { razorpaySubscriptionId: dto.razorpaySubscriptionId }),
        },
        orderBy: { id: 'desc' },
      });
      if (open && ['created', 'pending'].includes(open.status)) {
        await this.prisma.paymentAttempt.update({
          where: { id: open.id },
          data: {
            razorpayPaymentId: dto.razorpayPaymentId || open.razorpayPaymentId,
            razorpayOrderId:
              verifiedPayment.orderId || dto.razorpayOrderId || open.razorpayOrderId,
            method: verifiedPayment.method || open.method,
            bankRrn: verifiedPayment.bankRrn || dto.bankRrn || open.bankRrn || null,
            status: 'pending',
            failureReason: 'Payment authorized by bank; awaiting Razorpay capture.',
          },
        });
      }
      if (open?.subscriptionId) {
        await this.syncSubLockState(open.subscriptionId, {
          paymentStatus: 'PENDING',
          accessStatus: 'LOCKED',
        });
      }
      return {
        recorded: true,
        status: 'pending',
        actualStatus: 'authorized',
      };
    }

    const res = await this.recordVerifiedFailureState({
      organizationId,
      userId,
      client,
      paymentId: dto.razorpayPaymentId || null,
      orderId: verifiedPayment?.orderId || dto.razorpayOrderId || null,
      rzpSubId:
        dto.razorpaySubscriptionId || verifiedPayment?.subscriptionId || null,
      gateway: resolvedGateway,
      method: verifiedPayment?.method || null,
      failureCode: verifiedPayment?.errorCode || dto.failureCode || 'CHECKOUT_FAILED',
      failureReason:
        verifiedPayment?.errorDescription ||
        verifiedPayment?.errorReason ||
        dto.failureReason ||
        'Customer checkout payment failed',
      bankRrn: verifiedPayment?.bankRrn || dto.bankRrn || null,
      amountPaise: verifiedPayment?.amountPaise || null,
      amountRefundedPaise: verifiedPayment?.amountRefundedPaise || 0,
      refundStatusHint: verifiedPayment?.refundStatus || null,
      moneyDebitedHint: Boolean(dto.moneyDebited),
      fetchRefundsFromRazorpay: Boolean(
        dto.razorpayPaymentId &&
          (verifiedPayment?.status === 'failed' ||
            verifiedPayment?.amountRefundedPaise > 0 ||
            verifiedPayment?.refundStatus ||
            dto.moneyDebited),
      ),
      sourceMetadata: {
        source: 'client_checkout',
        reportedByUserId: userId,
        razorpayVerifiedStatus: verifiedPayment?.status || null,
      },
    });

    return {
      recorded: res.recorded,
      attemptId: res.attempt ? Number(res.attempt.id) : undefined,
      status: 'failed',
      moneyDebited: res.moneyDebited ?? false,
      refundStatus: res.refundStatus ?? null,
    };
  }

  async changePlan(organizationId: number, userId: number, dto: ChangePlanDto) {
    const current = await this.prisma.subscription.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        status: { in: ['active', 'trialing', 'past_due', 'authenticated'] },
      },
      include: { plan: true },
      orderBy: { id: 'desc' },
    });

    const targetPlan = await this.prisma.plan.findUnique({
      where: { id: BigInt(dto.targetPlanId) },
    });
    if (!targetPlan) throw new NotFoundException('Target plan not found');
    if (targetPlan.isDraft || !targetPlan.isActive) {
      throw new BadRequestException('Target plan is not active yet.');
    }

    if (current && Number(current.planId) === Number(targetPlan.id) && current.status === 'active') {
      throw new BadRequestException('Organization is already subscribed to this plan.');
    }

    // Per Razorpay docs: PATCH /v1/subscriptions/:id fails on UPI mandates (BAD_REQUEST_ERROR).
    // Also trial upgrades or cross-interval changes require creating a clean new checkout.
    const mustReCheckout =
      !current ||
      current.status === 'trialing' ||
      !current.razorpaySubscriptionId ||
      current.paymentMode === 'upi' ||
      current.plan?.billingInterval !== targetPlan.billingInterval ||
      dto.preferredMode === 'order';

    if (mustReCheckout) {
      if (current?.razorpaySubscriptionId && this.razorpay.isLive()) {
        await this.razorpay
          .cancelSubscription(current.razorpaySubscriptionId, !dto.cancelOldImmediately)
          .catch((e) =>
            this.logger.warn(
              `Non-fatal cancel on old subscription ${current.razorpaySubscriptionId}: ${e.message}`,
            ),
          );
      }
      if (current && dto.cancelOldImmediately) {
        await this.prisma.subscription.update({
          where: { id: current.id },
          data: { status: 'cancelled', cancelledAt: new Date(), endedAt: new Date() },
        });
      } else if (current) {
        await this.prisma.subscription.update({
          where: { id: current.id },
          data: { cancelAtPeriodEnd: true, cancelledAt: new Date() },
        });
      }

      const checkout = await this.subscribe(organizationId, userId, {
        planId: dto.targetPlanId,
        preferredMode: dto.preferredMode,
      });

      return {
        requiresNewCheckout: true,
        reason:
          current?.paymentMode === 'upi'
            ? 'UPI Autopay mandates cannot be updated in-place; previous subscription scheduled to end and new checkout initialized.'
            : 'New checkout initialized for the selected plan.',
        ...checkout,
      };
    }

    const rzpTargetPlanId = await this.ensureRazorpayPlan(targetPlan);
    await this.razorpay.updateSubscription(current.razorpaySubscriptionId!, {
      planId: rzpTargetPlanId,
      scheduleChangeAt: 'cycle_end',
    });

    const updated = await this.prisma.subscription.update({
      where: { id: current.id },
      data: {
        metadata: {
          ...((current.metadata as any) || {}),
          scheduledPlanId: Number(targetPlan.id),
          scheduledPlanCode: targetPlan.code,
          scheduledAt: new Date().toISOString(),
        } as any,
      },
      include: { plan: true },
    });

    return {
      requiresNewCheckout: false,
      scheduledAtCycleEnd: true,
      subscription: updated,
      targetPlan: this.formatPlan(targetPlan),
    };
  }

  async cancelSubscription(organizationId: number, dto: CancelSubscriptionDto) {
    const sub = await this.prisma.subscription.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        status: { in: ['active', 'trialing', 'past_due', 'authenticated'] },
      },
      orderBy: { id: 'desc' },
    });
    if (!sub) {
      throw new NotFoundException('No active or trialing subscription found to cancel.');
    }
    if (sub.billingProvider === 'razorpay_onetime' && !sub.razorpaySubscriptionId) {
      throw new BadRequestException(
        'One-time Pay Once passes do not have an active AutoPay mandate to cancel.',
      );
    }

    const cancelAtEnd = dto.cancelAtPeriodEnd !== false;
    if (sub.razorpaySubscriptionId && this.razorpay.isLive()) {
      await this.razorpay
        .cancelSubscription(sub.razorpaySubscriptionId, cancelAtEnd)
        .catch((err) =>
          this.logger.warn(`Razorpay cancel warning (${sub.razorpaySubscriptionId}): ${err.message}`),
        );
    }

    const now = new Date();
    const effectiveEnd = sub.paidThroughAt || sub.currentPeriodEnd;
    const hasRemainingPaidPeriod =
      (!sub.paymentStatus || sub.paymentStatus === 'PAID') &&
      Boolean(effectiveEnd && effectiveEnd.getTime() >= now.getTime());

    // Stop future AutoPay deductions without revoking already-paid platform access!
    const updated = await this.prisma.subscription.update({
      where: { id: sub.id },
      data: {
        status: 'cancelled',
        autoPayStatus: 'CANCELLED',
        cancelAtPeriodEnd: true,
        cancelledAt: now,
        nextBillingAt: null,
        accessStatus: hasRemainingPaidPeriod
          ? 'ACTIVE'
          : sub.paymentStatus === 'PAID'
            ? 'EXPIRED'
            : 'LOCKED',
        endedAt: hasRemainingPaidPeriod ? null : now,
        metadata: {
          ...((sub.metadata as any) || {}),
          cancellationReason: dto.reason || 'Customer requested AutoPay cancellation',
          requestedCancelAtPeriodEnd: cancelAtEnd,
        } as any,
      },
      include: { plan: true },
    });

    this.realtime.emitToOrg(organizationId, 'subscription:updated', {
      status: updated.status,
      autoPayStatus: updated.autoPayStatus,
      accessStatus: updated.accessStatus,
      cancelAtPeriodEnd: updated.cancelAtPeriodEnd,
    });

    return { success: true, subscription: updated };
  }

  // ==========================================
  // PAYMENTS & INVOICES (CUSTOMER)
  // ==========================================

  async listCustomerPayments(organizationId: number) {
    return this.prisma.paymentAttempt.findMany({
      where: { organizationId: BigInt(organizationId) },
      include: { plan: true, refunds: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async listCustomerInvoices(organizationId: number) {
    return this.prisma.invoice.findMany({
      where: {
        organizationId: BigInt(organizationId),
        invoiceType: 'saas_subscription',
      },
      include: { subscription: { include: { plan: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getInvoiceForPdf(
    invoiceId: number,
    requesterOrgId: number,
    requesterRole: string,
  ): Promise<InvoicePdfInput> {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: BigInt(invoiceId) },
      include: {
        organization: true,
        subscription: { include: { plan: true } },
      },
    });
    if (!invoice) throw new NotFoundException('Invoice not found');

    if (
      requesterRole !== 'super_admin' &&
      Number(invoice.organizationId) !== Number(requesterOrgId)
    ) {
      throw new ForbiddenException('You do not have access to this invoice');
    }

    return {
      invoiceNumber: invoice.invoiceNumber,
      invoiceType: invoice.invoiceType,
      status: invoice.status,
      issuedAt: invoice.createdAt,
      paidAt: invoice.paidAt,
      currency: invoice.currency,
      subtotal: Number(invoice.subtotal),
      gstRate: invoice.gstRate ? Number(invoice.gstRate) : 18,
      cgst: Number(invoice.cgst),
      sgst: Number(invoice.sgst),
      igst: Number(invoice.igst),
      tax: Number(invoice.tax),
      total: Number(invoice.total),
      customerGstin: invoice.customerGstin || invoice.organization.gstin,
      billingName: invoice.billingName || invoice.organization.billingName || invoice.organization.name,
      billingAddress: invoice.billingAddress || invoice.organization.billingAddress,
      razorpayPaymentId: invoice.razorpayPaymentId,
      organizationName: invoice.organization.name,
      planName: invoice.subscription?.plan?.name || null,
      billingInterval: invoice.subscription?.plan?.billingInterval || null,
      periodStart: invoice.subscription?.currentPeriodStart || null,
      periodEnd: invoice.subscription?.currentPeriodEnd || null,
      lineItems: Array.isArray(invoice.lineItems) ? (invoice.lineItems as any) : null,
    };
  }

  // ==========================================
  // RAZORPAY SAAS WEBHOOKS (FAIL-CLOSED + PERSISTENT IDEMPOTENCY)
  // ==========================================

  /**
   * Subscription Billing Webhook (/api/v1/billing/razorpay/webhook)
   * Verified strictly with RAZORPAY_WEBHOOK_SECRET.
   */
  async handleRazorpayWebhook(
    payload: any,
    rawBody: Buffer,
    signature: string,
    eventIdHeader?: string,
  ) {
    return this.processWebhookForGateway(
      'razorpay',
      this.razorpay,
      payload,
      rawBody,
      signature,
      eventIdHeader,
      (eventType, body) => this.dispatchSubscriptionWebhookEvent(eventType, body),
    );
  }

  /**
   * One-Time Customer Payment Webhook (/api/v1/billing/onetime/webhook)
   * Verified strictly with RAZORPAY_ONETIME_WEBHOOK_SECRET.
   */
  async handleOneTimeWebhook(
    payload: any,
    rawBody: Buffer,
    signature: string,
    eventIdHeader?: string,
  ) {
    return this.processWebhookForGateway(
      'razorpay_onetime',
      this.getOneTimeGateway(),
      payload,
      rawBody,
      signature,
      eventIdHeader,
      (eventType, body) => this.dispatchOneTimeWebhookEvent(eventType, body),
    );
  }

  private async processWebhookForGateway(
    provider: 'razorpay' | 'razorpay_onetime',
    client: RazorpayBaseClient,
    payload: any,
    rawBody: Buffer,
    signature: string,
    eventIdHeader: string | undefined,
    dispatchFn: (eventType: string, body: any) => Promise<void>,
  ) {
    if (!client.verifyWebhookSignature(rawBody, signature || '')) {
      this.logger.warn(
        `Rejected ${provider} webhook: invalid or unconfigured signature`,
      );
      throw new UnauthorizedException('Invalid Razorpay webhook signature');
    }

    const eventType = String(payload?.event || '').trim();
    if (!eventType) {
      throw new BadRequestException('Missing Razorpay webhook event type');
    }

    const eventId =
      eventIdHeader?.trim() ||
      String(payload?.id || '').trim() ||
      `sha256:${createHash('sha256').update(rawBody).digest('hex')}`;

    const existingEvent = await this.prisma.webhookEvent.findUnique({
      where: { provider_eventId: { provider, eventId } },
    });
    if (existingEvent && existingEvent.status === 'processed') {
      this.logger.log(
        `Duplicate ${provider} webhook ignored (${eventType}, ${eventId})`,
      );
      return { received: true, duplicate: true, eventId, provider };
    }

    await this.prisma.webhookEvent.upsert({
      where: { provider_eventId: { provider, eventId } },
      create: {
        provider,
        eventId,
        eventType,
        status: 'processing',
        payload,
      },
      update: {
        eventType,
        status: 'processing',
        payload,
        errorMessage: null,
      },
    });

    try {
      await dispatchFn(eventType, payload);

      await this.prisma.webhookEvent.update({
        where: { provider_eventId: { provider, eventId } },
        data: { status: 'processed', processedAt: new Date() },
      });

      return { received: true, eventType, eventId, provider };
    } catch (err: any) {
      await this.prisma.webhookEvent
        .update({
          where: { provider_eventId: { provider, eventId } },
          data: {
            status: 'failed',
            errorMessage: err?.message || 'Webhook processing error',
          },
        })
        .catch(() => {});
      throw err;
    }
  }

  private async dispatchOneTimeWebhookEvent(eventType: string, payload: any) {
    const payEntity = payload?.payload?.payment?.entity;
    const orderEntity = payload?.payload?.order?.entity;
    const refundEntity = payload?.payload?.refund?.entity;

    switch (eventType) {
      case 'payment.authorized': {
        this.logger.log(
          `One-time payment authorized (${payEntity?.id || 'unknown'}), awaiting capture.`,
        );
        break;
      }

      case 'payment.captured':
      case 'order.paid': {
        const orderId = payEntity?.order_id || orderEntity?.id;
        if (orderId && payEntity?.id) {
          const attempt = await this.prisma.paymentAttempt.findFirst({
            where: { razorpayOrderId: orderId, gateway: 'razorpay_onetime' },
            include: { subscription: { include: { plan: true } } },
          });
          if (attempt?.subscription && attempt.status !== 'captured') {
            await this.handleOrderPaymentCaptured(attempt, payEntity);
          }
        }
        break;
      }

      case 'payment.failed': {
        if (payEntity) {
          await this.handlePaymentFailed(payEntity, undefined, 'razorpay_onetime');
        }
        break;
      }

      case 'refund.created':
      case 'refund.processed':
      case 'refund.failed': {
        if (refundEntity) {
          await this.handleRefundWebhook(refundEntity, eventType, 'razorpay_onetime');
        }
        break;
      }

      default:
        this.logger.log(
          `Unhandled or ignored one-time webhook event: ${eventType}`,
        );
        break;
    }
  }

  private async dispatchSubscriptionWebhookEvent(
    eventType: string,
    payload: any,
  ) {
    const subEntity = payload?.payload?.subscription?.entity;
    const payEntity = payload?.payload?.payment?.entity;
    const refundEntity = payload?.payload?.refund?.entity;

    const rzpSubId: string | undefined =
      subEntity?.id || payEntity?.subscription_id || undefined;

    switch (eventType) {
      case 'subscription.authenticated': {
          if (rzpSubId) {
            await this.prisma.subscription.updateMany({
              where: { razorpaySubscriptionId: rzpSubId },
              data: {
                status: 'authenticated',
                ...(payEntity?.method ? { paymentMode: payEntity.method } : {}),
              },
            });
          }
          break;
        }

        case 'subscription.activated': {
          if (rzpSubId) {
            const periodStart = subEntity?.current_start
              ? new Date(Number(subEntity.current_start) * 1000)
              : new Date();
            const periodEnd = subEntity?.current_end
              ? new Date(Number(subEntity.current_end) * 1000)
              : undefined;
            const matched = await this.prisma.subscription.findFirst({
              where: { razorpaySubscriptionId: rzpSubId },
            });
            if (matched) {
              const hasConfirmedPayment =
                matched.paymentStatus === 'PAID' ||
                matched.paymentStatus === undefined ||
                Number(subEntity?.paid_count || 0) > 0;
              await this.prisma.subscription.update({
                where: { id: matched.id },
                data: {
                  status: hasConfirmedPayment ? 'active' : 'authenticated',
                  autoPayStatus: matched.cancelAtPeriodEnd ? 'CANCELLED' : 'ACTIVE',
                  ...(matched.paymentStatus !== undefined
                    ? {
                        accessStatus: hasConfirmedPayment ? 'ACTIVE' : 'LOCKED',
                        ...(hasConfirmedPayment ? { paymentStatus: 'PAID' } : {}),
                      }
                    : {}),
                  currentPeriodStart: periodStart,
                  ...(periodEnd
                    ? {
                        currentPeriodEnd: periodEnd,
                        ...(matched.paymentStatus !== undefined
                          ? {
                              paidThroughAt: periodEnd,
                              nextBillingAt: matched.cancelAtPeriodEnd
                                ? null
                                : periodEnd,
                            }
                          : {}),
                      }
                    : {}),
                  graceEndsAt: null,
                },
              });
              if (hasConfirmedPayment) {
                this.realtime.emitToOrg(Number(matched.organizationId), 'subscription:updated', {
                  status: 'active',
                });
              }
            }
          }
          break;
        }

        case 'subscription.charged': {
          if (rzpSubId) {
            await this.handleSubscriptionCharged(rzpSubId, subEntity, payEntity);
          }
          break;
        }

        case 'subscription.pending': {
          if (rzpSubId) {
            const matched = await this.prisma.subscription.findFirst({
              where: { razorpaySubscriptionId: rzpSubId },
              include: { plan: true },
            });
            if (matched) {
              const now = new Date();
              const graceEndsAt =
                matched.graceEndsAt ||
                this.addDays(now, matched.plan?.graceDays ?? 3);
              await this.prisma.subscription.update({
                where: { id: matched.id },
                data: {
                  status: 'past_due',
                  graceEndsAt,
                  ...(matched.paymentStatus !== undefined
                    ? { paymentStatus: 'PAST_DUE', accessStatus: 'PAYMENT_OVERDUE' }
                    : {}),
                },
              });
              this.realtime.emitToOrg(Number(matched.organizationId), 'subscription:updated', {
                status: 'past_due',
                graceEndsAt,
              });
            }
          }
          break;
        }

        case 'subscription.halted': {
          if (rzpSubId) {
            const matched = await this.prisma.subscription.findFirst({
              where: { razorpaySubscriptionId: rzpSubId },
            });
            if (matched) {
              await this.prisma.subscription.update({
                where: { id: matched.id },
                data: {
                  status: 'halted',
                  endedAt: new Date(),
                  ...(matched.paymentStatus !== undefined
                    ? { paymentStatus: 'FAILED', accessStatus: 'EXPIRED' }
                    : {}),
                },
              });
              this.realtime.emitToOrg(Number(matched.organizationId), 'subscription:updated', {
                status: 'halted',
              });
            }
          }
          break;
        }

        case 'subscription.cancelled': {
          if (rzpSubId) {
            const matched = await this.prisma.subscription.findFirst({
              where: { razorpaySubscriptionId: rzpSubId },
            });
            if (matched) {
              const now = new Date();
              const effectiveEnd =
                matched.paidThroughAt || matched.currentPeriodEnd;
              const hasRemainingPaid =
                (!matched.paymentStatus || matched.paymentStatus === 'PAID') &&
                Boolean(effectiveEnd && effectiveEnd.getTime() >= now.getTime());

              await this.prisma.subscription.update({
                where: { id: matched.id },
                data: {
                  status: 'cancelled',
                  cancelAtPeriodEnd: true,
                  cancelledAt: matched.cancelledAt || now,
                  nextBillingAt: null,
                  ...(typeof (matched as any).autoPayStatus !== 'undefined'
                    ? { autoPayStatus: 'CANCELLED' }
                    : {}),
                  ...(matched.paymentStatus !== undefined
                    ? {
                        accessStatus: hasRemainingPaid
                          ? 'ACTIVE'
                          : matched.paymentStatus === 'PAID'
                            ? 'EXPIRED'
                            : 'LOCKED',
                      }
                    : {}),
                  endedAt: hasRemainingPaid ? null : now,
                },
              });
              this.realtime.emitToOrg(Number(matched.organizationId), 'subscription:updated', {
                status: 'cancelled',
                autoPayStatus: 'CANCELLED',
                accessStatus: hasRemainingPaid ? 'ACTIVE' : 'EXPIRED',
              });
            }
          }
          break;
        }

        case 'subscription.completed': {
          if (rzpSubId) {
            const matched = await this.prisma.subscription.findFirst({
              where: { razorpaySubscriptionId: rzpSubId },
            });
            if (matched) {
              const now = new Date();
              const effectiveEnd =
                matched.paidThroughAt || matched.currentPeriodEnd;
              const hasRemainingPaid =
                (!matched.paymentStatus || matched.paymentStatus === 'PAID') &&
                Boolean(effectiveEnd && effectiveEnd.getTime() >= now.getTime());

              await this.prisma.subscription.update({
                where: { id: matched.id },
                data: {
                  status: hasRemainingPaid ? 'cancelled' : 'expired',
                  nextBillingAt: null,
                  ...(typeof (matched as any).autoPayStatus !== 'undefined'
                    ? { autoPayStatus: 'CANCELLED' }
                    : {}),
                  ...(matched.paymentStatus !== undefined
                    ? { accessStatus: hasRemainingPaid ? 'ACTIVE' : 'EXPIRED' }
                    : {}),
                  endedAt: hasRemainingPaid ? null : now,
                },
              });
              this.realtime.emitToOrg(Number(matched.organizationId), 'subscription:updated', {
                status: hasRemainingPaid ? 'cancelled' : 'expired',
                autoPayStatus: 'CANCELLED',
                accessStatus: hasRemainingPaid ? 'ACTIVE' : 'EXPIRED',
              });
            }
          }
          break;
        }

        case 'payment.failed': {
          if (payEntity) {
            await this.handlePaymentFailed(payEntity, rzpSubId, 'razorpay');
          }
          break;
        }

        case 'payment.captured': {
          if (
            payEntity?.order_id &&
            payEntity?.notes?.type === 'saas_subscription' &&
            payEntity?.id
          ) {
            const attempt = await this.prisma.paymentAttempt.findFirst({
              where: { razorpayOrderId: payEntity.order_id, gateway: 'razorpay' },
              include: { subscription: { include: { plan: true } } },
            });
            if (attempt?.subscription && attempt.status !== 'captured') {
              await this.handleOrderPaymentCaptured(attempt, payEntity);
            }
          }
          break;
        }

        case 'refund.created':
        case 'refund.processed':
        case 'refund.failed': {
          if (refundEntity) {
            await this.handleRefundWebhook(refundEntity, eventType, 'razorpay');
          }
          break;
        }

        default:
          this.logger.log(`Unhandled Razorpay webhook event ignored cleanly: ${eventType}`);
          break;
    }
  }

  private async handleSubscriptionCharged(
    rzpSubId: string,
    subEntity: any,
    payEntity: any,
  ) {
    const sub = await this.prisma.subscription.findFirst({
      where: { razorpaySubscriptionId: rzpSubId },
      include: { plan: true },
    });
    if (!sub || !sub.plan) return;

    const paymentId = payEntity?.id ? String(payEntity.id) : null;
    const now = new Date();
    const periodStart = subEntity?.current_start
      ? new Date(Number(subEntity.current_start) * 1000)
      : now;
    const periodEnd = subEntity?.current_end
      ? new Date(Number(subEntity.current_end) * 1000)
      : this.addBillingInterval(periodStart, sub.plan.billingInterval);

    const gst = this.calculatePlanAmounts(sub.plan);

    await this.prisma.$transaction(async (tx) => {
      await tx.subscription.updateMany({
        where: {
          organizationId: sub.organizationId,
          id: { not: sub.id },
          status: { in: ['trialing', 'active', 'past_due', 'unpaid', 'cancelled'] },
        },
        data: {
          status: 'expired',
          accessStatus: 'EXPIRED',
          autoPayStatus: 'CANCELLED',
          nextBillingAt: null,
          endedAt: now,
        },
      });

      await tx.subscription.update({
        where: { id: sub.id },
        data: {
          status: 'active',
          paymentStatus: 'PAID',
          autoPayStatus: sub.cancelAtPeriodEnd ? 'CANCELLED' : 'ACTIVE',
          accessStatus: 'ACTIVE',
          refundStatus: null,
          manualAccessOverride: false,
          platformFeeAmount: gst.total,
          billingCycle: sub.plan.billingInterval || 'monthly',
          lastPaymentAt: now,
          paymentMode: payEntity?.method || sub.paymentMode || 'online',
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          paidThroughAt: periodEnd,
          nextBillingAt: sub.cancelAtPeriodEnd ? null : periodEnd,
          graceEndsAt: null,
          endedAt: null,
        },
      });

      if (paymentId) {
        const paidRupees = payEntity?.amount
          ? this.round2(Number(payEntity.amount) / 100)
          : gst.total;

        let attempt = await tx.paymentAttempt.findFirst({
          where: { razorpayPaymentId: paymentId },
        });
        if (!attempt) {
          attempt = await tx.paymentAttempt.create({
            data: {
              organizationId: sub.organizationId,
              userId: sub.userId || null,
              subscriptionId: sub.id,
              planId: sub.planId,
              gateway: 'razorpay',
              razorpayOrderId: payEntity?.order_id || null,
              razorpayPaymentId: paymentId,
              razorpaySubscriptionId: rzpSubId,
              subtotal: gst.subtotal,
              gstAmount: gst.gstAmount,
              totalAmount: paidRupees,
              currency: 'INR',
              method: payEntity?.method || null,
              status: 'captured',
              paidAt: now,
            },
          });
        } else if (attempt.status !== 'captured') {
          attempt = await tx.paymentAttempt.update({
            where: { id: attempt.id },
            data: {
              status: 'captured',
              paidAt: now,
              method: payEntity?.method || attempt.method,
            },
          });
        }

        await this.createSaaSInvoiceTx(tx, {
          organizationId: Number(sub.organizationId),
          subscriptionId: Number(sub.id),
          paymentAttemptId: Number(attempt.id),
          plan: sub.plan,
          gst: { ...gst, total: paidRupees },
          razorpayPaymentId: paymentId,
          periodStart,
          periodEnd,
          paidAt: now,
        });
      }
    });

    this.realtime.emitToOrg(Number(sub.organizationId), 'subscription:updated', {
      status: 'active',
      currentPeriodEnd: periodEnd,
    });
  }

  private async handleOrderPaymentCaptured(attempt: any, payEntity: any) {
    const sub = attempt.subscription;
    if (!sub || !sub.plan) return;
    if (payEntity?.currency && payEntity.currency !== 'INR') {
      throw new BadRequestException(`Unsupported webhook currency: ${payEntity.currency}`);
    }

    const now = new Date();
    const periodEnd = this.addBillingInterval(now, sub.plan.billingInterval);
    const gst = this.calculatePlanAmounts(sub.plan);
    const paidPaise = Number(payEntity?.amount || 0);
    if (paidPaise > 0 && paidPaise !== gst.amountPaise) {
      throw new BadRequestException(
        `Webhook captured amount (${paidPaise} paise) does not match plan GST total (${gst.amountPaise} paise).`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.subscription.updateMany({
        where: {
          organizationId: sub.organizationId,
          id: { not: sub.id },
          status: { in: ['trialing', 'active', 'past_due', 'unpaid', 'cancelled'] },
        },
        data: {
          status: 'expired',
          accessStatus: 'EXPIRED',
          autoPayStatus: 'CANCELLED',
          nextBillingAt: null,
          endedAt: now,
        },
      });
      await tx.subscription.update({
        where: { id: sub.id },
        data: {
          status: 'active',
          paymentStatus: 'PAID',
          autoPayStatus: 'NOT_ENABLED',
          accessStatus: 'ACTIVE',
          refundStatus: null,
          manualAccessOverride: false,
          platformFeeAmount: gst.total,
          billingCycle: sub.plan.billingInterval || 'monthly',
          lastPaymentAt: now,
          paymentMode: payEntity.method || 'one_time_order',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          paidThroughAt: periodEnd,
          nextBillingAt: null,
          cancelAtPeriodEnd: false,
          cancelledAt: null,
          graceEndsAt: null,
          endedAt: null,
        },
      });
      await tx.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          razorpayPaymentId: payEntity.id,
          method: payEntity.method || null,
          status: 'captured',
          paidAt: now,
        },
      });
      await this.createSaaSInvoiceTx(tx, {
        organizationId: Number(sub.organizationId),
        subscriptionId: Number(sub.id),
        paymentAttemptId: Number(attempt.id),
        plan: sub.plan,
        gst,
        razorpayPaymentId: payEntity.id,
        periodStart: now,
        periodEnd,
        paidAt: now,
      });
    });

    this.realtime.emitToOrg(Number(sub.organizationId), 'subscription:updated', {
      status: 'active',
      planCode: sub.plan.code,
      currentPeriodEnd: periodEnd,
    });
  }

  private async handlePaymentFailed(
    payEntity: any,
    rzpSubId?: string,
    defaultGateway: 'razorpay' | 'razorpay_onetime' = 'razorpay',
  ) {
    const orderId = payEntity?.order_id;
    const paymentId = payEntity?.id;
    const noteOrgId = Number(payEntity?.notes?.organizationId || 0);
    const resolvedGateway =
      payEntity?.notes?.gateway === 'razorpay_onetime'
        ? 'razorpay_onetime'
        : defaultGateway;

    let sub: any = null;
    if (rzpSubId) {
      sub = await this.prisma.subscription.findFirst({
        where: { razorpaySubscriptionId: rzpSubId },
        include: { plan: true },
      });
    } else if (orderId) {
      const attempt = await this.prisma.paymentAttempt.findFirst({
        where: { razorpayOrderId: orderId },
        include: { subscription: { include: { plan: true } } },
      });
      sub = attempt?.subscription || null;
    }

    const orgId = sub ? Number(sub.organizationId) : noteOrgId;
    if (!orgId) return;

    const existingAttempt = paymentId
      ? await this.prisma.paymentAttempt.findFirst({ where: { razorpayPaymentId: paymentId } })
      : null;

    if (!existingAttempt) {
      const failureCode = payEntity?.error_code || null;
      const failureReason =
        payEntity?.error_description || payEntity?.error_reason || 'Payment failed';
      const acquirer = payEntity?.acquirer_data || {};
      const bankRrn =
        acquirer.rrn ||
        acquirer.upi_transaction_id ||
        acquirer.bank_transaction_id ||
        null;
      const amountRefundedPaise = Number(payEntity?.amount_refunded || 0);
      const moneyDebited = Boolean(
        amountRefundedPaise > 0 ||
          payEntity?.refund_status ||
          payEntity?.notes?.money_debited === true ||
          payEntity?.notes?.money_debited === 'true',
      );
      const refundStatus = moneyDebited
        ? payEntity?.refund_status === 'full'
          ? 'PROCESSED'
          : payEntity?.refund_status === 'partial'
            ? 'PARTIAL'
            : 'PENDING'
        : null;

      const canUpdateOpenAttempt =
        orderId && typeof (this.prisma.paymentAttempt as any).update === 'function';
      const openOrderAttempt = canUpdateOpenAttempt
        ? await this.prisma.paymentAttempt.findFirst({
            where: {
              organizationId: BigInt(orgId),
              razorpayOrderId: orderId,
              status: 'created',
            },
            orderBy: { id: 'desc' },
          })
        : null;

      if (openOrderAttempt && !openOrderAttempt.razorpayPaymentId) {
        await (this.prisma.paymentAttempt as any)
          .update({
            where: { id: openOrderAttempt.id },
            data: {
              razorpayPaymentId: paymentId || null,
              method: payEntity?.method || null,
              bankRrn,
              moneyDebited,
              ...(refundStatus ? { refundStatus } : {}),
              ...(amountRefundedPaise > 0
                ? { refundedAmount: this.round2(amountRefundedPaise / 100) }
                : {}),
              status: 'failed',
              failureCode,
              failureReason,
            },
          })
          .catch(() => {});
      } else {
        const amount = this.round2(Number(payEntity?.amount || 0) / 100);
        await this.prisma.paymentAttempt
          .create({
            data: {
              organizationId: BigInt(orgId),
              subscriptionId: sub?.id || null,
              planId: sub?.planId || null,
              gateway: resolvedGateway,
              razorpayOrderId: orderId || null,
              razorpayPaymentId: paymentId || null,
              razorpaySubscriptionId: rzpSubId || null,
              subtotal: amount,
              gstAmount: 0,
              totalAmount: amount,
              currency: payEntity?.currency || 'INR',
              method: payEntity?.method || null,
              bankRrn,
              moneyDebited,
              ...(refundStatus ? { refundStatus } : {}),
              ...(amountRefundedPaise > 0
                ? { refundedAmount: this.round2(amountRefundedPaise / 100) }
                : {}),
              status: 'failed',
              failureCode,
              failureReason,
            },
          })
          .catch(() => {});
      }
    }

    if (sub && ['active', 'authenticated', 'past_due'].includes(sub.status)) {
      const graceEndsAt = sub.graceEndsAt || this.addDays(new Date(), sub.plan?.graceDays ?? 3);
      await this.prisma.subscription.update({
        where: { id: sub.id },
        data: {
          status: 'past_due',
          graceEndsAt,
          ...(sub.paymentStatus !== undefined
            ? { paymentStatus: 'PAST_DUE', accessStatus: 'PAYMENT_OVERDUE' }
            : {}),
        },
      });
      this.realtime.emitToOrg(orgId, 'subscription:updated', {
        status: 'past_due',
        graceEndsAt,
      });
    } else if (sub && ['unpaid', 'created'].includes(sub.status)) {
      await this.prisma.subscription
        .update({
          where: { id: sub.id },
          data: {
            status: 'unpaid',
            ...(sub.paymentStatus !== undefined
              ? { paymentStatus: 'FAILED', accessStatus: 'LOCKED' }
              : {}),
          },
        })
        .catch(() => {});
    }
  }

  /**
   * Synchronize local subscription expiry, grace transitions, and delayed/missed
   * Razorpay webhooks by querying Razorpay APIs directly for a single organization.
   */
  async reconcileOrganizationSubscription(
    organizationId: number,
    hints?: { razorpaySubscriptionId?: string; razorpayOrderId?: string },
  ) {
    const preCheck = await this.checkAccess(organizationId);
    const sub = await this.prisma.subscription.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        ...(hints?.razorpaySubscriptionId
          ? { razorpaySubscriptionId: hints.razorpaySubscriptionId }
          : {}),
      },
      include: { plan: true },
      orderBy: { id: 'desc' },
    });

    if (!sub) {
      return { reconciled: false, access: preCheck };
    }

    let syncedPaymentId: string | null = null;
    if (sub.razorpaySubscriptionId && this.razorpay.isLive()) {
      const remoteSub = await this.razorpay
        .fetchSubscription(sub.razorpaySubscriptionId)
        .catch(() => null);
      const invoicesRes = await this.razorpay
        .fetchSubscriptionInvoices(sub.razorpaySubscriptionId)
        .catch(() => null);

      const paidInvoices = (invoicesRes?.items || []).filter(
        (inv: any) => inv?.status === 'paid' && inv?.payment_id,
      );
      for (const inv of paidInvoices) {
        const alreadyCaptured = await this.prisma.paymentAttempt.findFirst({
          where: { razorpayPaymentId: String(inv.payment_id), status: 'captured' },
        });
        if (!alreadyCaptured) {
          const pay = await this.razorpay.fetchPayment(String(inv.payment_id));
          if (pay && pay.status === 'captured') {
            await this.handleSubscriptionCharged(
              sub.razorpaySubscriptionId,
              remoteSub || {},
              {
                id: pay.id,
                order_id: pay.orderId,
                amount: pay.amountPaise,
                method: pay.method,
              },
            );
            syncedPaymentId = pay.id;
          }
        }
      }

      if (
        remoteSub &&
        ['halted', 'cancelled', 'completed', 'expired'].includes(
          String(remoteSub.status || '').toLowerCase(),
        )
      ) {
        const rStatus = String(remoteSub.status).toLowerCase();
        const remotePeriodEnd = remoteSub.current_end
          ? new Date(Number(remoteSub.current_end) * 1000)
          : null;
        const effectiveEnd =
          sub.paidThroughAt || sub.currentPeriodEnd || remotePeriodEnd;
        const hasRemainingPaid =
          rStatus !== 'halted' &&
          sub.paymentStatus === 'PAID' &&
          Boolean(effectiveEnd && effectiveEnd.getTime() >= Date.now());

        await this.syncSubLockState(sub.id, {
          status:
            rStatus === 'completed'
              ? hasRemainingPaid
                ? 'cancelled'
                : 'expired'
              : rStatus,
          autoPayStatus: 'CANCELLED',
          cancelAtPeriodEnd: true,
          nextBillingAt: null,
          accessStatus: hasRemainingPaid
            ? 'ACTIVE'
            : rStatus === 'cancelled' && sub.paymentStatus !== 'PAID'
              ? 'LOCKED'
              : 'EXPIRED',
          ...(hasRemainingPaid ? {} : { cancelledAt: sub.cancelledAt || new Date() }),
          endedAt: hasRemainingPaid ? null : new Date(),
        });
      }
    } else if (hints?.razorpayOrderId && this.getOneTimeGateway().isLive()) {
      const orderAttempt = await this.prisma.paymentAttempt.findFirst({
        where: {
          organizationId: BigInt(organizationId),
          razorpayOrderId: hints.razorpayOrderId,
        },
        include: { subscription: { include: { plan: true } } },
      });
      if (orderAttempt?.subscription && orderAttempt.status !== 'captured') {
        const orderPays = await this.getOneTimeGateway()
          .fetchOrderPayments(hints.razorpayOrderId)
          .catch(() => null);
        const capturedPay = (orderPays?.items || []).find(
          (p: any) => p?.status === 'captured',
        );
        if (capturedPay) {
          await this.handleOrderPaymentCaptured(orderAttempt, capturedPay);
          syncedPaymentId = capturedPay.id;
        }
      }
    }

    // Reconcile pending payments & pending refunds directly against Razorpay
    const pendingAttempts = await this.prisma.paymentAttempt.findMany({
      where: {
        organizationId: BigInt(organizationId),
        status: { in: ['created', 'pending'] },
        razorpayPaymentId: { not: null },
      },
      include: { subscription: { include: { plan: true } }, invoices: true },
      orderBy: { id: 'desc' },
      take: 10,
    });
    for (const pa of pendingAttempts) {
      if (!pa.razorpayPaymentId) continue;
      const gw: RazorpayBaseClient =
        pa.gateway === 'razorpay_onetime'
          ? this.getOneTimeGateway()
          : this.razorpay;
      if (!gw.isLive()) continue;
      const rzpPay = await gw.fetchPayment(pa.razorpayPaymentId).catch(() => null);
      if (!rzpPay) continue;
      if (rzpPay.status === 'captured' && pa.subscription) {
        if (pa.gateway === 'razorpay' && pa.subscription.razorpaySubscriptionId) {
          await this.handleSubscriptionCharged(
            pa.subscription.razorpaySubscriptionId,
            {},
            {
              id: rzpPay.id,
              order_id: rzpPay.orderId,
              amount: rzpPay.amountPaise,
              method: rzpPay.method,
            },
          );
        } else {
          await this.handleOrderPaymentCaptured(pa, {
            id: rzpPay.id,
            amount: rzpPay.amountPaise,
            currency: rzpPay.currency,
            method: rzpPay.method,
          });
        }
        syncedPaymentId = syncedPaymentId || rzpPay.id;
      } else if (rzpPay.status === 'failed') {
        await this.recordVerifiedFailureState({
          organizationId,
          subscription: pa.subscription || null,
          attempt: pa,
          client: gw,
          paymentId: pa.razorpayPaymentId,
          orderId: rzpPay.orderId || pa.razorpayOrderId,
          rzpSubId: pa.razorpaySubscriptionId || rzpPay.subscriptionId,
          gateway: (pa.gateway as any) || 'razorpay',
          method: rzpPay.method || null,
          failureCode: rzpPay.errorCode || 'PAYMENT_FAILED',
          failureReason: rzpPay.errorDescription || rzpPay.errorReason || 'Payment failed',
          bankRrn: rzpPay.bankRrn || null,
          amountRefundedPaise: rzpPay.amountRefundedPaise || 0,
          refundStatusHint: rzpPay.refundStatus || null,
          fetchRefundsFromRazorpay: true,
        });
      }
    }

    const pendingRefunds = await this.prisma.refund.findMany({
      where: {
        organizationId: BigInt(organizationId),
        status: 'pending',
        razorpayRefundId: { not: null },
      },
      include: { paymentAttempt: { include: { invoices: true } } },
      take: 10,
    });
    for (const rf of pendingRefunds) {
      if (!rf.razorpayRefundId || !rf.paymentAttempt) continue;
      const gw: RazorpayBaseClient =
        rf.paymentAttempt.gateway === 'razorpay_onetime'
          ? this.getOneTimeGateway()
          : this.razorpay;
      if (!gw.isLive()) continue;
      const remoteRf = await gw.fetchRefund(rf.razorpayRefundId).catch(() => null);
      if (remoteRf && remoteRf.status && remoteRf.status !== rf.status) {
        const evt =
          remoteRf.status === 'processed'
            ? 'refund.processed'
            : remoteRf.status === 'failed'
              ? 'refund.failed'
              : 'refund.created';
        await this.handleRefundWebhook(
          remoteRf,
          evt,
          rf.paymentAttempt.gateway as any,
        );
      }
    }

    const postCheck = await this.checkAccess(organizationId);
    return {
      reconciled: Boolean(syncedPaymentId) || postCheck.accessStatus !== preCheck.accessStatus,
      syncedPaymentId,
      access: postCheck,
    };
  }

  /**
   * Global reconciliation & expiry sweep across all active, overdue, cancelled-paid, pending, or refund-pending subscriptions.
   */
  async reconcileAllSubscriptions() {
    const [subOrgs, pendingRefundOrgs] = await Promise.all([
      this.prisma.subscription.findMany({
        where: {
          status: { in: ['active', 'past_due', 'created', 'authenticated', 'cancelled'] },
        },
        select: { organizationId: true },
        distinct: ['organizationId'],
      }),
      this.prisma.refund.findMany({
        where: { status: 'pending' },
        select: { organizationId: true },
        distinct: ['organizationId'],
      }),
    ]);

    const orgIdSet = new Set<number>([
      ...subOrgs.map((c) => Number(c.organizationId)),
      ...pendingRefundOrgs.map((r) => Number(r.organizationId)),
    ]);

    let updatedCount = 0;
    for (const orgId of orgIdSet) {
      const res = await this.reconcileOrganizationSubscription(orgId).catch(
        () => null,
      );
      if (res?.reconciled) updatedCount += 1;
    }
    return { checkedOrganizations: orgIdSet.size, updatedCount };
  }

  private async handleRefundWebhook(
    refundEntity: any,
    eventType: string,
    expectedGateway?: 'razorpay' | 'razorpay_onetime',
  ) {
    const rzpRefundId = String(refundEntity?.id || '');
    const rzpPaymentId = String(refundEntity?.payment_id || '');
    if (!rzpPaymentId) return;

    const attempt = await this.prisma.paymentAttempt.findFirst({
      where: {
        razorpayPaymentId: rzpPaymentId,
        ...(expectedGateway ? { gateway: expectedGateway } : {}),
      },
      include: { invoices: true },
    });
    if (!attempt) return;

    const mappedStatus =
      eventType === 'refund.processed'
        ? 'processed'
        : eventType === 'refund.failed'
          ? 'failed'
          : String(refundEntity?.status || 'pending').toLowerCase();
    const isAutoReversal = attempt.status === 'failed';
    const refundAmount = this.round2(Number(refundEntity.amount || 0) / 100);
    const failureReason =
      refundEntity?.error_description ||
      refundEntity?.failure_reason ||
      null;

    await this.prisma.$transaction(async (tx) => {
      const existing = rzpRefundId
        ? await tx.refund.findUnique({ where: { razorpayRefundId: rzpRefundId } })
        : null;
      const saved = existing
        ? await (tx.refund as any).update({
            where: { id: existing.id },
            data: {
              status: mappedStatus,
              amount: refundAmount || existing.amount,
              ...(failureReason ? { failureReason } : {}),
              ...(mappedStatus === 'processed'
                ? { processedAt: existing.processedAt || new Date() }
                : {}),
            },
          })
        : await tx.refund.create({
            data: {
              organizationId: attempt.organizationId,
              paymentAttemptId: attempt.id,
              invoiceId: attempt.invoices?.[0]?.id || null,
              razorpayRefundId: rzpRefundId || null,
              amount: refundAmount,
              refundType: isAutoReversal ? 'auto_reversal' : 'manual',
              reason:
                refundEntity?.notes?.reason ||
                (isAutoReversal
                  ? 'Automatic reversal for failed debited payment'
                  : 'Razorpay refund webhook'),
              failureReason,
              status: mappedStatus,
              processedAt: mappedStatus === 'processed' ? new Date() : null,
            },
          });

      await this.syncSubAndAttemptRefundSummary(tx, attempt, {
        isAutoReversal,
        latestRefund: saved,
      });
    });
  }

  // ==========================================
  // SUPER ADMIN BILLING MANAGEMENT & METRICS
  // ==========================================

  async adminGetPlatformConfig() {
    const cfg = await this.getOrCreatePlatformConfig();
    const plan = cfg.platformPlanId
      ? await this.prisma.plan.findUnique({ where: { id: BigInt(cfg.platformPlanId) } })
      : await this.prisma.plan.findFirst({ where: { code: 'platform_monthly' } });
    return {
      ...cfg,
      id: Number(cfg.id),
      monthlyFeeInr: Number(cfg.monthlyFeeInr),
      gstRate: Number(cfg.gstRate),
      gracePeriodDays: Number(cfg.gracePeriodDays),
      platformPlanId: cfg.platformPlanId ? Number(cfg.platformPlanId) : (plan ? Number(plan.id) : null),
      platformPlan: plan ? this.formatPlan(plan) : null,
      feeBreakdown: this.calculatePlanAmounts({
        priceInr: cfg.monthlyFeeInr,
        gstRate: cfg.gstRate,
        gstInclusive: cfg.gstInclusive,
      }),
    };
  }

  async adminUpdatePlatformConfig(
    dto: UpdatePlatformBillingConfigDto,
    adminUserId: number,
  ) {
    const current = await this.getOrCreatePlatformConfig();
    const nextFee = dto.monthlyFeeInr ?? Number(current.monthlyFeeInr);
    const nextGstRate = dto.gstRate ?? Number(current.gstRate);
    const nextGstIncl = dto.gstInclusive ?? Boolean(current.gstInclusive);
    const nextGrace = dto.gracePeriodDays ?? Number(current.gracePeriodDays);
    const nextMandatory = dto.mandatoryPaymentGate ?? Boolean(current.mandatoryPaymentGate);

    const priceChanged =
      Number(nextFee) !== Number(current.monthlyFeeInr) ||
      Number(nextGstRate) !== Number(current.gstRate) ||
      Boolean(nextGstIncl) !== Boolean(current.gstInclusive);

    let plan = current.platformPlanId
      ? await this.prisma.plan.findUnique({ where: { id: BigInt(current.platformPlanId) } })
      : await this.prisma.plan.findFirst({ where: { code: 'platform_monthly' } });

    if (plan) {
      plan = await this.prisma.plan.update({
        where: { id: plan.id },
        data: {
          ...(dto.planName !== undefined ? { name: dto.planName.trim() } : {}),
          priceInr: nextFee,
          gstRate: nextGstRate,
          gstInclusive: nextGstIncl,
          graceDays: nextGrace,
          isActive: true,
          isDraft: false,
          ...(priceChanged ? { razorpayPlanId: null } : {}),
        },
      });
    }

    await (this.prisma as any).platformBillingConfig.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        monthlyFeeInr: nextFee,
        gstRate: nextGstRate,
        gstInclusive: nextGstIncl,
        billingCycle: 'monthly',
        gracePeriodDays: nextGrace,
        mandatoryPaymentGate: nextMandatory,
        platformPlanId: plan?.id || null,
        updatedByUserId: BigInt(adminUserId),
      },
      update: {
        monthlyFeeInr: nextFee,
        gstRate: nextGstRate,
        gstInclusive: nextGstIncl,
        gracePeriodDays: nextGrace,
        mandatoryPaymentGate: nextMandatory,
        platformPlanId: plan?.id || current.platformPlanId || null,
        updatedByUserId: BigInt(adminUserId),
      },
    });

    await this.logAudit(
      BigInt(1),
      adminUserId,
      'platform_config.updated',
      'PlatformBillingConfig',
      BigInt(1),
      dto as any,
    );

    return this.adminGetPlatformConfig();
  }

  async adminOverview() {
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const [
      paidInvoices,
      monthlyInvoices,
      refundsAgg,
      subs,
      capturedCount,
      failedCount,
      orgCount,
      plansCount,
      users,
      cfg,
    ] = await Promise.all([
      this.prisma.invoice.aggregate({
        where: { invoiceType: 'saas_subscription', status: 'paid' },
        _sum: { total: true, subtotal: true, tax: true },
        _count: true,
      }),
      this.prisma.invoice.aggregate({
        where: {
          invoiceType: 'saas_subscription',
          status: 'paid',
          paidAt: { gte: startOfMonth },
        },
        _sum: { total: true },
      }),
      this.prisma.refund.aggregate({
        where: { status: 'processed' },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.subscription.findMany({
        include: { plan: true },
        orderBy: { id: 'desc' },
      }),
      this.prisma.paymentAttempt.count({ where: { status: 'captured' } }),
      this.prisma.paymentAttempt.count({ where: { status: 'failed' } }),
      this.prisma.organization.count({ where: { deletedAt: null } }),
      this.prisma.plan.count(),
      this.prisma.user.findMany({
        where: { role: { name: { not: 'super_admin' } }, organization: { deletedAt: null } },
        select: { id: true, organizationId: true },
      }),
      this.adminGetPlatformConfig(),
    ]);

    const latestSubByOrg = this.buildLatestSubByOrgMap(subs);
    const statusCounts: Record<string, number> = {};
    let mrr = 0;

    for (const s of subs) {
      statusCounts[s.status] = (statusCounts[s.status] || 0) + 1;
      if (s.status === 'active' && s.plan) {
        const subTotal = this.calculatePlanAmounts(s.plan).subtotal;
        mrr += s.plan.billingInterval === 'yearly' ? subTotal / 12 : subTotal;
      }
    }

    let paidUsersCount = 0;
    let unpaidUsersCount = 0;
    let activeUsersCount = 0;
    let expiredUsersCount = 0;
    let overdueUsersCount = 0;
    const now = new Date();

    for (const u of users) {
      const orgSub = latestSubByOrg.get(Number(u.organizationId));
      const isPaid = orgSub?.paymentStatus === 'PAID';
      if (isPaid) paidUsersCount += 1;
      else unpaidUsersCount += 1;

      const accessSt = orgSub?.accessStatus || 'LOCKED';
      const periodEnd = orgSub?.paidThroughAt || orgSub?.currentPeriodEnd;
      if (accessSt === 'ACTIVE' && (!periodEnd || periodEnd >= now)) {
        activeUsersCount += 1;
      } else if (accessSt === 'PAYMENT_OVERDUE' || orgSub?.status === 'past_due') {
        overdueUsersCount += 1;
      } else if (accessSt === 'EXPIRED' || orgSub?.status === 'expired' || (periodEnd && periodEnd < now)) {
        expiredUsersCount += 1;
      }
    }

    const totalRevenueInr = Number(paidInvoices._sum.total || 0);
    const totalTaxCollectedInr = Number(paidInvoices._sum.tax || 0);
    const totalRefundedInr = Number(refundsAgg._sum.amount || 0);
    const monthlyPlatformRevenueInr = Number(monthlyInvoices._sum.total || 0);

    return {
      revenueModel: 'saas_subscription_only',
      totalSaaSRevenueInr: this.round2(totalRevenueInr),
      monthlyPlatformRevenueInr: this.round2(monthlyPlatformRevenueInr),
      netSaaSRevenueInr: this.round2(totalRevenueInr - totalRefundedInr),
      totalTaxCollectedInr: this.round2(totalTaxCollectedInr),
      totalRefundedInr: this.round2(totalRefundedInr),
      mrrInr: this.round2(mrr),
      arrInr: this.round2(mrr * 12),
      paidInvoicesCount: paidInvoices._count,
      refundsCount: refundsAgg._count,
      successfulPaymentsCount: capturedCount,
      failedPaymentsCount: failedCount,
      organizationsCount: orgCount,
      plansCount,
      totalRegisteredUsers: users.length,
      paidUsersCount,
      unpaidUsersCount,
      activeUsersCount,
      expiredUsersCount,
      overdueUsersCount,
      platformConfig: cfg,
      subscriptionStatusCounts: statusCounts,
      razorpayMode: this.razorpay.getMode(),
      subscriptionGatewayMode: this.razorpay.getMode(),
      oneTimeGatewayMode: this.getOneTimeGateway().getMode(),
    };
  }

  async adminListUsersWithAccess() {
    const [users, subs, attempts] = await Promise.all([
      this.prisma.user.findMany({
        where: { role: { name: { not: 'super_admin' } }, organization: { deletedAt: null } },
        include: {
          role: { select: { name: true } },
          organization: { select: { id: true, name: true, slug: true, status: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.prisma.subscription.findMany({
        include: { plan: true },
        orderBy: { id: 'desc' },
      }),
      this.prisma.paymentAttempt.findMany({
        include: { refunds: { orderBy: { createdAt: 'desc' } } },
        orderBy: { createdAt: 'desc' },
        take: 500,
      }),
    ]);

    const latestSubByOrg = this.buildLatestSubByOrgMap(subs);

    const attemptsByOrg = new Map<number, any[]>();
    for (const a of attempts) {
      const k = Number(a.organizationId);
      const list = attemptsByOrg.get(k) || [];
      list.push(a);
      attemptsByOrg.set(k, list);
    }

    return users.map((u) => {
      const orgId = Number(u.organizationId);
      const sub = latestSubByOrg.get(orgId) || null;
      const orgAttempts = attemptsByOrg.get(orgId) || [];
      const captured = orgAttempts.filter((a) => a.status === 'captured');
      const failed = orgAttempts.filter((a) => a.status === 'failed');

      return {
        userId: Number(u.id),
        name: `${u.firstName} ${u.lastName}`.trim(),
        email: u.email,
        mobile: u.mobile,
        role: u.role?.name,
        userStatus: u.status,
        createdAt: u.createdAt,
        organizationId: orgId,
        organizationName: u.organization?.name,
        subscriptionId: sub ? Number(sub.id) : null,
        subscriptionStatus: sub?.status || 'unpaid',
        paymentStatus: sub?.paymentStatus || 'UNPAID',
        autoPayStatus: this.resolveAutoPayStatus(sub),
        accessStatus: sub?.accessStatus || 'LOCKED',
        refundStatus: sub?.refundStatus || null,
        billingProvider: sub?.billingProvider || null,
        manualAccessOverride: Boolean(sub?.manualAccessOverride),
        platformFeeAmount: sub?.platformFeeAmount ? Number(sub.platformFeeAmount) : null,
        billingCycle: sub?.billingCycle || sub?.plan?.billingInterval || 'monthly',
        razorpayCustomerId: sub?.razorpayCustomerId || null,
        razorpayPlanId: sub?.razorpayPlanId || sub?.plan?.razorpayPlanId || null,
        razorpaySubscriptionId: sub?.razorpaySubscriptionId || null,
        lastPaymentAt: sub?.lastPaymentAt || captured[0]?.paidAt || captured[0]?.createdAt || null,
        nextBillingAt: sub?.nextBillingAt || sub?.currentPeriodEnd || null,
        paidThroughAt: sub?.paidThroughAt || sub?.currentPeriodEnd || null,
        totalCapturedPayments: captured.length,
        failedPaymentsCount: failed.length,
        recentPayments: orgAttempts.slice(0, 10),
      };
    });
  }

  async adminOverrideUserAccess(
    userId: number,
    adminUserId: number,
    dto: AdminUserAccessOverrideDto,
  ) {
    const targetUser = await this.prisma.user.findUnique({
      where: { id: BigInt(userId) },
      include: { organization: true },
    });
    if (!targetUser) throw new NotFoundException('User not found');

    const orgId = targetUser.organizationId;
    const now = new Date();
    const cfg = await this.getOrCreatePlatformConfig();

    let sub = await this.prisma.subscription.findFirst({
      where: { organizationId: orgId },
      orderBy: { id: 'desc' },
      include: { plan: true },
    });

    if (!sub) {
      const plan =
        (cfg.platformPlanId
          ? await this.prisma.plan.findUnique({ where: { id: BigInt(cfg.platformPlanId) } })
          : null) ||
        (await this.prisma.plan.findFirst({ where: { code: 'platform_monthly' } })) ||
        (await this.prisma.plan.findFirst({ orderBy: { sortOrder: 'asc' } }));
      if (!plan) throw new NotFoundException('Platform plan not configured');

      sub = await this.prisma.subscription.create({
        data: {
          organizationId: orgId,
          userId: targetUser.id,
          planId: plan.id,
          status: 'unpaid',
          paymentStatus: 'UNPAID',
          accessStatus: 'LOCKED',
          billingProvider: 'razorpay',
          platformFeeAmount: this.calculatePlanAmounts(plan).total,
          billingCycle: 'monthly',
        },
        include: { plan: true },
      });
    }

    const days = dto.durationDays || 30;
    const data: any =
      dto.action === 'grant'
        ? {
            status: 'active',
            accessStatus: 'ACTIVE',
            manualAccessOverride: true,
            currentPeriodStart: sub.currentPeriodStart || now,
            currentPeriodEnd: this.addDays(now, days),
            paidThroughAt: this.addDays(now, days),
            graceEndsAt: null,
            endedAt: null,
          }
        : {
            status: 'suspended',
            accessStatus: 'LOCKED',
            manualAccessOverride: true,
            endedAt: now,
          };

    // Keep historical paymentStatus and payment records strictly unmodified!
    const updated = await this.prisma.subscription.update({
      where: { id: sub.id },
      data: {
        ...data,
        metadata: {
          ...((sub.metadata as any) || {}),
          lastUserAccessOverride: {
            action: dto.action,
            reason: dto.reason,
            targetUserId: userId,
            adminUserId,
            at: now.toISOString(),
          },
        },
      },
      include: { plan: true },
    });

    await this.logAudit(
      orgId,
      adminUserId,
      `user.admin_access_${dto.action}`,
      'Subscription',
      sub.id,
      { targetUserId: userId, durationDays: days, reason: dto.reason },
    );

    this.realtime.emitToOrg(Number(orgId), 'subscription:updated', {
      status: updated.status,
      accessStatus: updated.accessStatus,
      manualAccessOverride: true,
    });

    return updated;
  }

  private isTentativeOrOnetimeSub(sub: any): boolean {
    if (!sub) return true;
    return sub.status === 'created';
  }

  private buildLatestSubByOrgMap(subs: any[]): Map<number, any> {
    const latestSubByOrg = new Map<number, any>();
    for (const s of subs) {
      const orgKey = Number(s.organizationId);
      const current = latestSubByOrg.get(orgKey);
      if (!current) {
        latestSubByOrg.set(orgKey, s);
        continue;
      }
      // Prefer finalized monthly/pay-once subscriptions over newer unfinalized
      // 'created' checkout attempts (including pending one-time orders).
      if (
        this.isTentativeOrOnetimeSub(current) &&
        !this.isTentativeOrOnetimeSub(s) &&
        s.status !== 'unpaid'
      ) {
        latestSubByOrg.set(orgKey, s);
      }
    }
    return latestSubByOrg;
  }

  private async logAudit(
    organizationId: bigint,
    userId: number,
    action: string,
    entity: string,
    entityId: bigint,
    details: Record<string, any>,
  ) {
    await this.prisma.auditLog
      .create({
        data: {
          organizationId,
          userId: BigInt(userId),
          action,
          entity,
          entityId,
          metadata: details as any,
        },
      })
      .catch(() => {});
  }

  async adminCreatePlan(dto: CreatePlanDto, adminUserId: number) {
    const plan = await this.prisma.plan.create({
      data: {
        code: dto.code.trim().toLowerCase(),
        name: dto.name.trim(),
        description: dto.description || null,
        billingInterval: dto.billingInterval,
        priceInr: dto.priceInr,
        gstRate: dto.gstRate ?? 18,
        gstInclusive: dto.gstInclusive ?? false,
        trialDays: dto.trialDays ?? 7,
        graceDays: dto.graceDays ?? 3,
        limits: (dto.limits || {}) as any,
        isActive: dto.isActive ?? false,
        isDraft: dto.isDraft ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    await this.logAudit(BigInt(1), adminUserId, 'plan.created', 'Plan', plan.id, {
      code: plan.code,
      priceInr: dto.priceInr,
    });
    return this.formatPlan(plan);
  }

  async adminUpdatePlan(planId: number, dto: UpdatePlanDto, adminUserId: number) {
    const existing = await this.prisma.plan.findUnique({ where: { id: BigInt(planId) } });
    if (!existing) throw new NotFoundException('Plan not found');

    // Clear stale razorpayPlanId if price/GST changed so it re-syncs cleanly
    const priceChanged =
      (dto.priceInr !== undefined && Number(dto.priceInr) !== Number(existing.priceInr)) ||
      (dto.gstRate !== undefined && Number(dto.gstRate) !== Number(existing.gstRate)) ||
      (dto.gstInclusive !== undefined && dto.gstInclusive !== existing.gstInclusive);

    const updated = await this.prisma.plan.update({
      where: { id: existing.id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(dto.priceInr !== undefined ? { priceInr: dto.priceInr } : {}),
        ...(dto.gstRate !== undefined ? { gstRate: dto.gstRate } : {}),
        ...(dto.gstInclusive !== undefined ? { gstInclusive: dto.gstInclusive } : {}),
        ...(dto.trialDays !== undefined ? { trialDays: dto.trialDays } : {}),
        ...(dto.graceDays !== undefined ? { graceDays: dto.graceDays } : {}),
        ...(dto.limits !== undefined ? { limits: dto.limits as any } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.isDraft !== undefined ? { isDraft: dto.isDraft } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(priceChanged ? { razorpayPlanId: null } : {}),
      },
    });

    await this.logAudit(BigInt(1), adminUserId, 'plan.updated', 'Plan', updated.id, dto as any);

    return this.formatPlan(updated);
  }

  async adminSyncPlanToRazorpay(planId: number) {
    const plan = await this.prisma.plan.findUnique({ where: { id: BigInt(planId) } });
    if (!plan) throw new NotFoundException('Plan not found');
    const razorpayPlanId = await this.ensureRazorpayPlan({ ...plan, razorpayPlanId: null });
    return { planId: Number(plan.id), razorpayPlanId };
  }

  async adminListSubscriptions(status?: string) {
    return this.prisma.subscription.findMany({
      where: status ? { status } : {},
      include: {
        organization: { select: { id: true, name: true, slug: true, status: true, gstin: true } },
        plan: true,
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async adminOverrideSubscription(
    subscriptionId: number,
    adminUserId: number,
    dto: AdminSubscriptionActionDto,
  ) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: BigInt(subscriptionId) },
      include: { plan: true },
    });
    if (!sub) throw new NotFoundException('Subscription not found');

    const now = new Date();
    const data: any = {
      metadata: {
        ...((sub.metadata as any) || {}),
        lastAdminOverride: {
          action: dto.action,
          reason: dto.reason || '',
          adminUserId,
          at: now.toISOString(),
        },
      },
    };

    if (dto.action === 'activate' || dto.action === 'grant_access') {
      const days = dto.extendDays || (sub.plan?.billingInterval === 'yearly' ? 365 : 30);
      const end = this.addDays(now, days);
      data.status = 'active';
      data.accessStatus = 'ACTIVE';
      data.manualAccessOverride = true;
      data.currentPeriodStart = sub.currentPeriodStart || now;
      data.currentPeriodEnd = end;
      data.paidThroughAt = end;
      data.graceEndsAt = null;
      data.endedAt = null;
    } else if (dto.action === 'extend') {
      const days = dto.extendDays || 30;
      const base =
        sub.currentPeriodEnd && sub.currentPeriodEnd > now ? sub.currentPeriodEnd : now;
      const end = this.addDays(base, days);
      data.status = 'active';
      data.accessStatus = 'ACTIVE';
      data.manualAccessOverride = true;
      data.currentPeriodEnd = end;
      data.paidThroughAt = end;
      data.graceEndsAt = null;
      data.endedAt = null;
    } else if (dto.action === 'suspend' || dto.action === 'revoke_access') {
      data.status = 'suspended';
      data.accessStatus = 'LOCKED';
      data.manualAccessOverride = true;
      data.endedAt = now;
    } else if (dto.action === 'cancel') {
      const hasPaid =
        sub.paymentStatus === 'PAID' &&
        sub.currentPeriodEnd &&
        sub.currentPeriodEnd.getTime() >= now.getTime();
      data.status = 'cancelled';
      data.autoPayStatus = 'CANCELLED';
      data.cancelAtPeriodEnd = true;
      data.nextBillingAt = null;
      data.accessStatus = hasPaid ? 'ACTIVE' : 'EXPIRED';
      data.cancelledAt = now;
      data.endedAt = hasPaid ? null : now;
    } else if (dto.action === 'expire') {
      data.status = 'expired';
      data.accessStatus = 'EXPIRED';
      data.endedAt = now;
    } else if (dto.action === 'set_plan') {
      if (!dto.planId) throw new BadRequestException('planId is required for set_plan');
      data.planId = BigInt(dto.planId);
    }

    const updated = await this.prisma.subscription.update({
      where: { id: sub.id },
      data,
      include: { plan: true, organization: { select: { id: true, name: true } } },
    });

    await this.logAudit(
      sub.organizationId,
      adminUserId,
      `subscription.admin_${dto.action}`,
      'Subscription',
      sub.id,
      dto as any,
    );

    this.realtime.emitToOrg(Number(sub.organizationId), 'subscription:updated', {
      status: updated.status,
      currentPeriodEnd: updated.currentPeriodEnd,
      trialEndsAt: updated.trialEndsAt,
    });

    return updated;
  }

  async adminListPayments(status?: string) {
    return this.prisma.paymentAttempt.findMany({
      where: status ? { status } : {},
      include: {
        organization: { select: { id: true, name: true } },
        plan: true,
        refunds: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async adminRefundPayment(
    paymentAttemptId: number,
    adminUserId: number,
    dto: CreateRefundDto,
  ) {
    if (this.inFlightRefundLocks.has(paymentAttemptId)) {
      throw new BadRequestException(
        'Refund is already being processed for this payment.',
      );
    }
    this.inFlightRefundLocks.add(paymentAttemptId);

    try {
      const attempt = await this.prisma.paymentAttempt.findUnique({
        where: { id: BigInt(paymentAttemptId) },
        include: { invoices: true, refunds: true },
      });
      if (!attempt) throw new NotFoundException('Payment attempt not found');
      if (!attempt.razorpayPaymentId) {
        throw new BadRequestException(
          'No Razorpay payment ID linked to this attempt.',
        );
      }
      if (attempt.status !== 'captured') {
        throw new BadRequestException(
          `Cannot refund payment in status "${attempt.status}". Only captured payments can be refunded manually.`,
        );
      }

      const existingCommitted = (attempt.refunds || [])
        .filter((r: any) => ['pending', 'processed'].includes(r.status))
        .reduce((sum: number, r: any) => this.round2(sum + Number(r.amount || 0)), 0);
      const remainingRupees = this.round2(
        Number(attempt.totalAmount) - existingCommitted,
      );
      if (remainingRupees <= 0) {
        throw new BadRequestException(
          'Payment has already been fully refunded or has a pending full refund.',
        );
      }

      const refundRupees = dto.amountInr
        ? this.round2(dto.amountInr)
        : remainingRupees;
      if (refundRupees <= 0 || refundRupees > remainingRupees) {
        throw new BadRequestException(
          `Invalid refund amount. Remaining refundable balance is ₹${remainingRupees.toFixed(2)}.`,
        );
      }

      const refundClient: RazorpayBaseClient =
        attempt.gateway === 'razorpay_onetime'
          ? this.getOneTimeGateway()
          : this.razorpay;

      if (typeof refundClient.fetchPayment === 'function' && refundClient.isLive()) {
        const remotePay = await refundClient
          .fetchPayment(attempt.razorpayPaymentId)
          .catch(() => null);
        if (remotePay) {
          const remoteRefundedPaise = Number(remotePay.amountRefundedPaise || 0);
          const remoteRemainingPaise = Math.max(
            0,
            Number(remotePay.amountPaise || 0) - remoteRefundedPaise,
          );
          if (
            remotePay.status === 'refunded' ||
            Math.round(refundRupees * 100) > remoteRemainingPaise
          ) {
            throw new BadRequestException(
              'Razorpay reports this payment amount has already been refunded.',
            );
          }
        }
      }

      const rzpRefund = await refundClient.createRefund(
        attempt.razorpayPaymentId,
        Math.round(refundRupees * 100),
        {
          reason: dto.reason || 'Admin initiated refund',
          organizationId: String(attempt.organizationId),
          gateway: attempt.gateway,
        },
      );

      if (rzpRefund?.id) {
        const dupRefund = await this.prisma.refund.findUnique({
          where: { razorpayRefundId: String(rzpRefund.id) },
        });
        if (dupRefund) return dupRefund;
      }

      const refundStatus = String(rzpRefund.status || 'processed').toLowerCase();
      const refund = await this.prisma.$transaction(async (tx) => {
        const currentRefunds = await tx.refund.findMany({
          where: {
            paymentAttemptId: attempt.id,
            status: { in: ['pending', 'processed'] },
          },
        });
        const committedTx = currentRefunds.reduce(
          (s, r) => this.round2(s + Number(r.amount || 0)),
          0,
        );
        if (this.round2(committedTx + refundRupees) > Number(attempt.totalAmount)) {
          throw new BadRequestException(
            'Refund exceeds remaining refundable balance (duplicate prevented).',
          );
        }

        const rec = await tx.refund.create({
          data: {
            organizationId: attempt.organizationId,
            paymentAttemptId: attempt.id,
            invoiceId: attempt.invoices?.[0]?.id || null,
            razorpayRefundId: rzpRefund.id ? String(rzpRefund.id) : null,
            amount: refundRupees,
            refundType: 'manual',
            reason: dto.reason || 'Admin refund',
            status: refundStatus,
            processedAt: refundStatus === 'processed' ? new Date() : null,
            createdByUserId: BigInt(adminUserId),
          },
        });

        await this.syncSubAndAttemptRefundSummary(tx, attempt, {
          isAutoReversal: false,
          latestRefund: rec,
        });
        return rec;
      });

      await this.logAudit(
        attempt.organizationId,
        adminUserId,
        'payment.refund_initiated',
        'PaymentAttempt',
        attempt.id,
        {
          refundAmount: refundRupees,
          razorpayRefundId: rzpRefund.id,
          refundStatus,
          reason: dto.reason,
        },
      );

      return refund;
    } finally {
      this.inFlightRefundLocks.delete(paymentAttemptId);
    }
  }

  async adminSyncRefundStatus(refundId: number) {
    const refund = await this.prisma.refund.findUnique({
      where: { id: BigInt(refundId) },
      include: { paymentAttempt: { include: { invoices: true } } },
    });
    if (!refund) throw new NotFoundException('Refund record not found');
    if (!refund.razorpayRefundId) {
      throw new BadRequestException('No Razorpay refund ID is linked to this refund.');
    }

    const gw: RazorpayBaseClient =
      refund.paymentAttempt?.gateway === 'razorpay_onetime'
        ? this.getOneTimeGateway()
        : this.razorpay;
    const remote = await gw.fetchRefund(refund.razorpayRefundId);
    if (!remote) {
      throw new BadRequestException('Unable to fetch refund status from Razorpay.');
    }

    const nextStatus = String(remote.status || refund.status).toLowerCase();
    const evt =
      nextStatus === 'processed'
        ? 'refund.processed'
        : nextStatus === 'failed'
          ? 'refund.failed'
          : 'refund.created';

    if (refund.paymentAttempt) {
      await this.handleRefundWebhook(
        {
          ...remote,
          id: refund.razorpayRefundId,
          payment_id: refund.paymentAttempt.razorpayPaymentId,
        },
        evt,
        refund.paymentAttempt.gateway as any,
      );
    }

    return this.prisma.refund.findUnique({
      where: { id: refund.id },
      include: { paymentAttempt: true },
    });
  }

  async adminListRefunds() {
    return this.prisma.refund.findMany({
      include: {
        organization: { select: { id: true, name: true } },
        paymentAttempt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async adminListInvoices() {
    return this.prisma.invoice.findMany({
      where: { invoiceType: 'saas_subscription' },
      include: {
        organization: { select: { id: true, name: true, gstin: true } },
        subscription: { include: { plan: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async adminListWebhookEvents() {
    return this.prisma.webhookEvent.findMany({
      where: { provider: { in: ['razorpay', 'razorpay_onetime'] } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }
}
