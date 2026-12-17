import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { PrismaService } from '../common/prisma.service';
import { UsersService } from '../users/users.service';
import { BillingService } from '../billing/billing.service';
import { MessengerService } from '../messages/messenger.service';
import { ROLES } from '../common/types';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { RegisterDto } from './dto/register.dto';
import {
  CompleteOtpRegistrationDto,
  SendMobileOtpDto,
  VerifyMobileOtpDto,
} from './dto/otp.dto';

const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 30 * 1000; // 30 seconds
const OTP_MAX_PER_HOUR_MOBILE = 5;
const OTP_MAX_PER_HOUR_IP = 30;
const OTP_MAX_ATTEMPTS = 5;
const OTP_REGISTRATION_WINDOW_MS = 15 * 60 * 1000;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private config: ConfigService,
    private users: UsersService,
    @Optional() private billing?: BillingService,
    @Optional() private messenger?: MessengerService,
  ) {}

  // ==========================================
  // MOBILE NORMALIZATION & HASH HELPERS
  // ==========================================

  normalizeMobileE164(rawMobile: string, rawCountryCode = '+91'): string {
    const cleaned = String(rawMobile || '').replace(/[\s()-]/g, '').trim();
    if (!cleaned) {
      throw new BadRequestException('Mobile number is required');
    }

    let e164 = '';
    if (cleaned.startsWith('+')) {
      e164 = `+${cleaned.slice(1).replace(/\D/g, '')}`;
    } else {
      let cc = String(rawCountryCode || '+91').replace(/\D/g, '') || '91';
      let digits = cleaned.replace(/\D/g, '');
      if (digits.startsWith('0') && digits.length === 11) {
        digits = digits.slice(1);
      }
      if (digits.startsWith(cc) && digits.length > 10) {
        e164 = `+${digits}`;
      } else {
        e164 = `+${cc}${digits}`;
      }
    }

    if (!/^\+[1-9]\d{6,14}$/.test(e164)) {
      throw new BadRequestException(
        'Enter a valid mobile number with country code (e.g. +91 9876543210).',
      );
    }
    return e164;
  }

  private getMobileLookupVariants(e164: string): string[] {
    const digits = e164.replace(/\D/g, '');
    const variants = new Set<string>([e164, digits]);
    if (e164.startsWith('+91') && digits.length === 12) {
      variants.add(digits.slice(2));
      variants.add(`0${digits.slice(2)}`);
    }
    return Array.from(variants);
  }

  private maskMobile(e164: string): string {
    if (e164.length <= 6) return e164;
    return `${e164.slice(0, 4)}****${e164.slice(-4)}`;
  }

  private hashOtp(salt: string, otp: string): string {
    return createHash('sha256').update(`${salt}:${otp}`).digest('hex');
  }

  private async getPlatformAccessSummary(organizationId: bigint, roleName?: string) {
    if (roleName === ROLES.SUPER_ADMIN) {
      return {
        allowed: true,
        status: 'super_admin',
        paymentStatus: 'PAID',
        autoPayStatus: 'NOT_ENABLED',
        accessStatus: 'ACTIVE',
        refundStatus: null,
        billingProvider: null,
      };
    }
    if (!this.billing) {
      return {
        allowed: false,
        status: 'unpaid',
        paymentStatus: 'UNPAID',
        autoPayStatus: 'NOT_ENABLED',
        accessStatus: 'LOCKED',
        refundStatus: null,
        billingProvider: null,
      };
    }
    const check = await this.billing.checkAccess(Number(organizationId));
    return {
      allowed: check.allowed,
      status: check.status,
      paymentStatus: check.paymentStatus || (check.allowed ? 'PAID' : 'UNPAID'),
      autoPayStatus: check.autoPayStatus || 'NOT_ENABLED',
      accessStatus: check.accessStatus || (check.allowed ? 'ACTIVE' : 'LOCKED'),
      refundStatus: check.refundStatus ?? null,
      billingProvider: check.billingProvider ?? null,
      platformFeeAmount: check.platformFeeAmount ?? null,
      currentPeriodEnd: check.currentPeriodEnd ?? null,
      paidThroughAt: check.paidThroughAt ?? check.currentPeriodEnd ?? null,
      nextBillingAt: check.nextBillingAt ?? null,
      lastPaymentAt: check.lastPaymentAt ?? null,
      graceEndsAt: check.graceEndsAt ?? null,
      code: check.code,
      message: check.message,
    };
  }

  private async getOrgOnboardingState(organizationId: bigint, roleName?: string) {
    const [org, connectedWaba, platformAccess] = await Promise.all([
      this.prisma.organization.findUnique({
        where: { id: organizationId },
        select: { onboardingCompleted: true },
      }),
      this.prisma.wabaAccount.findFirst({
        where: {
          organizationId,
          status: 'connected',
          numbers: { some: {} },
        },
        select: { id: true },
      }),
      this.getPlatformAccessSummary(organizationId, roleName),
    ]);
    return {
      onboardingCompleted: Boolean(org?.onboardingCompleted),
      hasConnectedWaba: Boolean(connectedWaba),
      platformAccess,
    };
  }

  private async createOrganizationAdminTx(
    tx: any,
    params: {
      organizationName: string;
      firstName: string;
      lastName?: string;
      email?: string | null;
      mobile?: string | null;
      mobileVerifiedAt?: Date | null;
      passwordHash: string;
      gstin?: string | null;
    },
  ) {
    const baseSlug =
      params.organizationName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '') || 'workspace';
    const uniqueSlug = `${baseSlug}-${randomUUID().replace(/-/g, '').slice(0, 6)}`;

    const org = await tx.organization.create({
      data: {
        name: params.organizationName.trim(),
        slug: uniqueSlug,
        email: params.email || null,
        phone: params.mobile || null,
        gstin: params.gstin?.trim() || null,
        billingName: params.organizationName.trim(),
        status: 'active',
        onboardingCompleted: false,
      },
    });

    const orgAdminRole = await tx.role.create({
      data: {
        organizationId: org.id,
        name: ROLES.ORG_ADMIN,
        description: 'Organization Administrator',
      },
    });

    await tx.role.createMany({
      data: [
        { organizationId: org.id, name: ROLES.SUPERVISOR, description: 'Supervisor' },
        { organizationId: org.id, name: ROLES.AGENT, description: 'Support Agent' },
        { organizationId: org.id, name: ROLES.RESELLER, description: 'Reseller' },
      ],
    });

    const user = await tx.user.create({
      data: {
        organizationId: org.id,
        roleId: orgAdminRole.id,
        firstName: params.firstName.trim(),
        lastName: (params.lastName || '').trim(),
        email: params.email || null,
        mobile: params.mobile || null,
        mobileVerifiedAt: params.mobileVerifiedAt || null,
        passwordHash: params.passwordHash,
        status: 'active',
      },
      include: { role: true, organization: true },
    });

    const trial = this.billing
      ? await this.billing.startTrialForOrganizationTx(
          tx,
          Number(org.id),
          'platform_monthly',
          Number(user.id),
        )
      : null;

    return { user, org, trial };
  }

  // ==========================================
  // MOBILE OTP AUTH (SEND -> VERIFY -> COMPLETE NEW REGISTRATION)
  // ==========================================

  async sendMobileOtp(dto: SendMobileOtpDto, ip: string) {
    const e164 = this.normalizeMobileE164(dto.mobile, dto.countryCode || '+91');
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);

    const [latestActive, hourlyMobileCount, hourlyIpCount] = await Promise.all([
      this.prisma.mobileOtpChallenge.findFirst({
        where: { mobile: e164, consumedAt: null },
        orderBy: { id: 'desc' },
      }),
      this.prisma.mobileOtpChallenge.count({
        where: { mobile: e164, createdAt: { gte: oneHourAgo } },
      }),
      ip && ip !== 'unknown'
        ? this.prisma.mobileOtpChallenge.count({
            where: { ipAddress: ip, createdAt: { gte: oneHourAgo } },
          })
        : Promise.resolve(0),
    ]);

    if (latestActive && latestActive.cooldownUntil > now) {
      const waitSec = Math.max(
        1,
        Math.ceil((latestActive.cooldownUntil.getTime() - now.getTime()) / 1000),
      );
      throw new HttpException(
        `Please wait ${waitSec}s before resending OTP.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (hourlyMobileCount >= OTP_MAX_PER_HOUR_MOBILE) {
      throw new HttpException(
        'Too many OTP requests for this mobile number. Try again after an hour.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (hourlyIpCount >= OTP_MAX_PER_HOUR_IP) {
      throw new HttpException(
        'Too many OTP requests from this network. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const otp = String(randomInt(100000, 1000000));
    const salt = randomUUID().replace(/-/g, '');
    const otpHash = this.hashOtp(salt, otp);

    const platformToken = (
      this.config.get<string>('PLATFORM_OTP_WABA_ACCESS_TOKEN') || ''
    ).trim();
    const platformWabaId = (
      this.config.get<string>('PLATFORM_OTP_WABA_ID') || ''
    ).trim();
    const platformPhoneNumberId = (
      this.config.get<string>('PLATFORM_OTP_PHONE_NUMBER_ID') || ''
    ).trim();
    const templateName = (
      this.config.get<string>('PLATFORM_OTP_TEMPLATE_NAME') || 'nextdeal_auth_code'
    ).trim();
    const templateLanguage = (
      this.config.get<string>('PLATFORM_OTP_TEMPLATE_LANGUAGE') || 'en_US'
    ).trim();
    const allowDevPreview =
      process.env.NODE_ENV !== 'production' &&
      this.config.get<string>('ALLOW_DEV_OTP_PREVIEW', 'false') === 'true';

    let deliveryChannel = 'whatsapp_platform_waba';
    let messageId: string | undefined;
    let devPreviewOtp: string | undefined;

    if (platformToken && platformPhoneNumberId && this.messenger) {
      const recipientsDigits = e164.replace(/\D/g, '');
      const sendRes = await this.messenger.sendAuthOtpTemplate(
        recipientsDigits,
        otp,
        templateName,
        templateLanguage,
        {
          accessToken: platformToken,
          phoneNumberId: platformPhoneNumberId,
          wabaId: platformWabaId,
        },
      );
      if (sendRes.status === 'failed') {
        throw new BadRequestException(
          `Failed to send WhatsApp OTP via Meta: ${sendRes.error || 'Unknown error'}`,
        );
      }
      messageId = sendRes.metaMessageId;
    } else if (allowDevPreview) {
      deliveryChannel = 'local_dev';
      devPreviewOtp = otp;
      this.logger.warn(
        `PLATFORM OTP WABA not configured; generated local dev OTP for ${this.maskMobile(e164)}`,
      );
    } else {
      throw new ServiceUnavailableException(
        'Platform WhatsApp OTP service is not configured. Set PLATFORM_OTP_WABA_ACCESS_TOKEN and PLATFORM_OTP_PHONE_NUMBER_ID in backend/.env.',
      );
    }

    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);
    const cooldownUntil = new Date(now.getTime() + OTP_RESEND_COOLDOWN_MS);
    const nextResendCount = latestActive ? latestActive.resendCount + 1 : 1;

    await this.prisma.$transaction(async (tx) => {
      if (latestActive) {
        await tx.mobileOtpChallenge.updateMany({
          where: { mobile: e164, consumedAt: null },
          data: { consumedAt: now },
        });
      }
      await tx.mobileOtpChallenge.create({
        data: {
          mobile: e164,
          otpHash,
          salt,
          provider: deliveryChannel,
          attemptsCount: 0,
          resendCount: nextResendCount,
          expiresAt,
          cooldownUntil,
          ipAddress: ip || null,
        },
      });
    });

    return {
      success: true,
      mobile: e164,
      maskedMobile: this.maskMobile(e164),
      deliveryChannel,
      messageId,
      expiresInSeconds: Math.floor(OTP_EXPIRY_MS / 1000),
      resendAfterSeconds: Math.floor(OTP_RESEND_COOLDOWN_MS / 1000),
      ...(devPreviewOtp ? { devPreviewOtp } : {}),
    };
  }

  async verifyMobileOtp(dto: VerifyMobileOtpDto, ip: string, device?: string) {
    const e164 = this.normalizeMobileE164(dto.mobile, dto.countryCode || '+91');
    const now = new Date();

    const challenge = await this.prisma.mobileOtpChallenge.findFirst({
      where: { mobile: e164, consumedAt: null },
      orderBy: { id: 'desc' },
    });

    if (!challenge) {
      throw new BadRequestException(
        'No active OTP challenge found for this number. Please send a new OTP.',
      );
    }
    if (challenge.expiresAt < now) {
      throw new BadRequestException('OTP has expired. Please request a new OTP.');
    }
    if (challenge.attemptsCount >= OTP_MAX_ATTEMPTS) {
      throw new HttpException(
        'Maximum OTP verification attempts reached. Please request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const expectedBuf = Buffer.from(challenge.otpHash, 'hex');
    const providedBuf = Buffer.from(this.hashOtp(challenge.salt, dto.otp.trim()), 'hex');
    const match =
      expectedBuf.length > 0 &&
      expectedBuf.length === providedBuf.length &&
      timingSafeEqual(expectedBuf, providedBuf);

    if (!match) {
      const nextAttempts = challenge.attemptsCount + 1;
      await this.prisma.mobileOtpChallenge.update({
        where: { id: challenge.id },
        data: { attemptsCount: nextAttempts },
      });
      const left = Math.max(0, OTP_MAX_ATTEMPTS - nextAttempts);
      throw new UnauthorizedException(
        left > 0
          ? `Invalid OTP. ${left} attempt${left === 1 ? '' : 's'} remaining.`
          : 'Invalid OTP. Maximum attempts reached; request a new OTP.',
      );
    }

    // Look up existing user ONLY after valid OTP match
    const variants = this.getMobileLookupVariants(e164);
    const existingUser = await this.prisma.user.findFirst({
      where: { mobile: { in: variants } },
      include: {
        role: true,
        organization: { select: { id: true, status: true, deletedAt: true } },
      },
      orderBy: { id: 'asc' },
    });

    if (existingUser) {
      if (existingUser.status !== 'active') {
        throw new UnauthorizedException('User account is inactive');
      }
      if (
        !existingUser.organization ||
        existingUser.organization.status !== 'active' ||
        existingUser.organization.deletedAt
      ) {
        throw new UnauthorizedException('Organization account is suspended or inactive');
      }

      const consumed = await this.prisma.$transaction(async (tx) => {
        const mark = await tx.mobileOtpChallenge.updateMany({
          where: { id: challenge.id, consumedAt: null },
          data: { verifiedAt: now, consumedAt: now },
        });
        if (mark.count === 0) {
          throw new UnauthorizedException('OTP already used. Please request a new OTP.');
        }
        await tx.user.update({
          where: { id: existingUser.id },
          data: { lastLogin: now, mobileVerifiedAt: existingUser.mobileVerifiedAt || now },
        });
        return true;
      });

      if (consumed) {
        const [tokens, onboarding] = await Promise.all([
          this.issueTokens(existingUser, ip, device),
          this.getOrgOnboardingState(existingUser.organizationId, existingUser.role?.name),
        ]);
        return {
          status: 'authenticated',
          isNewUser: false,
          ...tokens,
          ...onboarding,
        };
      }
    }

    // New user: mark verifiedAt ONLY — DO NOT create User/Organization until step completes!
    await this.prisma.mobileOtpChallenge.update({
      where: { id: challenge.id },
      data: { verifiedAt: challenge.verifiedAt || now },
    });

    const accessSecret = this.config.get<string>('JWT_ACCESS_SECRET');
    const registrationToken = this.jwt.sign(
      {
        purpose: 'otp_registration',
        challengeId: Number(challenge.id),
        mobile: e164,
      },
      { secret: accessSecret, expiresIn: '15m' },
    );

    return {
      status: 'registration_required',
      isNewUser: true,
      mobile: e164,
      registrationToken,
    };
  }

  async completeOtpRegistration(
    dto: CompleteOtpRegistrationDto,
    ip: string,
    device?: string,
  ) {
    let decoded: any;
    try {
      const accessSecret = this.config.get<string>('JWT_ACCESS_SECRET');
      decoded = this.jwt.verify(dto.registrationToken, { secret: accessSecret });
    } catch {
      throw new UnauthorizedException(
        'OTP verification session expired. Please verify your mobile number again.',
      );
    }

    if (decoded?.purpose !== 'otp_registration' || !decoded?.challengeId || !decoded?.mobile) {
      throw new UnauthorizedException('Invalid registration token.');
    }

    const cleanEmail = dto.email?.trim() ? dto.email.trim().toLowerCase() : null;
    const now = new Date();
    const minVerifiedAt = new Date(now.getTime() - OTP_REGISTRATION_WINDOW_MS);
    const randomPwHash = await bcrypt.hash(randomUUID() + randomUUID(), 10);

    const created = await this.prisma.$transaction(async (tx) => {
      const challenge = await tx.mobileOtpChallenge.findUnique({
        where: { id: BigInt(decoded.challengeId) },
      });
      if (
        !challenge ||
        challenge.mobile !== decoded.mobile ||
        !challenge.verifiedAt ||
        challenge.verifiedAt < minVerifiedAt
      ) {
        throw new UnauthorizedException(
          'OTP challenge has expired or was not verified. Please verify OTP again.',
        );
      }

      const consumeRes = await tx.mobileOtpChallenge.updateMany({
        where: { id: challenge.id, consumedAt: null },
        data: { consumedAt: now },
      });
      if (consumeRes.count !== 1) {
        throw new UnauthorizedException('OTP verification was already used.');
      }

      const variants = this.getMobileLookupVariants(challenge.mobile);
      const dupMobile = await tx.user.findFirst({
        where: { mobile: { in: variants } },
      });
      if (dupMobile) {
        throw new ConflictException('Mobile number is already registered. Please sign in.');
      }

      if (cleanEmail) {
        const dupEmail = await tx.user.findUnique({ where: { email: cleanEmail } });
        if (dupEmail) {
          throw new ConflictException('Email is already registered.');
        }
      }

      return this.createOrganizationAdminTx(tx, {
        organizationName: dto.businessName,
        firstName: dto.firstName,
        lastName: dto.lastName,
        email: cleanEmail,
        mobile: challenge.mobile,
        mobileVerifiedAt: challenge.verifiedAt,
        passwordHash: randomPwHash,
        gstin: dto.gstin,
      });
    });

    const [tokens, platformAccess] = await Promise.all([
      this.issueTokens(created.user, ip, device),
      this.getPlatformAccessSummary(created.org.id, created.user.role?.name),
    ]);
    return {
      status: 'authenticated',
      isNewUser: true,
      ...tokens,
      organization: created.org,
      trial: created.trial,
      platformAccess,
      onboardingCompleted: false,
      hasConnectedWaba: false,
    };
  }

  // ==========================================
  // EMAIL / PASSWORD AUTH (ADMIN & STAFF)
  // ==========================================

  async register(dto: RegisterDto, ip: string, device?: string) {
    const email = dto.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException('Email is already registered');
    }
    const passwordHash = await bcrypt.hash(dto.password, 10);

    const created = await this.prisma.$transaction(async (tx) => {
      return this.createOrganizationAdminTx(tx, {
        organizationName: dto.organizationName,
        firstName: dto.firstName,
        lastName: dto.lastName,
        email,
        mobile: dto.phone?.trim() || null,
        passwordHash,
        gstin: dto.gstin,
      });
    });

    const [tokens, platformAccess] = await Promise.all([
      this.issueTokens(created.user, ip, device),
      this.getPlatformAccessSummary(created.org.id, created.user.role?.name),
    ]);
    return {
      ...tokens,
      organization: created.org,
      trial: created.trial,
      platformAccess,
      onboardingCompleted: false,
      hasConnectedWaba: false,
    };
  }

  async login(dto: LoginDto, ip: string, device?: string) {
    const user = await this.users.findByEmail(dto.email);
    if (!user || user.status !== 'active') {
      throw new UnauthorizedException('Invalid credentials');
    }
    if (!user.organization || user.organization.status !== 'active' || user.organization.deletedAt) {
      throw new UnauthorizedException('Organization account is suspended or inactive');
    }
    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) throw new UnauthorizedException('Invalid credentials');

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLogin: new Date() },
    });

    const [tokens, onboarding] = await Promise.all([
      this.issueTokens(user, ip, device),
      this.getOrgOnboardingState(user.organizationId, user.role?.name),
    ]);
    return { ...tokens, ...onboarding };
  }

  private extractRefreshTokenKey(tokenOrJwt: string): string {
    if (!tokenOrJwt) return '';
    try {
      const refreshSecret = this.config.get<string>('JWT_REFRESH_SECRET');
      const decoded: any = this.jwt.verify(tokenOrJwt, { secret: refreshSecret });
      if (decoded?.jti) {
        return decoded.jti;
      }
    } catch {
      // Fallback to direct string matching
    }
    return tokenOrJwt;
  }

  async refresh(dto: RefreshDto, ip: string, device?: string) {
    const tokenKey = this.extractRefreshTokenKey(dto.refreshToken);
    const session = await this.prisma.loginSession.findFirst({
      where: {
        OR: [{ refreshToken: tokenKey }, { refreshToken: dto.refreshToken }],
      },
      include: {
        user: {
          include: {
            role: true,
            organization: { select: { id: true, status: true, deletedAt: true } },
          },
        },
      },
    });
    if (!session || session.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
    const user = session.user;
    if (user.status !== 'active') {
      throw new UnauthorizedException('Account is inactive');
    }
    if (!user.organization || user.organization.status !== 'active' || user.organization.deletedAt) {
      throw new UnauthorizedException('Organization account is suspended or inactive');
    }
    await this.prisma.loginSession.delete({ where: { id: session.id } });
    return this.issueTokens(user, ip, device);
  }

  async logout(refreshToken: string) {
    if (refreshToken) {
      const tokenKey = this.extractRefreshTokenKey(refreshToken);
      await this.prisma.loginSession.deleteMany({
        where: {
          OR: [{ refreshToken: tokenKey }, { refreshToken: refreshToken }],
        },
      });
    }
    return { success: true };
  }

  private async issueTokens(
    user: {
      id: bigint;
      email: string | null;
      mobile?: string | null;
      firstName?: string;
      lastName?: string;
      organizationId: bigint;
      role: { name: string };
    },
    ip: string,
    device?: string,
  ) {
    const payload = {
      sub: Number(user.id),
      email: user.email || '',
      mobile: user.mobile || null,
      firstName: user.firstName || undefined,
      lastName: user.lastName || undefined,
      organizationId: Number(user.organizationId),
      role: user.role.name,
    };
    const accessToken = this.jwt.sign(payload);
    const refreshToken = randomUUID() + randomUUID();

    const refreshSecret = this.config.get('JWT_REFRESH_SECRET');
    const refreshExpirySeconds = this.parseDuration(
      this.config.get('JWT_REFRESH_EXPIRES_IN') || '7d',
    );
    const refreshJwt = this.jwt.sign(
      { sub: payload.sub, jti: refreshToken },
      { secret: refreshSecret, expiresIn: refreshExpirySeconds },
    );

    await this.prisma.loginSession.create({
      data: {
        userId: user.id,
        refreshToken: refreshToken,
        expiresAt: new Date(Date.now() + refreshExpirySeconds * 1000),
        ipAddress: ip,
        device: device || null,
      },
    });

    const expiresIn = this.parseDuration(
      this.config.get('JWT_EXPIRES_IN') || '8h',
    );
    return { accessToken, refreshToken: refreshJwt, expiresIn, user: payload };
  }

  private parseDuration(value: string): number {
    const match = /^(\d+)([smhd])$/.exec(value);
    if (!match) return 3600;
    const n = parseInt(match[1], 10);
    const unit = match[2];
    const mult = { s: 1, m: 60, h: 3600, d: 86400 }[unit] || 3600;
    return n * mult;
  }

  async me(userId: number) {
    const user = await this.prisma.user.findUnique({
      where: { id: BigInt(userId) },
      include: { role: true, organization: true },
    });
    if (!user) throw new UnauthorizedException('User not found');
    const { passwordHash, ...safe } = user;
    const platformAccess = await this.getPlatformAccessSummary(
      user.organizationId,
      user.role?.name,
    );
    return { ...safe, platformAccess };
  }

  async changePassword(userId: number, current: string, next: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: BigInt(userId) },
    });
    if (!user) throw new UnauthorizedException('User not found');
    const valid = await bcrypt.compare(current, user.passwordHash);
    if (!valid) throw new UnauthorizedException('Current password is incorrect');
    const passwordHash = await bcrypt.hash(next, 10);
    await this.prisma.user.update({
      where: { id: user.id },
      data: { passwordHash },
    });
    await this.prisma.loginSession.deleteMany({ where: { userId: user.id } });
    return { success: true };
  }
}
