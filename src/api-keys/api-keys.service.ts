import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { PrismaService } from '../common/prisma.service';

@Injectable()
export class ApiKeysService {
  constructor(private prisma: PrismaService) { }

  /**
   * Generates a new API key and cryptographically hashes the secret before storing.
   * The raw secret is returned ONCE to the user and never stored in plaintext.
   */
  async generate(organizationId: number) {
    const apiKey = `wiz_${randomUUID().replace(/-/g, '')}`;
    const rawSecret = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    const hashedSecret = createHash('sha256').update(rawSecret).digest('hex');

    const key = await this.prisma.apiKey.create({
      data: {
        organizationId: BigInt(organizationId),
        apiKey,
        secret: hashedSecret,
      },
    });
    return {
      id: Number(key.id),
      apiKey,
      secret: rawSecret,
      createdAt: key.createdAt,
      note: 'Store the secret securely — it is shown only once and cannot be retrieved again.',
    };
  }

  async list(organizationId: number) {
    const keys = await this.prisma.apiKey.findMany({
      where: { organizationId: BigInt(organizationId) },
      orderBy: { createdAt: 'desc' },
    });
    return keys.map((k) => ({
      id: Number(k.id),
      apiKey: k.apiKey,
      active: k.active,
      createdAt: k.createdAt,
      secret: undefined,
    }));
  }

  async revoke(organizationId: number, id: number) {
    const key = await this.prisma.apiKey.findFirst({
      where: { id: BigInt(id), organizationId: BigInt(organizationId) },
    });
    if (!key) throw new NotFoundException('API key not found');
    await this.prisma.apiKey.delete({ where: { id: key.id } });
    return { success: true };
  }

  async validate(apiKey: string, secret?: string) {
    const key = await this.prisma.apiKey.findFirst({
      where: { apiKey, active: true },
      include: { organization: { select: { id: true, status: true, deletedAt: true } } },
    });
    if (!key) throw new UnauthorizedException('Invalid API key');
    if (!key.organization || key.organization.status !== 'active' || key.organization.deletedAt) {
      throw new UnauthorizedException('Organization account is suspended or inactive');
    }

    if (key.secret) {
      if (!secret) {
        throw new UnauthorizedException('Missing X-Api-Secret header');
      }
      const hashedProvided = createHash('sha256').update(secret).digest('hex');

      const expectedBuffer = Buffer.from(key.secret, 'utf8');
      const hashBuffer = Buffer.from(hashedProvided, 'utf8');
      const secretBuffer = Buffer.from(secret, 'utf8');

      const isValidHash =
        expectedBuffer.length === hashBuffer.length &&
        timingSafeEqual(expectedBuffer, hashBuffer);

      const isValidPlaintext =
        expectedBuffer.length === secretBuffer.length &&
        timingSafeEqual(expectedBuffer, secretBuffer);

      if (!isValidHash && !isValidPlaintext) {
        throw new UnauthorizedException('Invalid API secret');
      }
    }

    return {
      organizationId: Number(key.organizationId),
      apiKeyId: Number(key.id),
    };
  }
}
