import * as dotenv from 'dotenv';
// Load environment variables with override enabled
dotenv.config({ override: true });

import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { GlobalHttpExceptionFilter } from './common/filters/http-exception.filter';
import helmet from 'helmet';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { ExpressAdapter } from '@nestjs/platform-express';

async function bootstrap() {
  const app = await NestFactory.create(
    AppModule,
    new ExpressAdapter(),
    {
      // If running behind Cloudflare or Vercel proxy, trust proxy to get raw client IP
      rawBody: true, // Vital for Stripe Webhook signature verification
    },
  );


  // Hosting platforms (Render, Railway, Fly.io) send HEAD / or GET / as uptime checks.
  // Our global prefix is /api/v1, so / returns 404 by default. This raw Express
  // middleware intercepts before NestJS routing to keep logs clean.
  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.use('/', (req: { method: string; path: string }, res: { status: (code: number) => { json: (body: object) => void }; sendStatus: (code: number) => void }, next: () => void) => {
    if (req.path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      return res.status(200).json({ status: 'ok' });
    }
    return next();
  });

  // --- SECURITY: HELMET ---
  // Sets strong HTTP headers to mitigate classic web vulnerabilities (XSS, Clickjacking, MIME snapping)
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
       contentSecurityPolicy: false, 
    }),
  );

  const rawOrigins = [
    process.env.FRONTEND_URL,
    process.env.CORS_ORIGIN,
    process.env.CORS_ALLOWED_ORIGINS,
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
    'http://127.0.0.1:3002',
  
    'https://liquidationport-web-66dj-amber.vercel.app',
  ];

  
  const configuredOrigins = rawOrigins
    .filter(Boolean)
    .flatMap((entry) => (entry as string).split(','))
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => s.length > 0);

  app.enableCors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, curl, server-to-server health checks)
      if (!origin) return callback(null, true);

      const normalizedOrigin = origin.trim().replace(/\/+$/, '');

      const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalizedOrigin);
      const isAllowed = configuredOrigins.includes(normalizedOrigin);

      if (isLocalhost || isAllowed) {
        return callback(null, true);
      }

      // Block and log the rejected origin — do not reveal info to caller
      console.warn(`[CORS Blocked] Origin not in allowlist: ${origin}`);
      return callback(null, false);
    },
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'Accept',
      'X-Request-ID',
      'X-Idempotency-Key',
      'Idempotency-Key',
      'x-idempotency-key',
      'idempotency-key',
      'X-Chat-Session-Id',
      'x-chat-session-id',
      'Prefer',
      'Range',
      'Origin',
    ],
  });
  // --- SECURITY: GLOBAL VALIDATION PIPE ---
  // Any DTO body validation occurs globally here based on class-validator decorators.
  // We explicitly strip malicious non-whitelisted params using forbidNonWhitelisted.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // Strip any props not explicitly mentioned in the DTO
      forbidNonWhitelisted: true, // Throw an error if extraneous props are found
      transform: true, // Automatically map plain payloads to DTO instances
    }),
  );

  // --- SECURITY: GLOBAL EXCEPTION MASKING ---
  app.useGlobalFilters(new GlobalHttpExceptionFilter());

  // --- INTERCEPTORS ---
  // Note: LoggingInterceptor is already registered as APP_INTERCEPTOR in AppModule
  app.useGlobalInterceptors(new TransformInterceptor());

  // Prefix endpoints for REST standards
  app.setGlobalPrefix('api/v1');

  const port = process.env.PORT || 4000;
  await app.listen(port);
  console.log(`🚀 API Server listening on http://localhost:${port}/api/v1`);
}

bootstrap();
