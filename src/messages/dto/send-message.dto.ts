import { IsArray, IsNumber, IsOptional, IsString } from 'class-validator';

export class SendTextDto {
  @IsOptional()
  @IsNumber()
  whatsappNumberId?: number;

  @IsString()
  to: string;

  @IsString()
  text: string;

  @IsOptional()
  @IsString()
  replyToMetaMessageId?: string;
}

export class SendTemplateDto {
  @IsOptional()
  @IsNumber()
  whatsappNumberId?: number;

  @IsString()
  to: string;

  @IsString()
  templateName: string;

  @IsOptional()
  @IsString()
  language?: string;

  @IsOptional()
  @IsArray()
  parameters?: string[];

  @IsOptional()
  @IsArray()
  components?: any[];
}

export class SendMediaDto {
  @IsOptional()
  @IsNumber()
  whatsappNumberId?: number;

  @IsString()
  to: string;

  @IsOptional()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  mediaUrl?: string;

  @IsOptional()
  @IsString()
  caption?: string;
}

export class RunBotReplyDto {
  @IsString()
  text: string;

  @IsOptional()
  @IsNumber()
  botId?: number;
}
