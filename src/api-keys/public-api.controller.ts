import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ApiKeyGuard } from './api-key.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { MessagesService } from '../messages/messages.service';
import { MessengerService } from '../messages/messenger.service';
import { NextDealBridgeService } from '../messages/nextdeal-bridge.service';
import { WabaService } from '../waba/waba.service';
import { PrismaService } from '../common/prisma.service';
import { ContactsService } from '../contacts/contacts.service';
import { SendMediaDto, SendTemplateDto, SendTextDto } from '../messages/dto/send-message.dto';
import { CreateContactDto } from '../contacts/dto/contact.dto';
import { SubscriptionGuard } from '../billing/subscription.guard';

/**
 * Developer-facing REST API authenticated with X-Api-Key header.
 */
@ApiTags('Public API (API Key)')
@UseGuards(ApiKeyGuard, SubscriptionGuard)
@Controller('api')
export class PublicApiController {
  constructor(
    private messages: MessagesService,
    private messenger: MessengerService,
    private waba: WabaService,
    private prisma: PrismaService,
    private contactsService: ContactsService,
    private nextDealBridge: NextDealBridgeService,
  ) {}

  @Post('messages/send')
  async sendMessage(@CurrentUser() user: any, @Body() dto: SendTextDto) {
    const sent = await this.messages.sendText(user.organizationId, user.sub, dto);
    if (dto.replyToMetaMessageId && (sent as any)?.metaMessageId) {
      await this.nextDealBridge.linkOutboundAudit({
        organizationId: user.organizationId,
        replyToMetaMessageId: dto.replyToMetaMessageId,
        outboundMetaMessageId: (sent as any).metaMessageId,
      });
    }
    return sent;
  }

  @Post('messages/template')
  sendTemplate(@CurrentUser() user: any, @Body() dto: SendTemplateDto) {
    return this.messages.sendTemplate(user.organizationId, user.sub, dto);
  }

  @Post('messages/otp')
  sendOtp(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      otp: string;
      templateName?: string;
      language?: string;
      whatsappNumberId?: number;
    },
  ) {
    return this.messages.sendTemplate(user.organizationId, user.sub, {
      whatsappNumberId: body.whatsappNumberId,
      to: body.to,
      templateName: body.templateName || 'nextdeal_auth_code',
      language: body.language || 'en_US',
      parameters: [body.otp],
    });
  }

  @Post('messages/media')
  sendMedia(@CurrentUser() user: any, @Body() dto: SendMediaDto) {
    return this.messages.sendMedia(user.organizationId, user.sub, dto);
  }

  @Post('messages/interactive')
  async sendInteractive(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      bodyText: string;
      buttons: Array<{ id: string; title: string }>;
      headerText?: string;
      footerText?: string;
      whatsappNumberId?: number;
      replyToMetaMessageId?: string;
    },
  ) {
    const sent = await this.messages.sendInteractiveButtons(
      user.organizationId,
      user.sub,
      body,
    );
    if (body.replyToMetaMessageId && (sent as any)?.metaMessageId) {
      await this.nextDealBridge.linkOutboundAudit({
        organizationId: user.organizationId,
        replyToMetaMessageId: body.replyToMetaMessageId,
        outboundMetaMessageId: (sent as any).metaMessageId,
      });
    }
    return sent;
  }

  @Get('waba/asset')
  async getWabaAsset(
    @CurrentUser() user: any,
    @Query('phoneNumberId') phoneNumberId?: string,
  ) {
    const number = await this.prisma.whatsappNumber.findFirst({
      where: {
        organizationId: BigInt(user.organizationId),
        ...(phoneNumberId ? { phoneNumberId: String(phoneNumberId).trim() } : {}),
      },
      include: { wabaAccount: true },
      orderBy: { id: 'asc' },
    });
    if (!number) {
      return { configured: false };
    }
    return {
      configured: true,
      phoneNumber: number.phoneNumber,
      phoneNumberId: number.phoneNumberId,
      displayName: number.displayName,
      wabaId: number.wabaAccount?.wabaId || null,
      businessName: number.wabaAccount?.businessName || null,
    };
  }

  @Get('media/:mediaId')
  async downloadMedia(
    @CurrentUser() user: any,
    @Param('mediaId') mediaId: string,
    @Query('whatsappNumberId') whatsappNumberId?: string,
    @Res() res?: any,
  ) {
    const creds = await this.waba.getDecryptedCredentials(
      user.organizationId,
      whatsappNumberId ? Number(whatsappNumberId) : undefined,
    );
    const { buffer, mimeType } = await this.messenger.downloadMedia(mediaId, creds);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, max-age=300');
    return res.send(buffer);
  }

  @Get('messages/:id')
  messageStatus(@CurrentUser() user: any, @Param('id') id: string) {
    return this.messages.getStatus(+id, user.organizationId);
  }

  @Get('contacts')
  contacts(
    @CurrentUser() user: any,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('search') search?: string,
  ) {
    return this.contactsService.list(user.organizationId, +page, +limit, search);
  }

  @Post('contacts')
  createContact(@CurrentUser() user: any, @Body() dto: CreateContactDto) {
    return this.contactsService.create(user.organizationId, dto);
  }

  @Get('contacts/export')
  @Header('Content-Type', 'text/csv')
  @Header('Content-Disposition', 'attachment; filename=contacts.csv')
  exportContacts(@CurrentUser() user: any) {
    return this.contactsService.export(user.organizationId);
  }
}
