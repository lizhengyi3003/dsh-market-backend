import {createReadStream} from 'node:fs';
import {
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {ApiTags} from '@nestjs/swagger';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {z} from 'zod';

import {CacheService} from '../cache.js';

import {Database} from '../database.js';
import {IndexService} from '../index-service.js';

import {config} from '../config.js';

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
    const artifactId = z
      .uuid()
      .safeParse(filename.endsWith('.tgz') ? filename.slice(0, -4) : '');
    if (!artifactId.success)
      throw new NotFoundException('已校验的缓存文件不存在。');
    const file = await this.cache.file(artifactId.data);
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
