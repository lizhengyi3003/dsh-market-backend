import {createReadStream} from 'node:fs';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCookieAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AgentService} from './agent.js';
import {agentOptionsSchema} from './agent-options.js';
import {Auth} from './auth.js';
import {CacheService} from './cache.js';
import {Catalog} from './catalog.js';
import {Database} from './database.js';
import {IndexService} from './index-service.js';
import {SyncService} from './sync.js';
import {config} from './config.js';
import {validateUpstream} from './http.js';
import {IdentityService} from './identity.js';
import {AdminOverview} from './admin-overview.js';
import {codeInput} from './identity-controller.js';

@ApiTags('Catalog')
@Controller('api/v1')
export class CatalogController {
  constructor(
    @Inject(Catalog) private readonly catalog: Catalog,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get('plugins')
  @ApiOperation({summary: 'Query the persistent local catalog'})
  @ApiQuery({name: 'keyword', required: false})
  @ApiQuery({name: 'tag', required: false})
  @ApiQuery({name: 'source_id', required: false})
  @ApiQuery({name: 'page', required: false, type: Number})
  @ApiQuery({name: 'page_size', required: false, type: Number})
  @ApiQuery({
    name: 'sort',
    required: false,
    enum: ['name', 'synced', 'relevance'],
  })
  list(@Query() query: unknown) {
    return this.catalog.list(query);
  }

  @Get('plugins/:id')
  @ApiParam({name: 'id', format: 'uuid'})
  detail(@Param('id') id: string) {
    return this.catalog.detail(id);
  }

  @Get('plugins/:id/versions')
  async versions(@Param('id') id: string) {
    return {items: (await this.catalog.detail(id)).versions};
  }

  @Get('tags')
  tags() {
    return this.catalog.tags();
  }

  @Get('sources')
  sources() {
    return this.catalog.sources();
  }

  @Get('admin/sources')
  @ApiCookieAuth('dsh_admin')
  async adminSources(@Req() request: FastifyRequest) {
    await this.auth.require(request, 'sources.read');
    return this.catalog.adminSources();
  }

  @Get('stats')
  stats() {
    return this.catalog.stats();
  }
}

@ApiTags('Administration')
@Controller('api/v1')
export class AdminController {
  constructor(
    @Inject(AdminOverview) private readonly overview: AdminOverview,
    @Inject(Auth) private readonly auth: Auth,
    @Inject(SyncService) private readonly sync: SyncService,
    @Inject(Database) private readonly db: Database,
    @Inject(CacheService) private readonly cache: CacheService,
    @Inject(IdentityService) private readonly identity: IdentityService,
  ) {}

  @Get('admin/overview')
  @Header('Cache-Control', 'private, no-store')
  @ApiCookieAuth('dsh_admin')
  @ApiOperation({
    summary: 'Permission-scoped administrative aggregates and recent activity',
  })
  async getOverview(@Req() request: FastifyRequest) {
    const principal = await this.auth.require(request);
    if (!principal.permissions.length)
      throw new ForbiddenException('当前账户没有管理权限。');
    return this.overview.get(principal.permissions);
  }

