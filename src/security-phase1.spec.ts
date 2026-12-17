import * as crypto from 'crypto';
import { ForbiddenException, GoneException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RazorpayService } from './wallet/razorpay.service';
import { WalletController } from './wallet/wallet.controller';
import { WalletService } from './wallet/wallet.service';
import { WebhookReceiverController } from './messages/webhook-receiver.controller';
import { WebhookReceiverService } from './messages/webhook-receiver.service';
import { MessengerService } from './messages/messenger.service';
import { JwtStrategy } from './auth/strategies/jwt.strategy';
import { ApiKeysService } from './api-keys/api-keys.service';
import { OrganizationsController } from './organizations/organizations.controller';
import { CryptoService } from './common/crypto.service';
import { MessagesService } from './messages/messages.service';
import { CampaignSchedulerService } from './campaigns/campaign-scheduler.service';
import { BotEngineService } from './messages/bot-engine.service';
import { ROLES } from './common/types';
import { IS_PUBLIC_KEY } from './common/decorators/public.decorator';
import { ROLES_KEY } from './common/decorators/roles.decorator';

function makeConfig(overrides: Record<string, string> = {}): ConfigService {
  return {
    get: <T = string>(key: string, defaultVal?: T): T =>
      (key in overrides ? overrides[key] : defaultVal) as T,
  } as unknown as ConfigService;
}

