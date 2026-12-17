import {
  IsArray,
  IsBoolean,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
} from 'class-validator';

export class CompleteEmbeddedSignupDto {
  @IsString()
  code: string;

  @IsOptional()
  @IsString()
  wabaId?: string;

  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsString()
  phoneNumberId?: string;

  @IsOptional()
  @IsString()
  waacId?: string;

  @IsOptional()
  @IsString()
  messagingAccountId?: string;

  @IsIn(['CLOUD_API', 'COEXISTENCE'])
  onboardingMode: 'CLOUD_API' | 'COEXISTENCE';

  @IsOptional()
  @IsString()
  finishEvent?: string;

  @IsBoolean()
  consentAccepted: boolean;

  @IsOptional()
  @IsBoolean()
  syncHistory?: boolean;

  @IsOptional()
  @IsString()
  @Length(6, 6)
  @Matches(/^\d{6}$/, { message: 'Two-step verification PIN must be exactly 6 digits' })
  pin?: string;

  @IsOptional()
  @IsString()
  redirectUri?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  messagingAccountIds?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  primaryWaacIds?: string[];

  @IsOptional()
  @IsBoolean()
  isOnBizApp?: boolean;

  @IsOptional()
  @IsString()
  onboardingAttemptId?: string;

  @IsOptional()
  @IsObject()
  sessionInfo?: Record<string, any>;
}

export class SyncCoexistenceDto {
  @IsIn(['history', 'smb_app_state_sync', 'both'])
  syncType: 'history' | 'smb_app_state_sync' | 'both';
}

export class RegisterPhoneDto {
  @IsString()
  @Length(6, 6)
  @Matches(/^\d{6}$/, { message: 'PIN must be exactly 6 digits' })
  pin: string;
}
