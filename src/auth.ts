import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type {Prisma} from '@prisma/client';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {config} from './config.js';
import {Database} from './database.js';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

@Injectable()
export class Auth {
  constructor(@Inject(Database) private readonly db: Database) {}

  checkOrigin(request: FastifyRequest): void {
    const origin = request.headers.origin;
    if (origin && origin !== new URL(config.PUBLIC_URL).origin) {
      throw new ForbiddenException('请求来源不受信任。');
    }
    if (request.headers['sec-fetch-site'] === 'cross-site')
      throw new ForbiddenException('不允许跨站管理操作。');
  }

  verifyPassword(password: string) {
    if (
      !timingSafeEqual(
        Buffer.from(hash(password)),
        Buffer.from(hash(config.ADMIN_PASSWORD)),
      )
    ) {
      throw new UnauthorizedException('管理员密码不正确。');
    }
  }

  async createSession(tx: Prisma.TransactionClient) {
    const token = randomBytes(32).toString('base64url');
    await tx.adminSession.deleteMany({
      where: {expiresAt: {lt: new Date()}},
    });
    await tx.adminSession.create({
      data: {
        tokenHash: hash(token),
        expiresAt: new Date(Date.now() + 8 * 3600000),
      },
    });
    return token;
  }

  setSessionCookie(reply: FastifyReply, token: string) {
    reply.setCookie('dsh_admin', token, {
      httpOnly: true,
      secure: config.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/api',
      maxAge: 8 * 3600,
    });
    return {authenticated: true};
  }

  async require(request: FastifyRequest): Promise<void> {
    this.checkOrigin(request);
    const token = request.cookies.dsh_admin;
    const session = token
      ? await this.db.adminSession.findUnique({where: {tokenHash: hash(token)}})
      : null;
    if (!session || session.expiresAt.getTime() <= Date.now())
      throw new UnauthorizedException('请先登录管理员账户。');
  }

  async logout(request: FastifyRequest, reply: FastifyReply) {
    const token = request.cookies.dsh_admin;
    if (token)
      await this.db.adminSession.deleteMany({where: {tokenHash: hash(token)}});
    reply.clearCookie('dsh_admin', {path: '/api'});
    return {authenticated: false};
  }
}
