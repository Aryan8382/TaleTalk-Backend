import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { BillingService } from './billing.service';
import { InvoicePdfService } from './invoice-pdf.service';
import {
  CancelSubscriptionDto,
  ChangePlanDto,
  OneTimeOrderDto,
  ReconcilePaymentDto,
  RecordPaymentFailureDto,
  SelectTrialPlanDto,
  SubscribeDto,
  UpdateBillingProfileDto,
  VerifyOneTimePaymentDto,
  VerifySubscriptionPaymentDto,
} from './dto/billing.dto';
import { Public } from '../common/decorators/public.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ROLES } from '../common/types';

@ApiTags('SaaS Billing (Customer)')
@Controller('billing')
export class BillingController {
  constructor(
    private billing: BillingService,
    private invoicePdf: InvoicePdfService,
  ) {}

  @Public()
  @Get('plans')
  plans() {
    return this.billing.getPublicPlans(false);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Get('summary')
  summary(@CurrentUser() user: any) {
    return this.billing.getCustomerSummary(user.organizationId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Patch('profile')
  updateProfile(
    @CurrentUser() user: any,
    @Body() dto: UpdateBillingProfileDto,
  ) {
    return this.billing.updateBillingProfile(user.organizationId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('trial/select')
  selectTrialPlan(@CurrentUser() user: any, @Body() dto: SelectTrialPlanDto) {
    return this.billing.selectTrialPlan(user.organizationId, dto.planId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('subscribe')
  subscribe(@CurrentUser() user: any, @Body() dto: SubscribeDto) {
    return this.billing.subscribe(user.organizationId, user.sub, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('verify')
  verify(
    @CurrentUser() user: any,
    @Body() dto: VerifySubscriptionPaymentDto,
  ) {
    return this.billing.verifyPayment(user.organizationId, user.sub, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('onetime/order')
  createOneTimeOrder(
    @CurrentUser() user: any,
    @Body() dto: OneTimeOrderDto,
  ) {
    return this.billing.createOneTimeOrder(user.organizationId, user.sub, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('onetime/verify')
  verifyOneTime(
    @CurrentUser() user: any,
    @Body() dto: VerifyOneTimePaymentDto,
  ) {
    return this.billing.verifyOneTimePayment(
      user.organizationId,
      user.sub,
      dto,
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('payment-failed')
  recordPaymentFailure(
    @CurrentUser() user: any,
    @Body() dto: RecordPaymentFailureDto,
  ) {
    return this.billing.recordPaymentFailure(
      user.organizationId,
      user.sub,
      dto,
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('reconcile')
  reconcile(
    @CurrentUser() user: any,
    @Body() dto: ReconcilePaymentDto,
  ) {
    return this.billing.reconcileOrganizationSubscription(user.organizationId, {
      razorpaySubscriptionId: dto?.razorpaySubscriptionId,
      razorpayOrderId: dto?.razorpayOrderId,
    });
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('change-plan')
  changePlan(@CurrentUser() user: any, @Body() dto: ChangePlanDto) {
    return this.billing.changePlan(user.organizationId, user.sub, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  @Post('cancel')
  cancel(@CurrentUser() user: any, @Body() dto: CancelSubscriptionDto) {
    return this.billing.cancelSubscription(user.organizationId, dto);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Get('payments')
  payments(@CurrentUser() user: any) {
    return this.billing.listCustomerPayments(user.organizationId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Get('invoices')
  invoices(@CurrentUser() user: any) {
    return this.billing.listCustomerInvoices(user.organizationId);
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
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
}
