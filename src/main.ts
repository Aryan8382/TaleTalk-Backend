import * as dotenv from 'dotenv';
import { existsSync } from 'fs';
dotenv.config();
if (process.env.ENV_FILE && existsSync(process.env.ENV_FILE)) {
  dotenv.config({ path: process.env.ENV_FILE, override: true });
}

import { Logger } from '@nestjs/common';
import { createConfiguredApp } from './bootstrap';

Logger.overrideLogger(['error', 'warn']);

async function bootstrap() {
  const app = await createConfiguredApp();
  const port = process.env.PORT || 4000;
  await app.listen(port);
  // eslint-disable-next-line no-console
  console.log(`Tale Talk API running on http://localhost:${port}/api/v1`);
  console.log(`Swagger docs: http://localhost:${port}/api/docs`);
}

bootstrap().catch((err) => {
  console.error('BOOTSTRAP FAILED:', err);
  setTimeout(() => process.exit(1), 500);
});
