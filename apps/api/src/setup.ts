import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { Logger } from 'nestjs-pino';
import { config } from './common/config';

// 16.6 Inyección NoSQL: los filtros con objetos del cliente se sanitizan y las consultas son estrictas.
mongoose.set('sanitizeFilter', true);
mongoose.set('strictQuery', true);

/** Configuración común de la app (la usan main.ts y los tests). */
export function setupApp(app: NestExpressApplication) {
  app.useLogger(app.get(Logger));
  app.setGlobalPrefix('api/v1');
  app.set('trust proxy', 1); // detrás de Caddy: IP real para el rate limiting (18.2)
  app.disable('x-powered-by');
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '1mb', extended: false });
  app.use(cookieParser());
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] },
      },
      strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );
  app.enableCors({ origin: config().APP_URL, credentials: true });
  app.enableShutdownHooks();
  return app;
}