  @Post('auth/login')
  @HttpCode(200)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['password'],
      properties: {
        password: {type: 'string', format: 'password'},
        email: {type: 'string', format: 'email'},
        challengeId: {type: 'string', format: 'uuid'},
        code: {type: 'string', pattern: '^\\d{6}$'},
      },
    },
  })
  login(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({passthrough: true}) reply: FastifyReply,
  ) {
    this.auth.checkOrigin(request);
    const {password, ...verification} = z
      .strictObject({
        password: z.string().max(300),
        email: z.string().trim().toLowerCase().max(254).optional(),
        challengeId: z.string().optional(),
        code: z.string().optional(),
      })
      .parse(body);
    return this.identity.adminLogin(
      verification.email,
      password,
      verification.email ? codeInput.parse(verification) : undefined,
      request.ip,
      reply,
    );
  }

  @Get('auth/session')
  @ApiCookieAuth('dsh_admin')
  async session(@Req() request: FastifyRequest) {
    const principal = await this.auth.require(request);
    return {
      authenticated: true,
      user: {id: principal.userId, email: principal.email},
      permissions: principal.permissions,
    };
  }

  @Post('auth/logout')
  @HttpCode(200)
  logout(
    @Req() request: FastifyRequest,
    @Res({passthrough: true}) reply: FastifyReply,
  ) {
    this.auth.checkOrigin(request);
    return this.auth.logout(request, reply);
  }

  @Post(['sync', 'admin/sync'])
  @ApiCookieAuth('dsh_admin')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['source_id'],
      properties: {
        source_id: {type: 'string', format: 'uuid'},
        mode: {type: 'string', enum: ['full', 'incremental']},
      },
    },
  })
  async trigger(@Body() body: unknown, @Req() request: FastifyRequest) {
    const principal = await this.auth.require(request, 'sync.run');
    return this.sync.trigger(body, principal.userId);
  }

  @Get(['sync/status', 'admin/sync/status'])
  @ApiCookieAuth('dsh_admin')
  @ApiQuery({name: 'source_id', required: false})
  @ApiQuery({name: 'task_id', required: false})
  async status(@Query() query: unknown, @Req() request: FastifyRequest) {
    await this.auth.require(request, 'sync.read');
    return this.sync.status(query);
  }

  @Post(['sync/:id/resume', 'admin/sync/:id/resume'])
  @ApiCookieAuth('dsh_admin')
  async resume(@Param('id') id: string, @Req() request: FastifyRequest) {
    const principal = await this.auth.require(request, 'sync.run');
    return this.sync.resume(id, principal.userId);
  }

  @Post(['sources', 'admin/sources'])
  @ApiCookieAuth('dsh_admin')
  async source(@Body() body: unknown, @Req() request: FastifyRequest) {
    const principal = await this.auth.require(request, 'sources.manage');
    const input = z
      .object({
        name: z.string().trim().min(2).max(100),
        url: z.url(),
        kind: z.enum(['index', 'npm']),
        maxEntries: z.number().int().min(1).max(3000).default(300),
        priority: z.number().int().min(1).max(1000).default(100),
      })
      .parse(body);
    await validateUpstream(input.url);
    const row = await this.db.source.create({data: input});
    await this.db.auditLog.create({
      data: {
        actorId: principal.userId,
        action: 'source.create',
        target: row.id,
      },
    });
    return row;
  }

  @Get(['cache', 'admin/cache'])
  @ApiCookieAuth('dsh_admin')
  async listCache(@Req() request: FastifyRequest) {
    await this.auth.require(request, 'cache.read');
    return this.cache.list();
  }

  @Get('admin/cache/versions')
  @ApiCookieAuth('dsh_admin')
  @ApiQuery({name: 'keyword', required: true})
  async cacheCandidates(
    @Query() query: unknown,
    @Req() request: FastifyRequest,
  ) {
    await this.auth.require(request, 'cache.manage');
    const {keyword} = z
      .object({keyword: z.string().trim().min(1).max(120)})
      .parse(query);
    return this.cache.candidates(keyword);
  }

  @Post(['cache/jobs', 'admin/cache/jobs'])
  @ApiCookieAuth('dsh_admin')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['version_id'],
      properties: {version_id: {type: 'string', format: 'uuid'}},
    },
  })
  async cacheJob(@Body() body: unknown, @Req() request: FastifyRequest) {
    const principal = await this.auth.require(request, 'cache.manage');
    return this.cache.request(
      z.object({version_id: z.uuid()}).parse(body).version_id,
      principal.userId,
    );
  }

  @Delete(['cache/:id', 'admin/cache/:id'])
  @ApiCookieAuth('dsh_admin')
  async removeCache(@Param('id') id: string, @Req() request: FastifyRequest) {
    const principal = await this.auth.require(request, 'cache.manage');
    await this.cache.remove(id, principal.userId);
    return {removed: true};
  }

  @Get('admin/audit')
  @ApiCookieAuth('dsh_admin')
  @ApiQuery({name: 'page', required: false, type: Number})
  async audit(@Query() query: unknown, @Req() request: FastifyRequest) {
    await this.auth.require(request, 'audit.read');
    const {page} = z
      .object({page: z.coerce.number().int().min(1).max(10000).default(1)})
      .parse(query);
    return this.identity.audit(page);
  }
}