describe('Phase 1 Security Hardening', () => {
  describe('RazorpayService signature & mode verification', () => {
    it('fails closed on webhook verification when credentials or webhook secret are missing/placeholder', () => {
      const unconfigured = new RazorpayService(
        makeConfig({
          RAZORPAY_KEY_ID: 'rzp_test_placeholder',
          RAZORPAY_KEY_SECRET: 'placeholder_secret',
          RAZORPAY_WEBHOOK_SECRET: 'placeholder_webhook_secret',
        }),
      );
      expect(unconfigured.isLive()).toBe(false);
      expect(unconfigured.getMode()).toBe('unconfigured');
      expect(unconfigured.verifyWebhookSignature(Buffer.from('{"event":"payment.captured"}'), 'anything')).toBe(false);

      const missingWebhookSecret = new RazorpayService(
        makeConfig({
          RAZORPAY_KEY_ID: 'rzp_test_123456',
          RAZORPAY_KEY_SECRET: 'secret_123456',
          RAZORPAY_WEBHOOK_SECRET: 'placeholder_webhook_secret',
        }),
      );
      expect(missingWebhookSecret.isLive()).toBe(true);
      expect(missingWebhookSecret.getMode()).toBe('test');
      expect(missingWebhookSecret.verifyWebhookSignature(Buffer.from('{"event":"payment.captured"}'), 'sig')).toBe(false);
    });

    it('verifies valid raw Buffer webhook HMAC and rejects tampered or malformed signatures', () => {
      const secret = 'whsec_test_real_secret';
      const service = new RazorpayService(
        makeConfig({
          RAZORPAY_KEY_ID: 'rzp_test_123456',
          RAZORPAY_KEY_SECRET: 'key_secret_123',
          RAZORPAY_WEBHOOK_SECRET: secret,
        }),
      );
      const rawBody = Buffer.from('{"event":"payment.captured","payload":{"amount":10000}}', 'utf8');
      const validSig = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

      expect(service.verifyWebhookSignature(rawBody, validSig)).toBe(true);
      expect(service.verifyWebhookSignature(rawBody, validSig.slice(0, -2) + '00')).toBe(false);
      expect(service.verifyWebhookSignature(rawBody, 'non-hex-length-mismatch')).toBe(false);
      expect(service.verifyWebhookSignature(Buffer.from(''), validSig)).toBe(false);
    });

    it('verifies payment checkout signatures with timing-safe comparison', () => {
      const keySecret = 'key_secret_abc';
      const service = new RazorpayService(
        makeConfig({
          RAZORPAY_KEY_ID: 'rzp_test_123456',
          RAZORPAY_KEY_SECRET: keySecret,
        }),
      );
      const orderId = 'order_123';
      const paymentId = 'pay_456';
      const validSig = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');

      expect(service.verifyPaymentSignature(orderId, paymentId, validSig)).toBe(true);
      expect(service.verifyPaymentSignature(orderId, paymentId, '0'.repeat(validSig.length))).toBe(false);
      expect(service.verifyPaymentSignature(orderId, paymentId, '')).toBe(false);
    });
  });

  describe('WalletController & WalletService hardening', () => {
    it('passes exact rawBody Buffer (never JSON.stringify fallback) to handleWebhook and rejects missing rawBody', async () => {
      const mockWalletService = {
        handleWebhook: jest.fn().mockResolvedValue({ received: true }),
      } as unknown as WalletService;
      const controller = new WalletController(
        mockWalletService,
        makeConfig({ ENABLE_WALLET_RECHARGES: 'true' }),
      );

      expect(() =>
        controller.webhook({ event: 'payment.captured' }, 'sig', 'evt_1', { rawBody: undefined }),
      ).toThrow(BadRequestException);

      const rawBuf = Buffer.from('{"event": "payment.captured"}', 'utf8');
      await controller.webhook({ event: 'payment.captured' }, 'sig', 'evt_1', { rawBody: rawBuf });
      expect(mockWalletService.handleWebhook).toHaveBeenCalledWith(
        { event: 'payment.captured' },
        'sig',
        rawBuf,
        'evt_1',
      );
    });

    it('retires prepaid wallet recharge endpoints with 410 Gone when ENABLE_WALLET_RECHARGES=false', () => {
      const controller = new WalletController(
        { getReadOnlyWallet: jest.fn() } as any,
        makeConfig({ ENABLE_WALLET_RECHARGES: 'false' }),
      );
      expect(() =>
        controller.recharge({ organizationId: 1 }, { amount: 500 } as any),
      ).toThrow(GoneException);
      expect(() =>
        controller.createOrder({ organizationId: 1, sub: 1 }, { amount: 500 } as any),
      ).toThrow(GoneException);
      expect(() =>
        controller.webhook({ event: 'payment.captured' }, 'sig', 'evt_1', { rawBody: Buffer.from('{}') }),
      ).toThrow(GoneException);
    });

    it('blocks cross-organization payment verification when Razorpay payment notes belong to another org', async () => {
      const keySecret = 'key_secret_abc';
      const razorpay = new RazorpayService(
        makeConfig({
          RAZORPAY_KEY_ID: 'rzp_test_123456',
          RAZORPAY_KEY_SECRET: keySecret,
        }),
      );
      jest.spyOn(razorpay, 'fetchPayment').mockResolvedValue({
        id: 'pay_999',
        orderId: 'order_999',
        amount: 500,
        status: 'captured',
        notes: { organizationId: '2' },
      });

      const mockPrisma = {
        walletTransaction: { findFirst: jest.fn().mockResolvedValue(null) },
      } as any;
      const service = new WalletService(mockPrisma, razorpay, { emitToOrg: jest.fn() } as any);
      const validSig = crypto.createHmac('sha256', keySecret).update('order_999|pay_999').digest('hex');

      await expect(
        service.verifyAndCreditPayment(1, 10, {
          orderId: 'order_999',
          paymentId: 'pay_999',
          signature: validSig,
          amount: 500,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('uses atomic $transaction increment in credit() and deduplicates identical webhook event IDs', async () => {
      const whSecret = 'whsec_test_123';
      const razorpay = new RazorpayService(
        makeConfig({
          RAZORPAY_KEY_ID: 'rzp_test_123456',
          RAZORPAY_KEY_SECRET: 'key_secret_abc',
          RAZORPAY_WEBHOOK_SECRET: whSecret,
        }),
      );

      const mockTx = {
        wallet: {
          update: jest.fn().mockResolvedValue({ id: BigInt(1), balance: 1500, currency: 'INR' }),
        },
        walletTransaction: {
          create: jest.fn().mockResolvedValue({ id: BigInt(10), amount: 500 }),
        },
      };
      const mockPrisma = {
        wallet: {
          findUnique: jest.fn().mockResolvedValue({ id: BigInt(1), balance: 1000, currency: 'INR' }),
        },
        walletTransaction: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
        invoice: {
          create: jest.fn().mockResolvedValue({ id: BigInt(1), invoiceNumber: 'INV-1' }),
        },
        $transaction: jest.fn((cb: any) => cb(mockTx)),
      } as any;

      const service = new WalletService(mockPrisma, razorpay, { emitToOrg: jest.fn() } as any);
      const payload = {
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_evt_1', amount: 50000, method: 'upi', notes: { organizationId: '1' } } } },
      };
      const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
      const sig = crypto.createHmac('sha256', whSecret).update(rawBuf).digest('hex');

      const first = await service.handleWebhook(payload, sig, rawBuf, 'evt_unique_1');
      expect(first).toEqual({ received: true });
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockTx.wallet.update).toHaveBeenCalledWith({
        where: { id: BigInt(1) },
        data: { balance: { increment: 500 } },
      });

      const duplicate = await service.handleWebhook(payload, sig, rawBuf, 'evt_unique_1');
      expect(duplicate).toEqual({ received: true, duplicate: true });
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('Meta Webhook & Public OTP endpoint security', () => {
    it('fails closed on Meta webhook signature verification when META_APP_SECRET is missing', () => {
      const controller = new WebhookReceiverController(
        {} as any,
        {} as any,
        {} as any,
        makeConfig({ META_APP_SECRET: '' }),
      );
      expect(() =>
        controller.receiveMeta({}, 'sha256=abc', { rawBody: Buffer.from('{}') }),
      ).toThrow(UnauthorizedException);

      const messenger = new MessengerService(makeConfig({ META_APP_SECRET: '' }));
      expect(messenger.verifyWebhookSignature(Buffer.from('{}'), 'sha256=abc')).toBe(false);
    });

    it('protects /webhooks/whatsapp/send-otp (no longer @Public) and restricts roles', () => {
      const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, WebhookReceiverController.prototype.sendOtpDirect);
      const roles = Reflect.getMetadata(ROLES_KEY, WebhookReceiverController.prototype.sendOtpDirect);
      expect(isPublic).toBeUndefined();
      expect(roles).toEqual([ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN]);
    });

    it('rejects unknown phone_number_id in webhooks instead of falling back to Organization #1', async () => {
      const mockPrisma = {
        whatsappNumber: { findFirst: jest.fn().mockResolvedValue(null) },
        organization: { findFirst: jest.fn().mockResolvedValue({ id: BigInt(1) }) },
      } as any;
      const receiver = new WebhookReceiverService(mockPrisma, {} as any, {} as any, {} as any, {} as any);

      await expect(receiver.resolveOrganizationIdForWhatsappNumber('UNKNOWN_PHONE_ID')).rejects.toThrow(
        BadRequestException,
      );
      expect(mockPrisma.organization.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('Suspended/Deleted Organization & Role isolation', () => {
    it('blocks suspended and soft-deleted organizations in JwtStrategy and ApiKeysService', async () => {
      const suspendedPrisma = {
        user: {
          findUnique: jest.fn().mockResolvedValue({
            id: BigInt(5),
            status: 'active',
            organizationId: BigInt(2),
            organization: { status: 'suspended', deletedAt: null },
          }),
        },
        apiKey: {
          findFirst: jest.fn().mockResolvedValue({
            id: BigInt(1),
            organizationId: BigInt(2),
            secret: '',
            organization: { id: BigInt(2), status: 'active', deletedAt: new Date() },
          }),
        },
      } as any;

      const jwtStrategy = new JwtStrategy(makeConfig({ JWT_ACCESS_SECRET: 'test-secret' }), suspendedPrisma);
      await expect(
        jwtStrategy.validate({ sub: 5, email: 'a@b.com', organizationId: 2, role: 'org_admin' }),
      ).rejects.toThrow(UnauthorizedException);

      const apiKeys = new ApiKeysService(suspendedPrisma);
      await expect(apiKeys.validate('wiz_abc')).rejects.toThrow(UnauthorizedException);
    });

    it('prevents org_admin from changing organization status and restricts listing to super_admin', () => {
      const controller = new OrganizationsController({ update: jest.fn() } as any);
      const listRoles = Reflect.getMetadata(ROLES_KEY, OrganizationsController.prototype.list);
      expect(listRoles).toEqual([ROLES.SUPER_ADMIN]);

      expect(() =>
        controller.update('2', { status: 'active' }, { role: ROLES.ORG_ADMIN, organizationId: 2 }),
      ).toThrow(ForbiddenException);
    });

    it('rejects explicit foreign whatsappNumberId instead of silently falling back', async () => {
      const mockPrisma = {
        whatsappNumber: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      } as any;
      const service = new MessagesService(
        mockPrisma,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

      await expect(
        service.sendText(2, 10, { whatsappNumberId: 1, to: '919999999999', text: 'hi' }),
      ).rejects.toThrow('WhatsApp number not found for this organization');
      expect(mockPrisma.whatsappNumber.findFirst).toHaveBeenCalledTimes(1);
    });
  });

  describe('AES-256-GCM CryptoService & Removal of Fake Status Timers', () => {
    it('encrypts and decrypts tokens via AES-256-GCM and fails closed without key', () => {
      const unconfigured = new CryptoService(makeConfig({ META_TOKEN_ENCRYPTION_KEY: '' }));
      expect(unconfigured.isConfigured()).toBe(false);
      expect(() => unconfigured.encrypt('secret-token')).toThrow();

      const keyHex = crypto.randomBytes(32).toString('hex');
      const svc = new CryptoService(makeConfig({ META_TOKEN_ENCRYPTION_KEY: keyHex }));
      expect(svc.isConfigured()).toBe(true);

      const enc = svc.encrypt('EAAG_real_meta_token_value');
      expect(enc.ciphertext).not.toContain('EAAG');
      expect(svc.decrypt(enc)).toBe('EAAG_real_meta_token_value');

      // Tampering with authTag must fail authentication
      const tampered = { ...enc, authTag: crypto.randomBytes(16).toString('base64') };
      expect(() => svc.decrypt(tampered)).toThrow();
    });

    it('contains zero fake scheduleStatus timers in messaging, campaign, or bot services', () => {
      expect((MessagesService.prototype as any).scheduleStatus).toBeUndefined();
      expect((CampaignSchedulerService.prototype as any).scheduleStatus).toBeUndefined();
      expect((BotEngineService.prototype as any).scheduleStatus).toBeUndefined();
    });
  });
});
