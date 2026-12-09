import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './app-config.js';
import { HttpExceptionFilter } from './utils/http-exception.filter.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalFilters(new HttpExceptionFilter());
  configureApp(app);
  await app.listen(process.env.PORT ?? 3000);
}
await bootstrap();
