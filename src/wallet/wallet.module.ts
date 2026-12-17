import { Module } from '@nestjs/common';
import { WalletService } from './wallet.service';
import { WalletController } from './wallet.controller';
import { RazorpayService } from './razorpay.service';
import { RealtimeModule } from '../realtime/realtime.module';

@Module({
  imports: [RealtimeModule],
  controllers: [WalletController],
  providers: [WalletService, RazorpayService],
  exports: [WalletService, RazorpayService],
})
export class WalletModule { }
