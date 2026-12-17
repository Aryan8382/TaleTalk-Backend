import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { WebhookDispatchService } from '../webhooks/webhook-dispatch.service';
import { WabaService } from '../waba/waba.service';
import { MessengerService } from './messenger.service';
import { WebhookReceiverService, getPhoneVariants } from './webhook-receiver.service';
import { SendMediaDto, SendTemplateDto, SendTextDto } from './dto/send-message.dto';
import { BotEngineService } from './bot-engine.service';

@Injectable()
export class MessagesService {
  private readonly logger = new Logger(MessagesService.name);

  constructor(
    private prisma: PrismaService,
    private realtime: RealtimeGateway,
    private webhooks: WebhookDispatchService,
    private waba: WabaService,
    private messenger: MessengerService,
    private webhookReceiver: WebhookReceiverService,
    private botEngine: BotEngineService,
  ) {}

  async sendText(organizationId: number, userId: number, dto: SendTextDto) {
    const number = await this.getOwnedNumber(organizationId, dto.whatsappNumberId);
    const contact = await this.getOrCreateContact(organizationId, dto.to);
    const conversation = await this.getOrCreateConversation(
      organizationId,
      contact.id,
      number.id,
    );
    return this.dispatchMessage({
      organizationId,
      userId,
      conversation,
      number,
      senderType: 'agent',
      messageType: 'text',
      text: dto.text,
    });
  }

