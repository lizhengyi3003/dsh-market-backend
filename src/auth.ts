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
import {
  hasPermission,
  permissionsForRole,
  type AdminPermission,
} from './permissions.js';

export interface AdminPrincipal {
  userId: string | null;
  email: string | null;
  bootstrap: boolean;
  permissions: readonly AdminPermission[];
}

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

  async createSession(
    tx: Prisma.TransactionClient,
    userId: string | null = null,
  ) {
    const token = randomBytes(32).toString('base64url');
    await tx.adminSession.deleteMany({
      where: {expiresAt: {lt: new Date()}},
    });
    await tx.adminSession.create({
      data: {
        tokenHash: hash(token),
        userId,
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

  async require(
    request: FastifyRequest,
    permission?: AdminPermission,
  ): Promise<AdminPrincipal> {
    this.checkOrigin(request);
    const token = request.cookies.dsh_admin;
    const session = token
      ? await this.db.adminSession.findUnique({
          where: {tokenHash: hash(token)},
          include: {user: {select: {id: true, email: true, role: true}}},
        })
      : null;
    if (!session || session.expiresAt.getTime() <= Date.now())
      throw new UnauthorizedException('请先登录管理员账户。');
    if (!session.userId) {
      const firstAdminSetup =
        (!permission || permission === 'users.manage') &&
        (await this.db.user.count({where: {role: 'admin'}})) === 0;
      if (!firstAdminSetup)
        throw new UnauthorizedException('请使用管理员账户重新登录。');
      return {
        userId: null,
        email: null,
        bootstrap: true,
        permissions: ['users.manage'],
      };
    }
    const user = session.user;
    if (!user || (permission && !hasPermission(user.role, permission)))
      throw new ForbiddenException('当前账户没有执行此操作的权限。');
    return {
      userId: user.id,
      email: user.email,
      bootstrap: false,
      permissions: permissionsForRole(user.role),
    };
  }

  async logout(request: FastifyRequest, reply: FastifyReply) {
    const token = request.cookies.dsh_admin;
    if (token) {
      await this.db.$transaction(async tx => {
        const session = await tx.adminSession.findUnique({
          where: {tokenHash: hash(token)},
          select: {userId: true},
        });
        await tx.adminSession.deleteMany({where: {tokenHash: hash(token)}});
        if (session)
          await tx.auditLog.create({
            data: {
              actorId: session.userId,
              action: 'admin.logout',
              target: session.userId,
            },
          });
      });
    }
    reply.clearCookie('dsh_admin', {path: '/api'});
    return {authenticated: false};
  }
}
