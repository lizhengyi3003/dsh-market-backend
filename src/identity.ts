import type {Prisma} from '@prisma/client';
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {Database} from './database.js';
import {EmailService} from './email.js';
import {config} from './config.js';
import {Auth} from './auth.js';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const digest = (value: string) =>
  createHmac('sha256', config.SESSION_SECRET).update(value).digest('hex');
export interface CodeInput {
  email: string;
  challengeId: string;
  code: string;
}

@Injectable()
export class IdentityService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EmailService) private readonly email: EmailService,
    @Inject(Auth) private readonly auth: Auth,
  ) {}

  async options() {
    return {
      emailAvailable: this.email.available(),
      adminEmailRequired:
        (await this.db.user.count({where: {role: 'admin'}})) > 0,
    };
  }

  async requestCode(
    email: string,
    purpose: 'user' | 'admin',
    ip: string,
    password?: string,
  ) {
    if (purpose === 'admin') {
      this.auth.verifyPassword(password || '');
      const user = await this.db.user.findUnique({where: {email}});
      if (user?.role !== 'admin')
        throw new UnauthorizedException('该邮箱无法用于管理员登录。');
    }
    if (!this.email.available())
      throw new HttpException('邮件服务尚未配置。', 503);
    const code = String(randomInt(0, 1000000)).padStart(6, '0');
    const ipHash = digest(`email-ip:${ip}`);
    const challenge = await this.db.$transaction(async tx => {
      // Serialize quota checks across all senders and challenge changes for this email.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('otp-send-quota'))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`otp-ip:${ipHash}`}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`otp-email:${email}`}))`;
      const latest = await tx.emailChallenge.findFirst({
        where: {email, purpose},
        orderBy: {createdAt: 'desc'},
      });
      if (latest && latest.createdAt.getTime() > Date.now() - 60000)
        throw new HttpException('请在 60 秒后重新获取验证码。', 429);
      const recent = {gte: new Date(Date.now() - 3600000)};
      if (
        (await tx.emailChallenge.count({where: {ipHash, createdAt: recent}})) >=
          10 ||
        (await tx.emailChallenge.count({where: {email, createdAt: recent}})) >=
          5
      )
        throw new HttpException('验证码发送过于频繁，请稍后重试。', 429);
      const day = {gte: new Date(Date.now() - 86400000)};
      const hourCount = await tx.emailChallenge.count({
        where: {createdAt: recent},
      });
      const dayCount = await tx.emailChallenge.count({where: {createdAt: day}});
      // Leave spare provider capacity, including a reserve for administrator codes.
      if (
        hourCount >= (purpose === 'admin' ? 45 : 35) ||
        dayCount >= (purpose === 'admin' ? 350 : 300)
      )
        throw new HttpException('邮件发送额度暂时用完，请稍后重试。', 429);
      await tx.emailChallenge.deleteMany({
        where: {createdAt: {lt: new Date(Date.now() - 7 * 86400000)}},
      });
      await tx.emailChallenge.updateMany({
        where: {email, purpose, usedAt: null},
        data: {usedAt: new Date()},
      });
      return tx.emailChallenge.create({
        data: {
          email,
          purpose,
          ipHash,
          codeHash: digest(`${email}:${purpose}:${code}`),
          expiresAt: new Date(Date.now() + 600000),
        },
      });
    });
    try {
      await this.email.sendCode(email, code, purpose);
    } catch (error) {
      await this.db.emailChallenge.update({
        where: {id: challenge.id},
        data: {usedAt: new Date()},
      });
      throw error;
    }
    return {challengeId: challenge.id, expiresIn: 600, retryAfter: 60};
  }

  private async consumeChallenge(
    tx: Prisma.TransactionClient,
    input: CodeInput,
    purpose: 'user' | 'admin',
  ) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`otp-email:${input.email}`}))`;
    const row = await tx.emailChallenge.findUnique({
      where: {id: input.challengeId},
    });
    if (
      !row ||
      row.email !== input.email ||
      row.purpose !== purpose ||
      row.usedAt ||
      row.expiresAt.getTime() <= Date.now() ||
      row.attempts >= 5
    )
      return false;
    const correct = timingSafeEqual(
      Buffer.from(row.codeHash),
      Buffer.from(digest(`${input.email}:${purpose}:${input.code}`)),
    );
    await tx.emailChallenge.update({
      where: {id: row.id},
      data: {
        attempts: {increment: 1},
        ...(correct || row.attempts === 4 ? {usedAt: new Date()} : {}),
      },
    });
    return correct;
  }

  async consume(input: CodeInput, purpose: 'user' | 'admin') {
    const valid = await this.db.$transaction(tx =>
      this.consumeChallenge(tx, input, purpose),
    );
    // Throw outside the transaction so failed attempts remain committed.
    if (!valid)
      throw new UnauthorizedException('验证码不正确、已过期或已使用。');
  }

  async login(input: CodeInput, reply: FastifyReply) {
    const token = randomBytes(32).toString('base64url');
    const user = await this.db.$transaction(async tx => {
      if (!(await this.consumeChallenge(tx, input, 'user'))) return null;
      const user = await tx.user.upsert({
        where: {email: input.email},
        create: {email: input.email, verifiedAt: new Date()},
        update: {lastLoginAt: new Date()},
      });
      await tx.userSession.deleteMany({
        where: {expiresAt: {lt: new Date()}},
      });
      await tx.userSession.create({
        data: {
          userId: user.id,
          tokenHash: hash(token),
          expiresAt: new Date(Date.now() + 7 * 86400000),
        },
      });
      return user;
    });
    if (!user)
      throw new UnauthorizedException('验证码不正确、已过期或已使用。');
    reply.setCookie('dsh_user', token, {
      httpOnly: true,
      secure: config.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/api',
      maxAge: 7 * 86400,
    });
    return {user: {id: user.id, email: user.email, role: user.role}};
  }

  async session(request: FastifyRequest) {
    const token = request.cookies.dsh_user;
    const session = token
      ? await this.db.userSession.findUnique({
          where: {tokenHash: hash(token)},
          include: {user: true},
        })
      : null;
    if (!session || session.expiresAt.getTime() <= Date.now())
      return {user: null};
    return {
      user: {
        id: session.user.id,
        email: session.user.email,
        role: session.user.role,
      },
    };
  }

  async requireUser(request: FastifyRequest): Promise<{id: string}> {
    const session = await this.session(request);
    if (!session.user)
      throw new UnauthorizedException('请先登录账户后使用 AI 助手。');
    return {id: session.user.id};
  }

  async logout(request: FastifyRequest, reply: FastifyReply) {
    if (request.cookies.dsh_user)
      await this.db.userSession.deleteMany({
        where: {tokenHash: hash(request.cookies.dsh_user)},
      });
    reply.clearCookie('dsh_user', {path: '/api'});
    return {user: null};
  }

  async adminLogin(
    password: string,
    input: CodeInput | undefined,
    reply: FastifyReply,
  ) {
    this.auth.verifyPassword(password);
    const token = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('user-role-management'))`;
      if ((await tx.user.count({where: {role: 'admin'}})) > 0) {
        if (!input)
          throw new UnauthorizedException('请同时提供管理员邮箱验证码。');
        const user = await tx.user.findUnique({where: {email: input.email}});
        if (user?.role !== 'admin')
          throw new UnauthorizedException('该邮箱无法用于管理员登录。');
        if (!(await this.consumeChallenge(tx, input, 'admin'))) return null;
        await tx.user.update({
          where: {id: user.id},
          data: {lastLoginAt: new Date()},
        });
      }
      return this.auth.createSession(tx);
    });
    if (!token)
      throw new UnauthorizedException('验证码不正确、已过期或已使用。');
    return this.auth.setSessionCookie(reply, token);
  }

  async users(page = 1, email = '') {
    const where = email
      ? {email: {contains: email, mode: 'insensitive' as const}}
      : {};
    const [items, total] = await this.db.$transaction([
      this.db.user.findMany({
        where,
        orderBy: {createdAt: 'desc'},
        skip: (page - 1) * 20,
        take: 20,
        select: {
          id: true,
          email: true,
          role: true,
          verifiedAt: true,
          createdAt: true,
          lastLoginAt: true,
        },
      }),
      this.db.user.count({where}),
    ]);
    return {items, total, page, pages: Math.ceil(total / 20)};
  }

  async setRole(id: string, role: 'user' | 'admin', token: string) {
    if (role === 'admin' && !this.email.available())
      throw new BadRequestException('请先配置邮件服务。');
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('user-role-management'))`;
      const session = await tx.adminSession.findUnique({
        where: {tokenHash: hash(token)},
      });
      if (!session || session.expiresAt.getTime() <= Date.now())
        throw new UnauthorizedException('管理员会话已失效，请重新登录。');
      const user = await tx.user.findUnique({where: {id}});
      if (!user)
        throw new BadRequestException('用户不存在，请先完成邮箱注册。');
      if (
        user.role === 'admin' &&
        role === 'user' &&
        (await tx.user.count({where: {role: 'admin'}})) <= 1
      )
        throw new ForbiddenException('至少保留一位管理员。');
      if (user.role !== role) {
        await tx.user.update({where: {id}, data: {role}});
        // Role changes invalidate existing administrator sessions immediately.
        await tx.adminSession.deleteMany();
        await tx.auditLog.create({
          data: {action: `user.role.${role}`, target: id},
        });
      }
      return {id, role};
    });
  }
}
