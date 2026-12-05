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
  ApiCookieAuth,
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
const password = z
  .string()
  .min(12)
  .max(128)
  .refine(value => Buffer.byteLength(value, 'utf8') <= 256)
  .refine(value => /\S/.test(value));
const captchaKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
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
const passwordProperty = {
  type: 'string',
  format: 'password',
  minLength: 12,
  maxLength: 128,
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

  @Get('identity/captcha')
  @ApiOperation({summary: 'Get a generic human-verification challenge'})
  captcha() {
    return this.identity.captchaChallenge();
  }

  @Post('identity/captcha/check')
  @HttpCode(200)
  checkCaptcha(@Body() body: unknown, @Req() request: FastifyRequest) {
    this.auth.checkOrigin(request);
    const input = z
      .strictObject({
        captchaKey,
        x: z.number().int().min(0).max(1024),
        y: z.number().int().min(0).max(1024),
      })
      .parse(body);
    return this.identity.checkCaptcha(input, request.ip);
  }

  @Post('identity/codes')
  @HttpCode(200)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'purpose', 'captchaKey'],
      properties: {
        email: codeProperties.email,
        purpose: {type: 'string', enum: ['register', 'reset', 'admin']},
        password: {type: 'string', format: 'password'},
        captchaKey: {type: 'string'},
      },
    },
  })
  request(@Body() body: unknown, @Req() request: FastifyRequest) {
    this.auth.checkOrigin(request);
    const input = z
      .strictObject({
        email,
        purpose: z.enum(['register', 'reset', 'admin']),
        password: z.string().max(300).optional(),
        captchaKey,
      })
      .parse(body);
    return this.identity.requestCode(
      input.email,
      input.purpose,
      request.ip,
      input.password,
      input.captchaKey,
    );
  }

  @Post('identity/register')
  @HttpCode(200)
  @ApiOperation({summary: 'Register a user after verifying a one-time code'})
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'challengeId', 'code', 'password'],
      properties: {...codeProperties, password: passwordProperty},
    },
  })
  register(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({passthrough: true}) reply: FastifyReply,
  ) {
    this.auth.checkOrigin(request);
    const {password: value, ...verification} = z
      .strictObject({
        email,
        challengeId: z.uuid(),
        code: z.string().regex(/^\d{6}$/),
        password,
      })
      .parse(body);
    return this.identity.register(verification, value, reply);
  }

  @Post('identity/login')
  @HttpCode(200)
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'password'],
      properties: {email: codeProperties.email, password: passwordProperty},
    },
  })
  login(
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({passthrough: true}) reply: FastifyReply,
  ) {
    this.auth.checkOrigin(request);
    const input = z
      .strictObject({email, password: z.string().min(1).max(128)})
      .parse(body);
    return this.identity.login(input.email, input.password, request.ip, reply);
  }

  @Post('identity/password/reset')
  @HttpCode(200)
  @ApiOperation({summary: 'Reset a user password with a verified email code'})
  @ApiBody({
    schema: {
      type: 'object',
      required: ['email', 'challengeId', 'code', 'password'],
      properties: {...codeProperties, password: passwordProperty},
    },
  })
  resetPassword(@Body() body: unknown, @Req() request: FastifyRequest) {
    this.auth.checkOrigin(request);
    const {password: value, ...verification} = z
      .strictObject({
        email,
        challengeId: z.uuid(),
        code: z.string().regex(/^\d{6}$/),
        password,
      })
      .parse(body);
    return this.identity.resetPassword(verification, value);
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
