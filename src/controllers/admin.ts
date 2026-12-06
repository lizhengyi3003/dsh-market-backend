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

import {Auth} from '../auth.js';
import {CacheService} from '../cache.js';
import {Catalog} from '../catalog.js';
import {Database} from '../database.js';

import {SyncService} from '../sync.js';

import {validateUpstream} from '../http.js';
import {IdentityService} from '../identity.js';
import {AdminOverview} from '../admin-overview.js';
import {codeInput} from '../identity-input.js';

@ApiTags('Administration')
@Controller('api/v1')
export class AdminController {
  constructor(
    @Inject(Catalog) private readonly catalog: Catalog,
    @Inject(AdminOverview) private readonly overview: AdminOverview,
    @Inject(Auth) private readonly auth: Auth,
    @Inject(SyncService) private readonly sync: SyncService,
    @Inject(Database) private readonly db: Database,
    @Inject(CacheService) private readonly cache: CacheService,
    @Inject(IdentityService) private readonly identity: IdentityService,
  ) {}

  @Get('admin/sources')
  @ApiCookieAuth('dsh_admin')
  async sources(@Req() request: FastifyRequest) {
    await this.auth.require(request, 'sources.read');
    return this.catalog.adminSources();
  }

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

  @Post('admin/sync')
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

  @Get('admin/sync/status')
  @ApiCookieAuth('dsh_admin')
  @ApiQuery({name: 'source_id', required: false})
  @ApiQuery({name: 'task_id', required: false})
  async status(@Query() query: unknown, @Req() request: FastifyRequest) {
    await this.auth.require(request, 'sync.read');
    return this.sync.status(query);
  }

  @Post('admin/sync/:id/resume')
  @ApiCookieAuth('dsh_admin')
  async resume(@Param('id') id: string, @Req() request: FastifyRequest) {
    const principal = await this.auth.require(request, 'sync.run');
    return this.sync.resume(id, principal.userId);
  }

  @Post('admin/sources')
  @ApiCookieAuth('dsh_admin')
  async source(@Body() body: unknown, @Req() request: FastifyRequest) {
    const principal = await this.auth.require(request, 'sources.manage');
    const input = z
      .strictObject({
        name: z.string().trim().min(2).max(100),
        url: z.url().max(2048),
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

  @Get('admin/cache')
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

  @Post('admin/cache/jobs')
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

  @Delete('admin/cache/:id')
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
  @Get('admin/users')
  @ApiCookieAuth('dsh_admin')
  @ApiQuery({name: 'page', required: false, type: Number})
  @ApiQuery({name: 'email', required: false})
  async users(@Query() query: unknown, @Req() request: FastifyRequest) {
    await this.auth.require(request, 'users.manage');
    const {page, email} = z
      .object({
        page: z.coerce.number().int().min(1).max(100000).default(1),
        email: z.string().trim().max(254).default(''),
      })
      .parse(query);
    return this.identity.users(page, email);
  }

  @Post('admin/users/:id/role')
  @ApiCookieAuth('dsh_admin')
  @ApiParam({name: 'id', format: 'uuid'})
  @ApiBody({
    schema: {
      type: 'object',
      required: ['role'],
      properties: {
        role: {type: 'string', enum: ['user', 'operator', 'auditor', 'admin']},
      },
    },
  })
  async role(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
  ) {
    const principal = await this.auth.require(request, 'users.manage');
    return this.identity.setRole(
      z.uuid().parse(id),
      z
        .strictObject({role: z.enum(['user', 'admin', 'operator', 'auditor'])})
        .parse(body).role,
      request.cookies.dsh_admin || '',
      principal.userId,
    );
  }
}
