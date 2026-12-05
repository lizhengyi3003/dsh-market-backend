import {
  Body,
  Controller,
  Get,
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
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {z} from 'zod';
import {Auth} from './auth.js';
import {IdentityService} from './identity.js';

const email = z.email().trim().toLowerCase().max(254);
export const codeInput = z.strictObject({
  email,
  challengeId: z.uuid(),
  code: z.string().regex(/^\d{6}$/),
});
const codeProperties = {
  email: {type: 'string', format: 'email'},
  challengeId: {type: 'string', format: 'uuid'},
  code: {type: 'string', pattern: '^\\d{6}$'},
};

@ApiTags('Identity')
@Controller('api/v1')
export class IdentityController {
  constructor(
    @Inject(IdentityService) private readonly identity: IdentityService,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  @Get('auth/options')
  @ApiOperation({
    summary: 'Get email login availability and administrator MFA state',
  })
  options() {
    return this.identity.options();
  }

  @Post('identity/codes')
  @HttpCode(200)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email'],
      properties: {
        email: codeProperties.email,
        purpose: {type: 'string', enum: ['user', 'admin'], default: 'user'},
        password: {type: 'string', format: 'password'},
      },
    },
  })
  request(@Body() body: unknown, @Req() request: FastifyRequest) {
    this.auth.checkOrigin(request);
    const input = z
      .strictObject({
        email,
        purpose: z.enum(['user', 'admin']).default('user'),
        password: z.string().max(300).optional(),
      })
      .parse(body);
    return this.identity.requestCode(
      input.email,
      input.purpose,
      request.ip,
      input.password,
    );
  }

  @Post('identity/login')
  @HttpCode(200)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'challengeId', 'code'],
      properties: codeProperties,
    },
  })
  login(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({passthrough: true}) reply: FastifyReply,
  ) {
    this.auth.checkOrigin(request);
    return this.identity.login(codeInput.parse(body), reply);
  }

  @Get('identity/session')
  session(@Req() request: FastifyRequest) {
    return this.identity.session(request);
  }

  @Post('identity/logout')
  @HttpCode(200)
  logout(
    @Req() request: FastifyRequest,
    @Res({passthrough: true}) reply: FastifyReply,
  ) {
    this.auth.checkOrigin(request);
    return this.identity.logout(request, reply);
  }

  @Get('admin/users')
  @ApiQuery({name: 'page', required: false, type: Number})
  @ApiQuery({name: 'email', required: false})
  async users(@Query() query: unknown, @Req() request: FastifyRequest) {
    await this.auth.require(request);
    const {page, email} = z
      .object({
        page: z.coerce.number().int().min(1).max(100000).default(1),
        email: z.string().trim().max(254).default(''),
      })
      .parse(query);
    return this.identity.users(page, email);
  }

  @Post('admin/users/:id/role')
  @ApiParam({name: 'id', format: 'uuid'})
  @ApiBody({
    schema: {
      type: 'object',
      required: ['role'],
      properties: {role: {type: 'string', enum: ['user', 'admin']}},
    },
  })
  async role(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
  ) {
    await this.auth.require(request);
    return this.identity.setRole(
      z.uuid().parse(id),
      z.strictObject({role: z.enum(['user', 'admin'])}).parse(body).role,
      request.cookies.dsh_admin || '',
    );
  }
}
