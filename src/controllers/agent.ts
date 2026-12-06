import {Body, Controller, Get, Inject, Param, Post, Req} from '@nestjs/common';
import {ApiBody, ApiCookieAuth, ApiTags} from '@nestjs/swagger';
import type {FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AgentService} from '../agent.js';
import {agentOptionsSchema} from '../agent-options.js';
import {Auth} from '../auth.js';

import {IdentityService} from '../identity.js';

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
