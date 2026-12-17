import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { MessengerService } from './messenger.service';
import { WabaService } from '../waba/waba.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { ROLES } from '../common/types';
import { SubscriptionGuard } from '../billing/subscription.guard';

@ApiTags('Messenger API (Tenant Scoped)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
@Roles(ROLES.ORG_ADMIN, ROLES.SUPER_ADMIN)
@Controller('messenger')
export class MessengerController {
  constructor(
    private readonly messenger: MessengerService,
    private readonly waba: WabaService,
  ) {}

  @Get('status')
  async getStatus(@CurrentUser() user: any) {
    try {
      const creds = await this.waba.getDecryptedCredentials(user.organizationId);
      return this.messenger.getStatus(creds);
    } catch (err: any) {
      return { tokenValid: false, error: err?.message || 'WABA not connected' };
    }
  }

  @Get('templates')
  async getTemplates(@CurrentUser() user: any, @Query('limit') limit?: string) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId);
    return this.messenger.getTemplates(limit ? parseInt(limit, 10) : 1000, creds);
  }

  @Post('send/text')
  async sendText(@CurrentUser() user: any, @Body() body: { to: string; text: string; whatsappNumberId?: number }) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendText(body.to, body.text, creds);
  }

  @Post('send/image')
  async sendImage(
    @CurrentUser() user: any,
    @Body() body: { to: string; imageUrl: string; caption?: string; whatsappNumberId?: number },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendImage(body.to, body.imageUrl, body.caption, creds);
  }

  @Post('send/video')
  async sendVideo(
    @CurrentUser() user: any,
    @Body() body: { to: string; videoUrl: string; caption?: string; whatsappNumberId?: number },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendVideo(body.to, body.videoUrl, body.caption, creds);
  }

  @Post('send/document')
  async sendDocument(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      documentUrl: string;
      filename?: string;
      caption?: string;
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendDocument(
      body.to,
      body.documentUrl,
      body.filename,
      body.caption,
      creds,
    );
  }

  @Post('send/audio')
  async sendAudio(
    @CurrentUser() user: any,
    @Body() body: { to: string; audioUrl: string; whatsappNumberId?: number },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendAudio(body.to, body.audioUrl, creds);
  }

  @Post('send/location')
  async sendLocation(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      location: { longitude: number; latitude: number; name?: string; address?: string };
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendLocation(body.to, body.location, creds);
  }

  @Post('send/template')
  async sendTemplate(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      templateName: string;
      languageCode?: string;
      components?: any[];
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendTemplate(
      body.to,
      body.templateName,
      body.languageCode || 'en',
      body.components || [],
      creds,
    );
  }

  @Post('send/otp-template')
  async sendOtpTemplate(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      otp: string;
      templateName?: string;
      languageCode?: string;
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendAuthOtpTemplate(
      body.to,
      body.otp,
      body.templateName || 'nextdeal_auth_code',
      body.languageCode || 'en_US',
      creds,
    );
  }

  @Post('send/interactive-buttons')
  async sendInteractiveButtons(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      text: string;
      buttons: Array<{ id: string; title: string }>;
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendInteractiveButtons(body.to, body.text, body.buttons, undefined, creds);
  }

  @Post('send/interactive-cta')
  async sendInteractiveCta(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      bodyText: string;
      displayText: string;
      url: string;
      headerText?: string;
      footerText?: string;
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendInteractiveCtaUrl(
      body.to,
      body.bodyText,
      body.displayText,
      body.url,
      body.headerText,
      body.footerText,
      undefined,
      creds,
    );
  }

  @Post('send/interactive-list')
  async sendInteractiveList(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      bodyText: string;
      buttonText: string;
      sections: Array<{
        title: string;
        rows: Array<{ id: string; title: string; description?: string }>;
      }>;
      headerText?: string;
      footerText?: string;
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendInteractiveList(
      body.to,
      body.bodyText,
      body.buttonText,
      body.sections,
      body.headerText,
      body.footerText,
      creds,
    );
  }

  @Post('send/interactive-address')
  async sendInteractiveAddress(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      bodyText: string;
      country: 'IN' | 'SG';
      customerName: string;
      phoneNumber: string;
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendInteractiveAddress(
      body.to,
      body.bodyText,
      body.country,
      body.customerName,
      body.phoneNumber,
      creds,
    );
  }

  @Post('send/interactive-flow')
  async sendInteractiveFlow(
    @CurrentUser() user: any,
    @Body()
    body: {
      to: string;
      flowId: string;
      flowCta: string;
      flowToken?: string;
      flowAction?: string;
      screen?: string;
      header?: string;
      body: string;
      footer?: string;
      whatsappNumberId?: number;
    },
  ) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId, body.whatsappNumberId);
    return this.messenger.sendInteractiveFlow(body.to, body, creds);
  }

  @Get('media/:mediaId')
  async getMedia(@CurrentUser() user: any, @Param('mediaId') mediaId: string) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId);
    return this.messenger.getMedia(mediaId, creds);
  }

  @Get('webhook')
  async getWebhookInfo(@CurrentUser() user: any) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId);
    return this.messenger.getWebhookInfo(creds);
  }

  @Post('webhook')
  async registerWebhook(@CurrentUser() user: any, @Body('url') url: string) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId);
    return this.messenger.registerWebhook(creds, url);
  }

  @Delete('webhook')
  async deleteWebhook(@CurrentUser() user: any) {
    const creds = await this.waba.getDecryptedCredentials(user.organizationId);
    return this.messenger.deleteWebhook(creds);
  }
}
