import { Module } from '@nestjs/common';
import { MessagesService } from './messages.service';
import { MessagesController } from './messages.controller';
import { MessengerController } from './messenger.controller';
import { WebhookReceiverController } from './webhook-receiver.controller';
import { WebhookReceiverService } from './webhook-receiver.service';
import { MessengerService } from './messenger.service';
import { BotEngineService } from './bot-engine.service';
import { NextDealBridgeService } from './nextdeal-bridge.service';
import { NextDealAdminController, NextDealAdminGuard } from './nextdeal-admin.controller';
import { RealtimeModule } from '../realtime/realtime.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [RealtimeModule, WebhooksModule, AuditModule],
  controllers: [
    MessagesController,
    MessengerController,
    WebhookReceiverController,
    NextDealAdminController,
  ],
  providers: [
    MessagesService,
    WebhookReceiverService,
    MessengerService,
    BotEngineService,
    NextDealBridgeService,
    NextDealAdminGuard,
  ],
  exports: [MessagesService, MessengerService, WebhookReceiverService, NextDealBridgeService],
})
export class MessagesModule {}

