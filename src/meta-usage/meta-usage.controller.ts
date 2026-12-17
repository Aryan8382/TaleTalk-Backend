import { Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MetaUsageService } from './meta-usage.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { SubscriptionGuard } from '../billing/subscription.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ROLES } from '../common/types';

@ApiTags('Meta Usage Analytics (Informational Only)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
@Controller('usage')
export class MetaUsageController {
  constructor(private readonly usage: MetaUsageService) {}

  @Get('summary')
  summary(
    @CurrentUser() user: any,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.usage.getSummary(user.organizationId, { from, to });
  }

  @Get('rate-cards')
  rateCards() {
    return this.usage.listRateCards();
  }

  @Post('sync-meta')
  @Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
  syncMeta(@CurrentUser() user: any, @Query('days') days = '30') {
    return this.usage.syncOfficialGraphAnalytics(user.organizationId, +days || 30);
  }
}
