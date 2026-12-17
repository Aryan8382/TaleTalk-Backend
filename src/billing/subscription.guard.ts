import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BillingService } from './billing.service';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { ROLES } from '../common/types';

export const SKIP_SUBSCRIPTION_KEY = 'skipSubscriptionCheck';
export const SkipSubscriptionCheck = () =>
  SetMetadata(SKIP_SUBSCRIPTION_KEY, true);

@Injectable()
export class SubscriptionGuard implements CanActivate {
  constructor(
    private billing: BillingService,
    private reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const skip = this.reflector.getAllAndOverride<boolean>(
      SKIP_SUBSCRIPTION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skip) return true;

    const req = context.switchToHttp().getRequest();
    const user = req?.user;
    if (!user?.organizationId) return true;

    // Platform Super Admins retain management access unless impersonating a tenant check
    if (user.role === ROLES.SUPER_ADMIN) {
      return true;
    }

    await this.billing.assertAccess(Number(user.organizationId));
    return true;
  }
}
