import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MinLength,
} from 'class-validator';

export class SendMobileOtpDto {
  @IsOptional()
  @IsString()
  countryCode?: string;

  @IsString()
  @MinLength(6)
  mobile!: string;
}

export class VerifyMobileOtpDto {
  @IsOptional()
  @IsString()
  countryCode?: string;

  @IsString()
  @MinLength(6)
  mobile!: string;

  @IsString()
  @Matches(/^\d{6}$/, { message: 'OTP must be a 6-digit numeric code' })
  otp!: string;
}

export class CompleteOtpRegistrationDto {
  @IsString()
  registrationToken!: string;

  @IsString()
  @MinLength(2)
  businessName!: string;

  @IsString()
  @MinLength(1)
  firstName!: string;

  @IsOptional()
  @IsString()
  lastName?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  gstin?: string;
}
