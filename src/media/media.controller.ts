import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { diskStorage } from 'multer';
import { join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { MediaService } from './media.service';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { SubscriptionGuard } from '../billing/subscription.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { generateSafeFilename, secureFileFilter } from '../common/file-upload.util';

const uploadDir = process.env.VERCEL
  ? '/tmp/uploads/media'
  : join(process.cwd(), 'uploads', 'media');
if (!existsSync(uploadDir)) mkdirSync(uploadDir, { recursive: true });

@ApiTags('Media')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard, SubscriptionGuard)
@Controller('media')
export class MediaController {
  constructor(private media: MediaService) {}

  @Get()
  list(@CurrentUser() user: any, @Query('search') search?: string) {
    return this.media.list(user.organizationId, search);
  }

  @Post()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: uploadDir,
        filename: (_req, file, cb) => {
          cb(null, generateSafeFilename(file));
        },
      }),
      fileFilter: secureFileFilter,
      limits: { fileSize: 16 * 1024 * 1024 }, // 16 MB max
    }),
  )
  async upload(@CurrentUser() user: any, @UploadedFile() file: any) {
    if (!file) throw new BadRequestException('No file uploaded or file rejected by security filter');
    const backendUrl = process.env.BACKEND_URL || 'http://localhost:4000';
    return this.media.create(user.organizationId, user.sub, {
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size,
      url: `${backendUrl}/uploads/media/${file.filename}`,
    });
  }

  @Delete(':id')
  remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.media.remove(user.organizationId, +id);
  }
}
