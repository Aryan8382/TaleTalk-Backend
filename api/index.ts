import * as dotenv from 'dotenv';
dotenv.config();

import { createConfiguredApp } from '../src/bootstrap';

let cachedServer: any = null;

async function getServer() {
  if (cachedServer) return cachedServer;
  const app = await createConfiguredApp();
  await app.init();
  cachedServer = app.getHttpAdapter().getInstance();
  return cachedServer;
}

export default async function handler(req: any, res: any) {
  const server = await getServer();
  return server(req, res);
}
