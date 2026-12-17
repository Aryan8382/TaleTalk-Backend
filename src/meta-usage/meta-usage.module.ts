import { Global, Module } from '@nestjs/common';
import { MetaUsageService } from './meta-usage.service';
import { MetaUsageController } from './meta-usage.controller';
import { MessagesModule } from '../messages/messages.module';

@Global()
@Module({
  imports: [MessagesModule],
  controllers: [MetaUsageController],
  providers: [MetaUsageService],
  exports: [MetaUsageService],
})
export class MetaUsageModule {}
