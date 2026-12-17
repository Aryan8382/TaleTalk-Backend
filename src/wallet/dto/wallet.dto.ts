import { IsNumber, IsOptional, IsString, Min } from 'class-validator';

export class RechargeDto {
  @IsNumber()
  @Min(1)
  amount: number;

  @IsOptional()
  @IsString()
  method?: string;

  @IsOptional()
  @IsNumber()
  organizationId?: number;
}

export class CreatePaymentOrderDto {
  @IsNumber()
  @Min(1)
  amount: number;
}

export class CreateQrCodeDto {
  @IsNumber()
  @Min(1)
  amount: number;
}

export class VerifyPaymentDto {
  @IsString()
  orderId: string;

  @IsString()
  paymentId: string;

  @IsString()
  signature: string;

  @IsNumber()
  @Min(1)
  amount: number;
}

export class SimulateQrPaymentDto {
  @IsString()
  qrId: string;

  @IsNumber()
  @Min(1)
  amount: number;
}
