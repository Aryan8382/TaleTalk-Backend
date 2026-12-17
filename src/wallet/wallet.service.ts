import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RazorpayService } from './razorpay.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { VerifyPaymentDto } from './dto/wallet.dto';
import { ROLES } from '../common/types';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);
  private readonly processedWebhookEvents = new Set<string>();
  private readonly inFlightPaymentLocks = new Set<string>();

  constructor(
    private prisma: PrismaService,
    private razorpay: RazorpayService,
    private realtime: RealtimeGateway,
  ) {}

  async getReadOnlyWallet(organizationId: number) {
    const wallet = await this.prisma.wallet.findUnique({
      where: { organizationId: BigInt(organizationId) },
    });
    if (!wallet) {
      return {
        organizationId,
        balance: 0,
        currency: 'INR',
        readOnlyArchive: true,
        retired: true,
      };
    }
    return {
      ...wallet,
      readOnlyArchive: true,
      retired: true,
    };
  }

  async getHistoricalWalletReport() {
    const wallets = await this.prisma.wallet.findMany({
      include: {
        organization: { select: { id: true, name: true, slug: true, email: true, status: true } },
        _count: { select: { transactions: true } },
      },
      orderBy: { balance: 'desc' },
    });

    const items = await Promise.all(
      wallets.map(async (w) => {
        const [credits, debits, invoiceCount] = await Promise.all([
          this.prisma.walletTransaction.aggregate({
            where: { walletId: w.id, amount: { gt: 0 } },
            _sum: { amount: true },
          }),
          this.prisma.walletTransaction.aggregate({
            where: { walletId: w.id, amount: { lt: 0 } },
            _sum: { amount: true },
          }),
          this.prisma.invoice.count({
            where: { organizationId: w.organizationId, invoiceType: 'legacy_wallet' },
          }),
        ]);
        return {
          walletId: Number(w.id),
          organizationId: Number(w.organizationId),
          organizationName: w.organization.name,
          organizationSlug: w.organization.slug,
          organizationStatus: w.organization.status,
          balance: Number(w.balance),
          currency: w.currency,
          totalCredits: Number(credits._sum.amount || 0),
          totalDebits: Math.abs(Number(debits._sum.amount || 0)),
          transactionCount: w._count.transactions,
          legacyInvoiceCount: invoiceCount,
          updatedAt: w.updatedAt,
        };
      }),
    );

    return {
      readOnly: true,
      totalHistoricalBalance: Number(
        items.reduce((acc, i) => acc + i.balance, 0).toFixed(2),
      ),
      items,
    };
  }

  async ensureWallet(organizationId: number) {
    let wallet = await this.prisma.wallet.findUnique({
      where: { organizationId: BigInt(organizationId) },
    });
    if (!wallet) {
      wallet = await this.prisma.wallet.create({
        data: { organizationId: BigInt(organizationId), balance: 0.0 },
      });
    }
    return wallet;
  }

  async getWallet(organizationId: number) {
    const wallet = await this.ensureWallet(organizationId);
    return wallet;
  }

  async balance(organizationId: number) {
    const wallet = await this.ensureWallet(organizationId);
    return { balance: wallet.balance, currency: wallet.currency };
  }

  async credit(
    organizationId: number,
    amount: number,
    type: string,
    reference?: string,
    description?: string,
  ) {
    if (amount <= 0) {
      throw new BadRequestException('Credit amount must be positive');
    }
    const wallet = await this.ensureWallet(organizationId);
    const { updated, txn } = await this.prisma.$transaction(async (tx) => {
      const up = await tx.wallet.update({
        where: { id: wallet.id },
        data: {
          balance: { increment: amount },
        },
      });
      const t = await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type,
          amount,
          balanceAfter: up.balance,
          reference: reference || null,
          description: description || null,
        },
      });
      return { updated: up, txn: t };
    });

    // Notify all active sessions in this organization in real-time
    this.realtime.emitToOrg(organizationId, 'wallet:updated', {
      balance: updated.balance,
      currency: updated.currency,
      transaction: txn,
    });

    return updated;
  }

  async debit(
    organizationId: number,
    amount: number,
    type: string,
    reference?: string,
    description?: string,
  ) {
    if (amount <= 0) {
      throw new BadRequestException('Debit amount must be positive');
    }

    const wallet = await this.ensureWallet(organizationId);

    // Atomic transaction: prevents race conditions and negative balances
    const { updated, txn } = await this.prisma.$transaction(async (tx) => {
      const current = await tx.wallet.findUnique({
        where: { id: wallet.id },
      });
      if (!current || current.balance.lessThan(amount)) {
        throw new BadRequestException(
          `Insufficient wallet balance. Required ₹${amount}, available ₹${current?.balance || 0}`,
        );
      }
      const up = await tx.wallet.update({
        where: { id: wallet.id },
        data: {
          balance: { decrement: amount },
        },
      });
      const t = await tx.walletTransaction.create({
        data: {
          walletId: wallet.id,
          type,
          amount: -amount,
          balanceAfter: up.balance,
          reference: reference || null,
          description: description || null,
        },
      });
      return { updated: up, txn: t };
    });

    this.realtime.emitToOrg(organizationId, 'wallet:updated', {
      balance: updated.balance,
      currency: updated.currency,
      transaction: txn,
    });

    return updated;
  }

  async adjustBalance(
    organizationId: number,
    amount: number,
    reference?: string,
  ) {
    if (amount >= 0) {
      return this.credit(organizationId, amount, 'credit', reference, 'Admin adjustment');
    }
    return this.debit(organizationId, -amount, 'debit', reference, 'Admin adjustment');
  }

  async transactions(organizationId: number, page = 1, limit = 50) {
    const wallet = await this.prisma.wallet.findUnique({
      where: { organizationId: BigInt(organizationId) },
    });
    if (!wallet) {
      return { items: [], total: 0, page, limit };
    }
    const where = { walletId: wallet.id };
    const [items, total] = await Promise.all([
      this.prisma.walletTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.walletTransaction.count({ where }),
    ]);
    return { items, total, page, limit };
  }

  async invoices(organizationId: number) {
    return this.prisma.invoice.findMany({
      where: { organizationId: BigInt(organizationId) },
      orderBy: { createdAt: 'desc' },
    });
  }

  async invoiceDetail(organizationId: number, invoiceId: number, userRole?: string) {
    const where: any = { id: BigInt(invoiceId) };
    if (userRole !== ROLES.SUPER_ADMIN) {
      where.organizationId = BigInt(organizationId);
    }
    const invoice = await this.prisma.invoice.findFirst({
      where,
    });
    if (!invoice) throw new NotFoundException('Invoice not found');
    return invoice;
  }

  // ══════════════════════════════════════════════════════
  // RAZORPAY PAYMENT SYSTEM
  // ══════════════════════════════════════════════════════

  /**
   * Create Razorpay Standard Order (Card / NetBanking / UPI)
   */
  async createPaymentOrder(organizationId: number, userId: number, amount: number) {
    if (amount < 1) throw new BadRequestException('Amount must be at least ₹1');
    const order = await this.razorpay.createOrder(organizationId, userId, amount);
    return order;
  }

  /**
   * Create Razorpay Dynamic UPI QR Code
   */
  async createQrPayment(organizationId: number, userId: number, amount: number) {
    if (amount < 1) throw new BadRequestException('Amount must be at least ₹1');
    const qrData = await this.razorpay.createQrCode(organizationId, userId, amount);
    return qrData;
  }

  /**
   * Verify signature and credit wallet
   */
  async verifyAndCreditPayment(
    organizationId: number,
    userId: number,
    dto: VerifyPaymentDto,
  ) {
    const isValid = this.razorpay.verifyPaymentSignature(
      dto.orderId,
      dto.paymentId,
      dto.signature,
    );
    if (!isValid) {
      throw new BadRequestException('Invalid payment signature verification');
    }

    if (!this.razorpay.isLive()) {
      throw new BadRequestException(
        'Razorpay payment gateway is not configured with valid credentials. Simulated dummy recharge is strictly disabled.',
      );
    }

    if (this.inFlightPaymentLocks.has(dto.paymentId)) {
      const wallet = await this.getWallet(organizationId);
      return { success: true, alreadyProcessed: true, balance: wallet.balance };
    }
    this.inFlightPaymentLocks.add(dto.paymentId);
    try {
      // Idempotency: Prevent duplicate crediting for the same paymentId
      const existing = await this.prisma.walletTransaction.findFirst({
        where: { reference: dto.paymentId },
      });
      if (existing) {
        const wallet = await this.getWallet(organizationId);
        return { success: true, alreadyProcessed: true, balance: wallet.balance };
      }

      // Server-side verification: fetch real captured payment from Razorpay API
      const payment = await this.razorpay.fetchPayment(dto.paymentId);
      if (!payment) {
        throw new BadRequestException('Failed to verify payment with Razorpay');
      }
      if (payment.status !== 'captured' && payment.status !== 'authorized') {
        throw new BadRequestException(`Payment is not in captured status (${payment.status})`);
      }
      if (payment.orderId && payment.orderId !== dto.orderId) {
        throw new BadRequestException('Payment order ID does not match transaction');
      }
      if (payment.currency && payment.currency !== 'INR') {
        throw new BadRequestException(`Unsupported payment currency: ${payment.currency}`);
      }
      if (!payment.amount || payment.amount <= 0) {
        throw new BadRequestException('Invalid captured payment amount');
      }
      if (
        payment.notes?.organizationId &&
        Number(payment.notes.organizationId) !== Number(organizationId)
      ) {
        throw new ForbiddenException('Payment does not belong to this organization');
      }
      // Force the server-verified captured amount
      const creditedAmount = payment.amount;

      return await this.applyRecharge(organizationId, creditedAmount, dto.paymentId, 'Razorpay Payment');
    } finally {
      this.inFlightPaymentLocks.delete(dto.paymentId);
    }
  }

  /**
   * Simulate QR payment completion (strictly disabled)
   */
  async simulateQrPayment(
    organizationId: number,
    userId: number,
    qrId: string,
    amount: number,
  ) {
    throw new BadRequestException(
      'Simulated dummy payments are strictly disabled. Live UPI payment integration requires active Razorpay UPI credentials.',
    );
  }

  /**
   * Internal helper to credit wallet & create invoice
   */
  private async applyRecharge(
    organizationId: number,
    amount: number,
    paymentRef: string,
    methodDesc: string,
  ) {
    const updated = await this.credit(
      organizationId,
      amount,
      'recharge',
      paymentRef,
      methodDesc,
    );

    const taxRate = 0.18;
    const subtotal = Math.round(amount * 100) / 100;
    const tax = Math.round(subtotal * taxRate * 100) / 100;
    const total = subtotal + tax;

    const invoice = await this.prisma.invoice.create({
      data: {
        organizationId: BigInt(organizationId),
        invoiceNumber: `INV-${Date.now()}`,
        subtotal,
        tax,
        total,
        status: 'paid',
      },
    });

    this.logger.log(
      `Recharge success: Org #${organizationId} credited ₹${amount}. Ref: ${paymentRef}`,
    );

    return {
      success: true,
      balance: updated.balance,
      currency: updated.currency,
      invoice,
      reference: paymentRef,
    };
  }

  /**
   * Handle Razorpay Webhook Events
   */
  async handleWebhook(
    payload: any,
    signature: string,
    rawBody: Buffer | string,
    eventId?: string,
  ) {
    const isValid = this.razorpay.verifyWebhookSignature(rawBody, signature);
    if (!isValid) {
      this.logger.warn('Rejected webhook: invalid or unconfigured signature');
      throw new UnauthorizedException('Invalid webhook signature');
    }

    if (eventId && this.processedWebhookEvents.has(eventId)) {
      this.logger.log(`Duplicate Razorpay webhook event ignored: ${eventId}`);
      return { received: true, duplicate: true };
    }

    const event = payload?.event;
    this.logger.log(`Received Razorpay Webhook Event: ${event}`);

    if (event === 'payment.captured' || event === 'order.paid' || event === 'qr_code.credited') {
      const payment = payload?.payload?.payment?.entity;
      const paymentId = payment?.id;
      const amount = (payment?.amount || 0) / 100;
      const orgId = Number(payment?.notes?.organizationId || 0);

      if (orgId > 0 && paymentId && amount > 0 && !this.inFlightPaymentLocks.has(paymentId)) {
        this.inFlightPaymentLocks.add(paymentId);
        try {
          const existing = await this.prisma.walletTransaction.findFirst({
            where: { reference: paymentId },
          });
          if (!existing) {
            const desc =
              event === 'qr_code.credited'
                ? `Razorpay Dynamic QR (${paymentId})`
                : `Razorpay Webhook (${payment?.method || 'online'})`;
            await this.applyRecharge(orgId, amount, paymentId, desc);
          }
        } finally {
          this.inFlightPaymentLocks.delete(paymentId);
        }
      }
    }

    if (eventId) {
      this.processedWebhookEvents.add(eventId);
      if (this.processedWebhookEvents.size > 10000) {
        const first = this.processedWebhookEvents.values().next().value;
        if (first) this.processedWebhookEvents.delete(first);
      }
    }

    return { received: true };
  }

  async recharge(organizationId: number, amount: number, method: string) {
    if (amount <= 0) throw new BadRequestException('Amount must be positive');
    const ref = `RECH-${Date.now()}`;
    return this.applyRecharge(
      organizationId,
      amount,
      ref,
      `Wallet recharge via ${method || 'manual'}`,
    );
  }
}
