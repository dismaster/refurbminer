import { INestApplication, ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';

/**
 * Shared HTTP bootstrap configuration (C1/C2), used by main.ts and the e2e
 * tests so both run with identical security behaviour.
 *
 * CORS: same-origin dashboard usage is unaffected; cross-origin requests are
 * restricted to localhost + private LAN ranges by default and can be widened
 * via the CORS_ORIGINS env var (comma-separated origins).
 */
export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  // CSP stays off: the dashboard uses inline scripts and CDN assets.
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
    }),
  );

  const corsOrigins: Array<RegExp | string> = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim())
    : [
        /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
        /^http:\/\/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/,
      ];
  app.enableCors({ origin: corsOrigins });
}
