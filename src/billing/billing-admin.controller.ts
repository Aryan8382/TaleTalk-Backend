import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { BillingService } from './billing.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { WalletService } from '../wallet/wallet.service';
import {
  AdminSubscriptionActionDto,
  AdminUserAccessOverrideDto,
  CreatePlanDto,
  CreateRefundDto,
  UpdatePlanDto,
  UpdatePlatformBillingConfigDto,
} from './dto/billing.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ROLES } from '../common/types';

@ApiTags('SaaS Billing (Super Admin)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(ROLES.SUPER_ADMIN)
@Controller('admin/billing')
export class BillingAdminController {
  constructor(
    private billing: BillingService,
    private invoicePdf: InvoicePdfService,
    private wallet: WalletService,
  ) {}

  @Get('overview')
  overview() {
    return this.billing.adminOverview();
  }

  @Get('platform-config')
  getPlatformConfig() {
    return this.billing.adminGetPlatformConfig();
  }

  @Patch('platform-config')
  updatePlatformConfig(
    @CurrentUser() user: any,
    @Body() dto: UpdatePlatformBillingConfigDto,
  ) {
    return this.billing.adminUpdatePlatformConfig(dto, user.sub);
  }

  @Get('users-access')
  usersWithAccess() {
    return this.billing.adminListUsersWithAccess();
  }

  @Post('users/:userId/access')
  overrideUserAccess(
    @CurrentUser() user: any,
    @Param('userId') userId: string,
    @Body() dto: AdminUserAccessOverrideDto,
  ) {
    return this.billing.adminOverrideUserAccess(+userId, user.sub, dto);
  }

  @Post('reconcile')
  reconcileAll() {
    return this.billing.reconcileAllSubscriptions();
  }

  @Get('plans')
  plans() {
    return this.billing.getPublicPlans(true);
  }

  @Post('plans')
  createPlan(@CurrentUser() user: any, @Body() dto: CreatePlanDto) {
    return this.billing.adminCreatePlan(dto, user.sub);
  }

  @Patch('plans/:id')
  updatePlan(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdatePlanDto,
  ) {
    return this.billing.adminUpdatePlan(+id, dto, user.sub);
  }

  @Post('plans/:id/sync-razorpay')
  syncPlanToRazorpay(@Param('id') id: string) {
    return this.billing.adminSyncPlanToRazorpay(+id);
  }

  @Get('subscriptions')
  subscriptions(@Query('status') status?: string) {
    return this.billing.adminListSubscriptions(status);
  }

  @Patch('subscriptions/:id')
  overrideSubscription(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: AdminSubscriptionActionDto,
  ) {
    return this.billing.adminOverrideSubscription(+id, user.sub, dto);
  }

  @Get('payments')
  payments(@Query('status') status?: string) {
    return this.billing.adminListPayments(status);
  }

  @Post('payments/:id/refund')
  refundPayment(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: CreateRefundDto,
  ) {
    return this.billing.adminRefundPayment(+id, user.sub, dto);
  }

  @Post('refunds/:id/sync')
  syncRefundStatus(@Param('id') id: string) {
    return this.billing.adminSyncRefundStatus(+id);
  }

  @Get('refunds')
  refunds() {
    return this.billing.adminListRefunds();
  }

  @Get('invoices')
  invoices() {
    return this.billing.adminListInvoices();
  }

  @Get('invoices/:id/pdf')
  async downloadInvoicePdf(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Res() res: any,
  ) {
    const data = await this.billing.getInvoiceForPdf(
      +id,
      user.organizationId,
      user.role,
    );
    const pdf = await this.invoicePdf.generatePdfBuffer(data);
    const safeName = data.invoiceNumber.replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="invoice-${safeName}.pdf"`,
    );
    res.send(pdf);
  }

  @Get('webhook-events')
  webhookEvents() {
    return this.billing.adminListWebhookEvents();
  }

  @Get('historical-wallets')
  historicalWallets() {
    return this.wallet.getHistoricalWalletReport();
  }
}