  async sendTemplate(organizationId: number, userId: number, dto: SendTemplateDto) {
    const number = await this.getOwnedNumber(organizationId, dto.whatsappNumberId);
    let template = await this.prisma.template.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        name: dto.templateName,
      },
    });
    if (!template) {
      template = await this.prisma.template.create({
        data: {
          organizationId: BigInt(organizationId),
          name: dto.templateName,
          category: 'UTILITY',
          language: dto.language || 'en',
          body: `Template ${dto.templateName}`,
          status: 'approved',
        },
      });
    }
    const contact = await this.getOrCreateContact(organizationId, dto.to);
    const conversation = await this.getOrCreateConversation(
      organizationId,
      contact.id,
      number.id,
    );
    const params = dto.parameters || [];
    let body = template.body || '';
    for (let i = 0; i < params.length; i++) {
      body = body.split(`{{${i + 1}}}`).join(params[i]);
    }
    const templateComponents: any[] = [];
    if (dto.components && dto.components.length > 0) {
      templateComponents.push(...dto.components);
    } else if (
      template.category === 'AUTHENTICATION' ||
      template.name === 'nextdeal_auth_code'
    ) {
      const otpCode = String(params[0] || '').trim();
      templateComponents.push(
        {
          type: 'body',
          parameters: [{ type: 'text', text: otpCode }],
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: otpCode }],
        },
      );
    } else if (params.length > 0) {
      templateComponents.push({
        type: 'body',
        parameters: params.map((p: string) => ({ type: 'text', text: p })),
      });
    }
    return this.dispatchMessage({
      organizationId,
      userId,
      conversation,
      number,
      senderType: 'agent',
      messageType: 'template',
      text: body,
      templateName: template.name,
      templateLanguage: template.language || dto.language || 'en',
      templateComponents,
    });
  }

  async sendMedia(organizationId: number, userId: number, dto: SendMediaDto) {
    if (!dto.mediaUrl) {
      throw new BadRequestException('mediaUrl is required to send media messages');
    }
    const number = await this.getOwnedNumber(organizationId, dto.whatsappNumberId);
    const contact = await this.getOrCreateContact(organizationId, dto.to);
    const conversation = await this.getOrCreateConversation(
      organizationId,
      contact.id,
      number.id,
    );
    return this.dispatchMessage({
      organizationId,
      userId,
      conversation,
      number,
      senderType: 'agent',
      messageType: dto.type || 'image',
      text: dto.caption || null,
      mediaUrl: dto.mediaUrl,
    });
  }

  async sendInteractiveButtons(
    organizationId: number,
    userId: number,
    dto: {
      to: string;
      bodyText: string;
      buttons: Array<{ id: string; title: string }>;
      headerText?: string;
      footerText?: string;
      whatsappNumberId?: number;
    },
  ) {
    if (!dto.bodyText || !Array.isArray(dto.buttons) || dto.buttons.length === 0) {
      throw new BadRequestException('bodyText and at least one button are required');
    }
    const number = await this.getOwnedNumber(organizationId, dto.whatsappNumberId);
    const contact = await this.getOrCreateContact(organizationId, dto.to);
    const conversation = await this.getOrCreateConversation(
      organizationId,
      contact.id,
      number.id,
    );
    const creds = await this.waba.getDecryptedCredentials(
      organizationId,
      Number(number.id),
    );
    const recipientPhone = conversation.contact.mobile;
    const result = await this.messenger.sendInteractiveButtons(
      recipientPhone,
      dto.bodyText,
      dto.buttons.slice(0, 3),
      { headerText: dto.headerText, footerText: dto.footerText },
      creds,
    );
    if (result.reauthorizationRequired) {
      await this.waba.markTokenReauthorizationRequired(
        organizationId,
        creds.wabaAccountDbId,
        result.error,
      );
    }

    const message = await this.prisma.message.create({
      data: {
        organizationId: BigInt(organizationId),
        conversationId: conversation.id,
        whatsappNumberId: number.id,
        senderType: 'agent',
        senderId: BigInt(userId),
        senderOrigin: 'api',
        messageType: 'interactive',
        messageText: dto.bodyText,
        metaMessageId: result.metaMessageId,
        status: result.status === 'failed' ? 'failed' : 'sent',
        sentAt: new Date(),
      },
      include: { conversation: { include: { contact: true } } },
    });
    await this.prisma.conversation
      .update({ where: { id: conversation.id }, data: { updatedAt: new Date() } })
      .catch(() => {});

    this.realtime.emitToOrg(organizationId, 'message:new', message);
    this.webhooks.dispatch(organizationId, 'message.sent', message);

    if (result.status === 'failed') {
      this.webhooks.dispatch(organizationId, 'message.failed', message);
      throw new BadRequestException(
        result.error
          ? `Messenger API Error: ${result.error}`
          : 'Failed to send interactive message via Meta Cloud API',
      );
    }

    return message;
  }

  async sendBotMessage(
    organizationId: number,
    conversationId: number,
    text: string,
    senderType: 'bot',
  ) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: BigInt(conversationId), organizationId: BigInt(organizationId) },
      include: { contact: true },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');
    const number = conversation.whatsappNumberId
      ? await this.prisma.whatsappNumber.findUnique({
          where: { id: conversation.whatsappNumberId },
        })
      : null;

    const creds = await this.waba.getDecryptedCredentials(
      organizationId,
      number ? Number(number.id) : undefined,
    );
    const recipientPhone = conversation.contact.mobile;
    const result = await this.messenger.sendText(recipientPhone, text, creds);
    if (result.reauthorizationRequired) {
      await this.waba.markTokenReauthorizationRequired(
        organizationId,
        creds.wabaAccountDbId,
        result.error,
      );
    }

    const message = await this.prisma.message.create({
      data: {
        organizationId: BigInt(organizationId),
        conversationId: conversation.id,
        whatsappNumberId: BigInt(creds.whatsappNumberDbId),
        senderType,
        senderOrigin: 'api',
        messageType: 'text',
        messageText: text,
        metaMessageId: result.metaMessageId,
        status: result.status === 'failed' ? 'failed' : 'sent',
        sentAt: new Date(),
      },
    });
    await this.prisma.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() } }).catch(() => {});
    this.realtime.emitToOrg(organizationId, 'message:new', message);
    if (result.status === 'failed') {
      this.realtime.emitToOrg(organizationId, 'message:status', {
        conversationId,
        messageId: Number(message.id),
        status: 'failed',
      });
      return message;
    }
    return message;
  }

  private async dispatchMessage(params: {
    organizationId: number;
    userId: number;
    conversation: any;
    number: any;
    senderType: string;
    messageType: string;
    text?: string | null;
    mediaUrl?: string;
    templateName?: string;
    templateLanguage?: string;
    templateComponents?: any[];
  }) {
    const creds = await this.waba.getDecryptedCredentials(
      params.organizationId,
      Number(params.number.id),
    );
    const recipientPhone = params.conversation.contact.mobile;
    let result: { metaMessageId: string; status: string; reauthorizationRequired?: boolean };

    if (params.messageType === 'template') {
      const components: any[] = params.templateComponents || [];
      result = await this.messenger.sendTemplate(
        recipientPhone,
        params.templateName || '',
        params.templateLanguage || 'en',
        components,
        creds,
      );
    } else if (['image', 'video', 'document'].includes(params.messageType) && params.mediaUrl) {
      if (params.messageType === 'image') {
        result = await this.messenger.sendImage(recipientPhone, params.mediaUrl, params.text || undefined, creds);
      } else if (params.messageType === 'video') {
        result = await this.messenger.sendVideo(recipientPhone, params.mediaUrl, params.text || undefined, creds);
      } else {
        result = await this.messenger.sendDocument(recipientPhone, params.mediaUrl, undefined, params.text || undefined, creds);
      }
    } else {
      result = await this.messenger.sendText(recipientPhone, params.text || '', creds);
    }
    if (result.reauthorizationRequired) {
      await this.waba.markTokenReauthorizationRequired(
        params.organizationId,
        creds.wabaAccountDbId,
        (result as any).error,
      );
    }

    const message = await this.prisma.message.create({
      data: {
        organizationId: BigInt(params.organizationId),
        conversationId: params.conversation.id,
        whatsappNumberId: params.number.id,
        senderType: params.senderType,
        senderId: BigInt(params.userId),
        senderOrigin: 'api',
        messageType: params.messageType,
        messageText: params.text || null,
        mediaUrl: params.mediaUrl || null,
        metaMessageId: result.metaMessageId,
        status: result.status === 'failed' ? 'failed' : 'sent',
        sentAt: new Date(),
      },
      include: { conversation: { include: { contact: true } } },
    });
    await this.prisma.conversation.update({ where: { id: params.conversation.id }, data: { updatedAt: new Date() } }).catch(() => {});

    this.realtime.emitToOrg(params.organizationId, 'message:new', message);
    this.webhooks.dispatch(params.organizationId, 'message.sent', message);

    if (result.status === 'failed') {
      this.realtime.emitToOrg(params.organizationId, 'message:status', {
        conversationId: Number(params.conversation.id),
        messageId: Number(message.id),
        status: 'failed',
      });
      this.webhooks.dispatch(params.organizationId, 'message.failed', message);
      throw new BadRequestException(
        (result as any).error
          ? `Messenger API Error: ${(result as any).error}`
          : 'Failed to send message via Meta Cloud API',
      );
    }

    return message;
  }

  async conversationMessages(conversationId: number, organizationId: number) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: BigInt(conversationId), organizationId: BigInt(organizationId) },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

    // Mark unread customer messages as read when viewed by agent
    await this.prisma.message
      .updateMany({
        where: {
          conversationId: conversation.id,
          senderType: 'customer',
          readAt: null,
        },
        data: {
          readAt: new Date(),
          status: 'read',
        },
      })
      .catch(() => {});

    return this.prisma.message.findMany({
      where: { conversationId: conversation.id },
      orderBy: [{ sentAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  async runBotReply(
    organizationId: number,
    conversationId: number,
    text: string,
    botId?: number,
  ) {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: BigInt(conversationId), organizationId: BigInt(organizationId) },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

    const messages = await this.botEngine.handleIncoming(
      organizationId,
      conversationId,
      text,
      botId,
    );
    return { items: Array.isArray(messages) ? messages : [] };
  }

  async getStatus(messageId: number, organizationId: number) {
    const message = await this.prisma.message.findFirst({
      where: { id: BigInt(messageId), organizationId: BigInt(organizationId) },
    });
    if (!message) throw new NotFoundException('Message not found');
    return message;
  }

  async getMessengerStatus(organizationId: number) {
    try {
      const creds = await this.waba.getDecryptedCredentials(organizationId);
      return this.messenger.getStatus(creds);
    } catch (err: any) {
      return { tokenValid: false, error: err?.message || 'WABA not connected' };
    }
  }

  async retry(messageId: number, organizationId: number, userId: number) {
    const message = await this.prisma.message.findFirst({
      where: { id: BigInt(messageId), organizationId: BigInt(organizationId) },
      include: { conversation: { include: { contact: true } } },
    });
    if (!message) throw new NotFoundException('Message not found');
    if (message.status !== 'failed') {
      throw new BadRequestException('Only failed messages can be retried');
    }
    const number = message.whatsappNumberId
      ? await this.prisma.whatsappNumber.findFirst({
          where: { id: message.whatsappNumberId, organizationId: BigInt(organizationId) },
        })
      : await this.getOwnedNumber(organizationId);
    if (!number) throw new NotFoundException('WhatsApp number not found');
    await this.dispatchMessage({
      organizationId,
      userId,
      conversation: message.conversation,
      number,
      senderType: 'agent',
      messageType: message.messageType,
      text: message.messageText,
      mediaUrl: message.mediaUrl || undefined,
    });
    return { success: true };
  }

  private async getOwnedNumber(organizationId: number, whatsappNumberId?: number | null) {
    if (whatsappNumberId) {
      const number = await this.prisma.whatsappNumber.findFirst({
        where: {
          id: BigInt(whatsappNumberId),
          organizationId: BigInt(organizationId),
        },
      });
      if (!number) {
        throw new NotFoundException('WhatsApp number not found for this organization');
      }
      return number;
    }

    // Fallback to the organization's primary active WhatsApp number
    const defaultNumber = await this.prisma.whatsappNumber.findFirst({
      where: { organizationId: BigInt(organizationId) },
      orderBy: { id: 'asc' },
    });
    if (!defaultNumber) {
      throw new NotFoundException('WhatsApp number not found for this organization');
    }
    return defaultNumber;
  }

  private async getOrCreateContact(organizationId: number, mobile: string) {
    const variants = getPhoneVariants(mobile);
    let contact = await this.prisma.contact.findFirst({
      where: { organizationId: BigInt(organizationId), mobile: { in: variants } },
    });
    if (!contact) {
      contact = await this.prisma.contact.create({
        data: {
          organizationId: BigInt(organizationId),
          firstName: mobile,
          mobile,
          source: 'manual-send',
        },
      });
    }
    return contact;
  }

  private async getOrCreateConversation(
    organizationId: number,
    contactId: bigint,
    whatsappNumberId: bigint,
  ) {
    let conversation = await this.prisma.conversation.findFirst({
      where: {
        organizationId: BigInt(organizationId),
        contactId,
        status: { in: ['open', 'pending'] },
      },
      orderBy: { updatedAt: 'desc' },
      include: { contact: true },
    });
    if (!conversation) {
      conversation = await this.prisma.conversation.create({
        data: {
          organizationId: BigInt(organizationId),
          contactId,
          whatsappNumberId,
          status: 'open',
          channel: 'whatsapp',
        },
        include: { contact: true },
      });
    }
    return conversation;
  }
}
