import * as dotenv from 'dotenv';
import { existsSync } from 'fs';
dotenv.config();
if (process.env.ENV_FILE && existsSync(process.env.ENV_FILE)) {
  dotenv.config({ path: process.env.ENV_FILE, override: true });
}

import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { rawBody: true });

  // Enable trust proxy for secure reverse proxy IP handling
  (app.getHttpAdapter().getInstance() as any).set('trust proxy', 1);

  app.setGlobalPrefix('api/v1');
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      frameguard: { action: 'deny' },
      noSniff: true,
      hsts:
        process.env.NODE_ENV === 'production'
          ? { maxAge: 31536000, includeSubDomains: true }
          : false,
    }),
  );
  const rawFrontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
  const cleanFrontendUrl = rawFrontendUrl.trim().replace(/\/+$/, '');
  app.enableCors({
    origin: [
      cleanFrontendUrl,
      `${cleanFrontendUrl}/`,
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ],
    credentials: true,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalInterceptors(new TransformInterceptor());
  app.useGlobalFilters(new AllExceptionsFilter());

  const config = new DocumentBuilder()
    .setTitle('Whatsapp Wiz API')
    .setDescription('Multi-tenant WhatsApp Business API platform')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, document);

  const port = process.env.PORT || 4000;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`Whatsapp Wiz API running on http://localhost:${port}/api/v1`);
  console.log(`Swagger docs: http://localhost:${port}/api/docs`);
}
bootstrap();
