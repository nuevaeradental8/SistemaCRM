import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { config } from './common/config';
import { setupApp } from './setup';

async function main() {
  config(); // falla rápido si falta alguna variable
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true, rawBody: true });
  setupApp(app);
  await app.listen(config().PORT);
}

void main();
