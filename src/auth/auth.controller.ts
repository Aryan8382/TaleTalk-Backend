import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { RegisterDto } from './dto/register.dto';
import {
  CompleteOtpRegistrationDto,
  SendMobileOtpDto,
  VerifyMobileOtpDto,
} from './dto/otp.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { IpAddress } from '../common/decorators/ip-address.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService) {}

  @Public()
  @Post('otp/send')
  sendMobileOtp(@Body() dto: SendMobileOtpDto, @IpAddress() ip: string) {
    return this.auth.sendMobileOtp(dto, ip);
  }

  @Public()
  @Post('otp/verify')
  verifyMobileOtp(
    @Body() dto: VerifyMobileOtpDto,
    @IpAddress() ip: string,
    @Req() req: any,
  ) {
    return this.auth.verifyMobileOtp(dto, ip, req.headers['user-agent']);
  }

  @Public()
  @Post('otp/register')
  completeOtpRegistration(
    @Body() dto: CompleteOtpRegistrationDto,
    @IpAddress() ip: string,
    @Req() req: any,
  ) {
    return this.auth.completeOtpRegistration(dto, ip, req.headers['user-agent']);
  }

  @Public()
  @Post('register')
  register(@Body() dto: RegisterDto, @IpAddress() ip: string, @Req() req: any) {
    return this.auth.register(dto, ip, req.headers['user-agent']);
  }

  @Public()
  @Post('login')
  login(@Body() dto: LoginDto, @IpAddress() ip: string, @Req() req: any) {
    return this.auth.login(dto, ip, req.headers['user-agent']);
  }

  @Public()
  @Post('refresh')
  refresh(@Body() dto: RefreshDto, @IpAddress() ip: string, @Req() req: any) {
    return this.auth.refresh(dto, ip, req.headers['user-agent']);
  }

  @Public()
  @Post('logout')
  logout(@Body() dto: RefreshDto) {
    return this.auth.logout(dto.refreshToken);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Get('me')
  me(@CurrentUser('sub') userId: number) {
    return this.auth.me(userId);
  }

  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @Post('change-password')
  changePassword(
    @CurrentUser('sub') userId: number,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.auth.changePassword(userId, dto.currentPassword, dto.newPassword);
  }
}