@ApiTags('Agent')
@Controller('api/v1/agent')
export class AgentController {
  constructor(
    @Inject(AgentService) private readonly agent: AgentService,
    @Inject(Auth) private readonly auth: Auth,
    @Inject(IdentityService) private readonly identity: IdentityService,
  ) {}

  @Post('runs')
  @ApiCookieAuth('dsh_user')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: {type: 'string', minLength: 1},
        webSearch: {type: 'boolean', default: false},
        reasoningEffort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          default: 'low',
        },
        fast: {type: 'boolean', default: false},
      },
    },
  })
  async create(@Body() body: unknown, @Req() request: FastifyRequest) {
    this.auth.checkOrigin(request);
    const user = await this.identity.requireUser(request);
    const {prompt, ...options} = agentOptionsSchema
      .extend({prompt: z.string()})
      .strict()
      .parse(body);
    return this.agent.create(prompt, request.ip, user.id, options);
  }

  @Get('runs/:id')
  @ApiCookieAuth('dsh_user')
  async get(@Param('id') id: string, @Req() request: FastifyRequest) {
    const user = await this.identity.requireUser(request);
    return this.agent.get(id, user.id);
  }
}

@ApiTags('DSH integration')
@Controller()
export class PublicController {
  constructor(
    @Inject(IndexService) private readonly index: IndexService,
    @Inject(Database) private readonly db: Database,
    @Inject(CacheService) private readonly cache: CacheService,
  ) {}

  @Get('healthz')
  health() {
    return {status: 'ok', service: 'dsh-market', version: '1.0.0'};
  }

  @Get('readyz')
  async ready() {
    await this.db.$queryRaw`SELECT 1`;
    return {status: 'ready'};
  }

  @Get('marketplace.json')
  async marketplace(
    @Query('mirror') mirror: string | undefined,
    @Req() request: FastifyRequest,
    @Res({passthrough: true}) reply: FastifyReply,
  ) {
    const result = await this.index.generate(mirror === '1');
    reply
      .header('Cache-Control', 'public, max-age=60')
      .header('Access-Control-Allow-Origin', '*')
      .header('ETag', result.etag);
    if (request.headers['if-none-match'] === result.etag) {
      reply.code(304);
      return;
    }
    return result.index;
  }

  @Get('npm/tarballs/:filename')
  async tarball(
    @Param('filename') filename: string,
    @Req() request: FastifyRequest,
    @Res() reply: FastifyReply,
  ) {
    const file = await this.cache.file(filename.replace(/\.tgz$/, ''));
    const range = request.headers.range;
    reply
      .header('Content-Type', 'application/octet-stream')
      .header('Accept-Ranges', 'bytes')
      .header('Cache-Control', 'public, max-age=31536000, immutable');
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = Number(match?.[1]);
      const end = match?.[2] ? Number(match[2]) : file.size - 1;
      if (!match || start > end || start >= file.size || end >= file.size)
        return reply
          .code(416)
          .header('Content-Range', `bytes */${file.size}`)
          .send();
      return reply
        .code(206)
        .header('Content-Range', `bytes ${start}-${end}/${file.size}`)
        .header('Content-Length', end - start + 1)
        .send(createReadStream(file.path, {start, end}));
    }
    return reply
      .header('Content-Length', file.size)
      .send(createReadStream(file.path));
  }

  @Get('npm/:name')
  metadata(@Param('name') name: string) {
    return this.cache.registryMetadata(name);
  }

  @Get('npm/:scope/:name')
  scopedMetadata(@Param('scope') scope: string, @Param('name') name: string) {
    return this.cache.registryMetadata(`${scope}/${name}`);
  }

  @Get('api/v1/config')
  runtime() {
    return {
      agentEnabled: Boolean(config.AGENT_API_KEY),
      agentModel: config.AGENT_MODEL,
      agentDailyLimit: null,
      dshVersion: '0.2.2-rc.5',
      indexUrl: `${config.PUBLIC_URL}/marketplace.json`,
      sourceUrl: 'https://github.com/lizhengyi3003/dsh-market-backend',
    };
  }
}
