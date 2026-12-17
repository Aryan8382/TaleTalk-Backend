import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/prisma.service';
import { JwtPayload } from '../../common/types';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get('JWT_ACCESS_SECRET'),
    });
  }

  async validate(payload: JwtPayload) {
    // Immediate token revocation for deactivated/deleted users or suspended organizations
    const user = await this.prisma.user.findUnique({
      where: { id: BigInt(payload.sub) },
      select: {
        id: true,
        status: true,
        organizationId: true,
        organization: { select: { status: true, deletedAt: true } },
      },
    });

    if (!user || user.status !== 'active') {
      throw new UnauthorizedException('User account is inactive or has been deactivated');
    }

    if (!user.organization || user.organization.status !== 'active' || user.organization.deletedAt) {
      throw new UnauthorizedException('Organization account is suspended or inactive');
    }

    return {
      sub: payload.sub,
      email: payload.email,
      organizationId: Number(user.organizationId),
      role: payload.role,
    };
  }
}
