import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  Injectable,
  Patch,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import * as crypto from 'crypto';
import { NextDealBridgeService, NextDealRoutingMode } from './nextdeal-bridge.service';
import { PrismaService } from '../common/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ROLES } from '../common/types';

@Injectable()
export class NextDealAdminGuard extends AuthGuard('jwt') implements CanActivate {
  constructor(private readonly config: ConfigService) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const provided = String(req.headers['x-nextdeal-kill-secret'] || '').trim();
    const expected = (this.config.get<string>('NEXTDEAL_KILL_SWITCH_SECRET') || '').trim();

    if (provided) {
      if (!expected) {
        throw new UnauthorizedException('Admin kill-switch secret is not configured');
      }
      const a = Buffer.from(provided, 'utf8');
      const b = Buffer.from(expected, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new UnauthorizedException('Invalid admin kill-switch secret');
      }
      req.user = { sub: 0, role: ROLES.SUPER_ADMIN, authMethod: 'kill_secret' };
      return true;
    }

    const ok = await (super.canActivate(context) as Promise<boolean>);
    if (!ok) return false;
    if (req.user?.role !== ROLES.SUPER_ADMIN) {
      throw new ForbiddenException('Super Admin role required');
    }
    return true;
  }
}

@ApiTags('NextDeal Runtime Routing & Kill Switch')
@ApiBearerAuth()
@UseGuards(NextDealAdminGuard)
@Controller('admin/nextdeal-routing')
export class NextDealAdminController {
  constructor(
    private readonly nextDealBridge: NextDealBridgeService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  async getStatus() {
    const state = await this.nextDealBridge.getRuntimeRoutingState();
    const recentCounts = await (this.prisma as any).nextDealRoutingAudit
      .groupBy({
        by: ['selectedHandler', 'forwardingResult'],
        _count: { _all: true },
      })
      .catch(() => []);
    return {
      ...state,
      auditSummary: recentCounts.map((r: any) => ({
        selectedHandler: r.selectedHandler,
        forwardingResult: r.forwardingResult,
        count: Number(r._count?._all || 0),
      })),
    };
  }

  @Patch()
  async updateRouting(
    @CurrentUser() user: any,
    @Body()
    body: {
      enabled?: boolean;
      mode?: NextDealRoutingMode;
      allowedTestSenders?: string[] | string;
    },
  ) {
    const validModes = new Set(['off', 'allowlist', 'brokers_and_onboarding']);
    if (body.mode !== undefined && !validModes.has(body.mode)) {
      throw new BadRequestException(
        'mode must be one of: off, allowlist, brokers_and_onboarding',
      );
    }

    const updated = await this.nextDealBridge.setRuntimeRoutingConfig({
      enabled: body.enabled,
      mode: body.mode,
      allowedTestSenders: body.allowedTestSenders,
      updatedBy: user?.sub ?? null,
    });

    await this.audit
      .log({
        organizationId: Number(user?.organizationId || 0) || undefined,
        userId: user?.sub ? Number(user.sub) : undefined,
        action: 'nextdeal.routing.updated',
        entity: 'system_settings',
        metadata: {
          enabled: updated.enabled,
          mode: updated.mode,
          allowedCount: updated.allowedTestSenders.length,
          authMethod: user?.authMethod || 'jwt',
        },
      })
      .catch(() => {});

    return updated;
  }

  @Get('audits')
  async listAudits(
    @Query('limit') limit = '50',
    @Query('senderPhone') senderPhone?: string,
    @Query('metaMessageId') metaMessageId?: string,
  ) {
    const take = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = await (this.prisma as any).nextDealRoutingAudit.findMany({
      where: {
        ...(senderPhone ? { senderPhone: { contains: senderPhone.trim() } } : {}),
        ...(metaMessageId ? { metaMessageId: metaMessageId.trim() } : {}),
      },
      orderBy: { id: 'desc' },
      take,
    });
    return { items: rows };
  }
}
