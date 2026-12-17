import {
  BadRequestException,
  Body,
  Controller,
  Get,
  GoneException,
  Headers,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { WalletService } from './wallet.service';
import {
  CreatePaymentOrderDto,
  CreateQrCodeDto,
  RechargeDto,
  SimulateQrPaymentDto,
  VerifyPaymentDto,
} from './dto/wallet.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { ROLES } from '../common/types';

@ApiTags('Wallet')
@Controller('wallet')
@UseGuards(JwtAuthGuard, RolesGuard)
export class WalletController {
  constructor(
    private wallet: WalletService,
    private config: ConfigService,
  ) {}

  private assertLegacyRechargesEnabled() {
    if (this.config.get<string>('ENABLE_WALLET_RECHARGES', 'false') !== 'true') {
      throw new GoneException(
        'Prepaid wallet recharges are retired. Please manage SaaS subscriptions under Billing.',
      );
    }
  }

  @ApiBearerAuth()
  @Get()
  balance(@CurrentUser() user: any) {
    return this.wallet.getReadOnlyWallet(user.organizationId);
  }

  @ApiBearerAuth()
  @Post('recharge')
  @Roles(ROLES.SUPER_ADMIN)
  recharge(@CurrentUser() user: any, @Body() dto: RechargeDto) {
    this.assertLegacyRechargesEnabled();
    const targetOrgId = dto.organizationId || user.organizationId;
    return this.wallet.recharge(targetOrgId, dto.amount, dto.method || 'manual');
  }

  // ══════════════════════════════════════════════════════
  // RAZORPAY ENDPOINTS
  // ══════════════════════════════════════════════════════

  /**
   * 1. Create standard Razorpay Order (Card / UPI / NetBanking)
   */
  @ApiBearerAuth()
  @Post('razorpay/create-order')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN, ROLES.RESELLER)
  createOrder(@CurrentUser() user: any, @Body() dto: CreatePaymentOrderDto) {
    this.assertLegacyRechargesEnabled();
    return this.wallet.createPaymentOrder(user.organizationId, user.sub, dto.amount);
  }

  /**
   * 2. Create Dynamic UPI QR Code
   */
  @ApiBearerAuth()
  @Post('razorpay/create-qr')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN, ROLES.RESELLER)
  createQr(@CurrentUser() user: any, @Body() dto: CreateQrCodeDto) {
    this.assertLegacyRechargesEnabled();
    return this.wallet.createQrPayment(user.organizationId, user.sub, dto.amount);
  }

  /**
   * 3. Verify client payment signature
   */
  @ApiBearerAuth()
  @Post('razorpay/verify')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN, ROLES.RESELLER)
  verifyPayment(@CurrentUser() user: any, @Body() dto: VerifyPaymentDto) {
    this.assertLegacyRechargesEnabled();
    return this.wallet.verifyAndCreditPayment(user.organizationId, user.sub, dto);
  }

  /**
   * 4. Simulate QR scan payment (restricted to SUPER_ADMIN)
   */
  @ApiBearerAuth()
  @Post('razorpay/simulate-qr')
  @Roles(ROLES.SUPER_ADMIN)
  simulateQrPayment(@CurrentUser() user: any, @Body() dto: SimulateQrPaymentDto) {
    this.assertLegacyRechargesEnabled();
    return this.wallet.simulateQrPayment(user.organizationId, user.sub, dto.qrId, dto.amount);
  }

  /**
   * 5. Public Webhook from Razorpay
   */
  @Public()
  @Post('razorpay/webhook')
  webhook(
    @Body() body: any,
    @Headers('x-razorpay-signature') signature: string,
    @Headers('x-razorpay-event-id') eventId: string,
    @Req() req: any,
  ) {
    this.assertLegacyRechargesEnabled();
    const rawBody = Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : typeof req.rawBody === 'string'
        ? Buffer.from(req.rawBody, 'utf8')
        : null;
    if (!rawBody) {
      throw new BadRequestException('Raw request body unavailable for webhook verification');
    }
    return this.wallet.handleWebhook(body, signature || '', rawBody, eventId || '');
  }

  // ══════════════════════════════════════════════════════
  // TRANSACTIONS & INVOICES
  // ══════════════════════════════════════════════════════

  @ApiBearerAuth()
  @Get('transactions')
  transactions(
    @CurrentUser() user: any,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.wallet.transactions(user.organizationId, +page, +limit);
  }

  @ApiBearerAuth()
  @Get('invoices')
  invoices(@CurrentUser() user: any) {
    return this.wallet.invoices(user.organizationId);
  }

  @ApiBearerAuth()
  @Get('invoices/:id')
  invoice(@CurrentUser() user: any, @Param('id') id: string) {
    return this.wallet.invoiceDetail(user.organizationId, +id, user.role);
  }
}
