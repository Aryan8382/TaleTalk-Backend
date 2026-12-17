import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
  MinLength,
} from 'class-validator';

export class CreatePlanDto {
  @IsString()
  @MinLength(2)
  code!: string;

  @IsString()
  @MinLength(2)
  name!: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsIn(['monthly', 'yearly'])
  billingInterval!: 'monthly' | 'yearly';

  @IsNumber()
  @Min(1)
  priceInr!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  gstRate?: number;

  @IsOptional()
  @IsBoolean()
  gstInclusive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(90)
  trialDays?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30)
  graceDays?: number;

  @IsOptional()
  @IsObject()
  limits?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  isDraft?: boolean;

  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class UpdatePlanDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  priceInr?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  gstRate?: number;

  @IsOptional()
  @IsBoolean()
  gstInclusive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(90)
  trialDays?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30)
  graceDays?: number;

  @IsOptional()
  @IsObject()
  limits?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  isDraft?: boolean;

  @IsOptional()
  @IsInt()
  sortOrder?: number;
}

export class SubscribeDto {
  @IsOptional()
  @IsNumber()
  planId?: number;

  @IsOptional()
  @IsIn(['subscription', 'order'])
  preferredMode?: 'subscription' | 'order';

  @IsOptional()
  @IsIn(['upi', 'card', 'netbanking', 'emandate'])
  paymentMethodHint?: 'upi' | 'card' | 'netbanking' | 'emandate';

  @IsOptional()
  @IsBoolean()
  oneTimeAnnual?: boolean;
}

export class VerifySubscriptionPaymentDto {
  @IsString()
  razorpayPaymentId!: string;

  @IsString()
  razorpaySignature!: string;

  @IsOptional()
  @IsString()
  razorpaySubscriptionId?: string;

  @IsOptional()
  @IsString()
  razorpayOrderId?: string;

  @IsOptional()
  @IsNumber()
  subscriptionDbId?: number;
}

export class ChangePlanDto {
  @IsNumber()
  targetPlanId!: number;

  @IsOptional()
  @IsBoolean()
  cancelOldImmediately?: boolean;

  @IsOptional()
  @IsIn(['subscription', 'order'])
  preferredMode?: 'subscription' | 'order';
}

export class CancelSubscriptionDto {
  @IsOptional()
  @IsBoolean()
  cancelAtPeriodEnd?: boolean;

  @IsOptional()
  @IsString()
  reason?: string;
}

export class AdminSubscriptionActionDto {
  @IsIn([
    'activate',
    'extend',
    'suspend',
    'cancel',
    'expire',
    'set_plan',
    'grant_access',
    'revoke_access',
  ])
  action!:
    | 'activate'
    | 'extend'
    | 'suspend'
    | 'cancel'
    | 'expire'
    | 'set_plan'
    | 'grant_access'
    | 'revoke_access';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  extendDays?: number;

  @IsOptional()
  @IsNumber()
  planId?: number;

  @IsOptional()
  @IsString()
  reason?: string;
}

export class CreateRefundDto {
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  amountInr?: number;

  @IsOptional()
  @IsString()
  reason?: string;
}

export class UpdateBillingProfileDto {
  @IsOptional()
  @IsString()
  gstin?: string;

  @IsOptional()
  @IsString()
  billingName?: string;

  @IsOptional()
  @IsString()
  billingAddress?: string;

  @IsOptional()
  @IsString()
  billingState?: string;

  @IsOptional()
  @IsString()
  billingStateCode?: string;
}

export class SelectTrialPlanDto {
  @IsNumber()
  planId!: number;
}

export class OneTimeOrderDto {
  @IsNumber()
  planId!: number;

  @IsOptional()
  @IsIn(['card', 'upi', 'netbanking'])
  paymentMethodHint?: 'card' | 'upi' | 'netbanking';
}

export class VerifyOneTimePaymentDto {
  @IsString()
  razorpayOrderId!: string;

  @IsString()
  razorpayPaymentId!: string;

  @IsString()
  razorpaySignature!: string;

  @IsOptional()
  @IsNumber()
  subscriptionDbId?: number;
}

export class RecordPaymentFailureDto {
  @IsOptional()
  @IsString()
  razorpayOrderId?: string;

  @IsOptional()
  @IsString()
  razorpaySubscriptionId?: string;

  @IsOptional()
  @IsString()
  razorpayPaymentId?: string;

  @IsOptional()
  @IsString()
  failureCode?: string;

  @IsOptional()
  @IsString()
  failureReason?: string;

  @IsOptional()
  @IsIn(['razorpay', 'razorpay_onetime'])
  gateway?: 'razorpay' | 'razorpay_onetime';

  @IsOptional()
  @IsBoolean()
  moneyDebited?: boolean;

  @IsOptional()
  @IsString()
  bankRrn?: string;
}

export class UpdatePlatformBillingConfigDto {
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100000)
  monthlyFeeInr?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(50)
  gstRate?: number;

  @IsOptional()
  @IsBoolean()
  gstInclusive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30)
  gracePeriodDays?: number;

  @IsOptional()
  @IsBoolean()
  mandatoryPaymentGate?: boolean;

  @IsOptional()
  @IsString()
  planName?: string;
}

export class AdminUserAccessOverrideDto {
  @IsIn(['grant', 'revoke'])
  action!: 'grant' | 'revoke';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  durationDays?: number;

  @IsString()
  reason!: string;
}

export class ReconcilePaymentDto {
  @IsOptional()
  @IsString()
  razorpaySubscriptionId?: string;

  @IsOptional()
  @IsString()
  razorpayOrderId?: string;
}
