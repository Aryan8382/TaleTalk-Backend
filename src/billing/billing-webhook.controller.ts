import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Post,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator';
import { BillingService } from './billing.service';

@ApiTags('SaaS Billing Webhooks')
@Controller('billing')
export class BillingWebhookController {
  constructor(private billing: BillingService) {}

  private extractRawBody(req: any): Buffer {
    const rawBody = Buffer.isBuffer(req?.rawBody)
      ? req.rawBody
      : typeof req?.rawBody === 'string'
        ? Buffer.from(req.rawBody, 'utf8')
        : null;
    if (!rawBody) {
      throw new BadRequestException(
        'Raw request body unavailable for webhook verification',
      );
    }
    return rawBody;
  }

  @Public()
  @Post('razorpay/webhook')
  handleWebhook(
    @Body() body: any,
    @Headers('x-razorpay-signature') signature: string,
    @Headers('x-razorpay-event-id') eventId: string,
    @Req() req: any,
  ) {
    const rawBody = this.extractRawBody(req);
    return this.billing.handleRazorpayWebhook(
      body,
      rawBody,
      signature || '',
      eventId || '',
    );
  }

  @Public()
  @Post('onetime/webhook')
  handleOneTimeWebhook(
    @Body() body: any,
    @Headers('x-razorpay-signature') signature: string,
    @Headers('x-razorpay-event-id') eventId: string,
    @Req() req: any,
  ) {
    const rawBody = this.extractRawBody(req);
    return this.billing.handleOneTimeWebhook(
      body,
      rawBody,
      signature || '',
      eventId || '',
    );
  }
}
