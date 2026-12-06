import 'reflect-metadata';
import {
  Catch,
  type ArgumentsHost,
  type ExceptionFilter,
  HttpException,
  Module,
} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import {DocumentBuilder, SwaggerModule} from '@nestjs/swagger';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import {ZodError} from 'zod';
import type {FastifyReply} from 'fastify';
import {AgentService} from './agent.js';
import {Auth} from './auth.js';
import {CacheService} from './cache.js';
import {Catalog} from './catalog.js';
import {config} from './config.js';
import {AdminController} from './controllers/admin.js';
import {AgentController} from './controllers/agent.js';
import {CatalogController} from './controllers/catalog.js';
import {PublicController} from './controllers/public.js';
import {Database} from './database.js';
import {IndexService} from './index-service.js';
import {Queue} from './queue.js';
import {SyncService} from './sync.js';
import {EmailService} from './email.js';
import {IdentityService} from './identity.js';
import {IdentityController} from './controllers/identity.js';
import {BehaviorCaptchaService} from './captcha.js';
import {AdminOverview} from './admin-overview.js';

@Catch()
class ErrorFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const status =
      error instanceof ZodError
        ? 400
        : error instanceof HttpException
          ? error.getStatus()
          : 500;
    const message =
      error instanceof ZodError
        ? `参数不合法：${error.issues.map(x => `${x.path.join('.') || 'body'} ${x.message}`).join('；')}`
        : error instanceof HttpException
          ? error.message
          : '服务暂时无法处理请求，请稍后重试。';
    if (status >= 500)
      console.error(
        'Request failed:',
        error instanceof Error ? error.name : 'UnknownError',
      );
    void reply
      .code(status)
      .send({statusCode: status, message, timestamp: new Date().toISOString()});
  }
}

@Module({
  controllers: [
    CatalogController,
    AdminController,
    AgentController,
    PublicController,
    IdentityController,
  ],
  providers: [
    AdminOverview,
    Database,
    Queue,
    Catalog,
    SyncService,
    CacheService,
    IndexService,
    Auth,
    AgentService,
    EmailService,
    IdentityService,
    BehaviorCaptchaService,
  ],
})
export class AppModule {}

export async function createApp(logging = true) {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      trustProxy: (_address, hop) => hop === 0,
      bodyLimit: 2 * 1024 * 1024,
      logger: false,
    }),
    {logger: logging ? ['log', 'warn', 'error'] : false},
  );
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', (request, reply, done) => {
    // Authentication, verification images and operational data are never cacheable.
    const path = request.url.split('?')[0] || '';
    if (/^\/api\/v1\/(admin|auth|identity|agent)(?:\/|$)/.test(path)) {
      reply.header('Cache-Control', 'private, no-store');
      reply.header('Pragma', 'no-cache');
    }
    // TLS early data can be replayed; clients retry writes after the handshake.
    if (
      request.headers['early-data'] === '1' &&
      !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    ) {
      void reply
        .code(425)
        .send({statusCode: 425, message: '请在安全连接建立后重试。'});
      return;
    }
    done();
  });
  fastify.addHook('preSerialization', (_request, _reply, payload, done) => {
    if (payload && typeof payload === 'object')
      done(
        null,
        JSON.parse(
          JSON.stringify(payload, (_key, value) =>
            typeof value === 'bigint' ? value.toString() : value,
          ),
        ),
      );
    else done(null, payload);
  });
  await app.register(cookie);
  await app.register(cors, {
    origin: new URL(config.PUBLIC_URL).origin,
    credentials: true,
  });
  await app.register(helmet, {contentSecurityPolicy: false});
  await app.register(rateLimit, {
    max: 150,
    timeWindow: '1 minute',
    keyGenerator: request => request.ip,
    errorResponseBuilder: () =>
      new HttpException('请求过于频繁，请稍后重试。', 429),
    allowList: request =>
      request.method === 'GET' ||
      request.routeOptions.url === '/api/v1/agent/runs',
  });
  app.useGlobalFilters(new ErrorFilter());
  app.enableShutdownHooks();
  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('DSH Market API')
      .setDescription(
        'Persistent local plugin catalog, recoverable synchronization, verified artifact cache and read-only Agent tools. Public catalog queries need no login; Agent use requires a verified user session. All management reads and writes require a permission-bound administrator session.',
      )
      .setVersion('1.0.0')
      .addCookieAuth('dsh_admin')
      .addCookieAuth(
        'dsh_user',
        {type: 'apiKey', in: 'cookie', name: 'dsh_user'},
        'dsh_user',
      )
      .build(),
  );
  SwaggerModule.setup('api/docs', app, doc, {
    jsonDocumentUrl: 'api/openapi.json',
  });
  return {app, doc};
}
