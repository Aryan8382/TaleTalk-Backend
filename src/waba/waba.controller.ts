import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { WabaService } from './waba.service';
import {
  CompleteEmbeddedSignupDto,
  RegisterPhoneDto,
  SyncCoexistenceDto,
} from './dto/waba.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ROLES } from '../common/types';
import { SubscriptionGuard } from '../billing/subscription.guard';

@ApiTags('WABA & Meta Embedded Signup')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
@Controller('waba')
export class WabaController {
  constructor(private waba: WabaService) {}

  @Get('embedded-signup/config')
  embeddedSignupConfig() {
    return this.waba.getEmbeddedSignupConfig();
  }

  @Get('coexistence/guide')
  coexistenceGuide() {
    return this.waba.getCoexistenceEligibilityGuide();
  }

  @Post('embedded-signup/complete')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  completeEmbeddedSignup(
    @CurrentUser() user: any,
    @Body() dto: CompleteEmbeddedSignupDto,
  ) {
    return this.waba.completeEmbeddedSignup(user.organizationId, user.sub, dto);
  }

  @Post(':id/coexistence/sync')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  syncCoexistence(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: SyncCoexistenceDto,
  ) {
    return this.waba.syncCoexistenceData(user.organizationId, +id, dto);
  }

  @Post('numbers/:numberId/register')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  registerPhone(
    @CurrentUser() user: any,
    @Param('numberId') numberId: string,
    @Body() dto: RegisterPhoneDto,
  ) {
    return this.waba.registerCloudApiPhone(user.organizationId, +numberId, dto.pin);
  }

  @Get('status')
  status(@CurrentUser() user: any) {
    return this.waba.status(user.organizationId);
  }

  @Get('onboarding/status')
  onboardingStatus(@CurrentUser() user: any) {
    return this.waba.getOnboardingStatus(user.organizationId);
  }

  @Post('onboarding/complete')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  completeOnboarding(@CurrentUser() user: any) {
    return this.waba.completeOnboarding(user.organizationId);
  }

  @Post(':id/refresh-billing-status')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  refreshBillingStatus(@CurrentUser() user: any, @Param('id') id: string) {
    return this.waba.refreshMetaBillingStatus(user.organizationId, +id);
  }

  @Get('numbers')
  numbers(@CurrentUser() user: any) {
    return this.waba.numbers(user.organizationId);
  }

  @Delete(':id')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  disconnect(@CurrentUser() user: any, @Param('id') id: string) {
    return this.waba.disconnect(user.organizationId, +id);
  }

  @Post(':id/webhook-secret')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  regenerate(@CurrentUser() user: any, @Param('id') id: string) {
    return this.waba.regenerateWebhookSecret(user.organizationId, +id);
  }

  @Post(':id/verify')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  verifyConnection(@CurrentUser() user: any, @Param('id') id: string) {
    return this.waba.verifyAndRefreshConnection(user.organizationId, +id);
  }

  @Post('numbers/:numberId/display-name/refresh')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  refreshDisplayNameStatus(
    @CurrentUser() user: any,
    @Param('numberId') numberId: string,
  ) {
    return this.waba.refreshDisplayNameStatus(user.organizationId, +numberId);
  }
}
