import type {Prisma} from '@prisma/client';
import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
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
import {BehaviorCaptchaService} from './captcha.js';
import {permissionsForRole} from './permissions.js';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const digest = (value: string) =>
  createHmac('sha256', config.SESSION_SECRET).update(value).digest('hex');
export interface CodeInput {
  email: string;
  challengeId: string;
  code: string;
}
export type CodePurpose = 'register' | 'reset' | 'admin';

const PASSWORD_N = 16384;
const PASSWORD_R = 8;
const PASSWORD_P = 1;
const PASSWORD_BYTES = 64;
const PASSWORD_MAXMEM = 64 * 1024 * 1024;
const LOGIN_ATTEMPT_LIMIT = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

/** Derives a deliberately expensive, unique password verifier with scrypt. */
function derivePassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      PASSWORD_BYTES,
      {N: PASSWORD_N, r: PASSWORD_R, p: PASSWORD_P, maxmem: PASSWORD_MAXMEM},
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derivePassword(password, salt);
  return `scrypt$${PASSWORD_N}$${PASSWORD_R}$${PASSWORD_P}$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyUserPassword(
  password: string,
  encoded: string | null,
): Promise<boolean> {
  const parts = encoded?.split('$') ?? [];
  const valid =
    parts.length === 6 &&
    parts[0] === 'scrypt' &&
    parts[1] === String(PASSWORD_N) &&
    parts[2] === String(PASSWORD_R) &&
    parts[3] === String(PASSWORD_P) &&
    /^[a-f0-9]{32}$/.test(parts[4] || '') &&
    /^[a-f0-9]{128}$/.test(parts[5] || '');
  const salt = valid ? Buffer.from(parts[4]!, 'hex') : Buffer.alloc(16);
  const expected = valid
    ? Buffer.from(parts[5]!, 'hex')
    : Buffer.alloc(PASSWORD_BYTES);
  const actual = await derivePassword(password, salt);
  return valid && timingSafeEqual(actual, expected);
}

@Injectable()
export class IdentityService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EmailService) private readonly email: EmailService,
    @Inject(Auth) private readonly auth: Auth,
    @Inject(BehaviorCaptchaService)
    private readonly captcha: BehaviorCaptchaService,
  ) {}

  async options() {
    return {
      emailAvailable: this.email.available(),
      captchaAvailable: config.CAPTCHA_ENABLED,
      adminEmailRequired:
        (await this.db.user.count({
          where: {role: {in: ['admin', 'operator', 'auditor']}},
        })) > 0,
    };
  }

  captchaChallenge() {
    return this.captcha.getChallenge();
  }

  async checkCaptcha(
    input: {captchaKey: string; x: number; y: number},
    ip: string,
  ) {
    if (!(await this.captcha.check(input.captchaKey, input.x, input.y)))
      return {passed: false};
    if (!(await this.captcha.isPassed(input.captchaKey)))
      return {passed: false};
    try {
      await this.db.captchaProof.deleteMany({
        where: {expiresAt: {lte: new Date()}},
      });
      await this.db.captchaProof.create({
        data: {
          keyHash: hash(input.captchaKey),
          ipHash: digest(`captcha-ip:${ip}`),
          expiresAt: new Date(Date.now() + 5 * 60000),
        },
      });
    } catch {
      return {passed: false};
    }
    return {passed: true};
  }

  async requestCode(
    email: string,
    purpose: CodePurpose,
    ip: string,
    password?: string,
    captchaKey = '',
  ) {
    let captchaProofConsumed = false;
    if (purpose === 'admin') {
      if (!(await this.checkLoginBuckets(email, ip)))
        throw new HttpException('登录尝试过多，请 15 分钟后重试。', 429);
      await this.consumeCaptchaProof(captchaKey, ip);
      captchaProofConsumed = true;
      const user = await this.db.user.findUnique({where: {email}});
      const matches = await verifyUserPassword(
        password || '',
        user?.passwordHash ?? null,
      );
      if (!permissionsForRole(user?.role || '').length || !matches) {
        await this.recordFailedLogin(email, ip);
        throw new UnauthorizedException('该邮箱无法用于管理员登录。');
      }
    } else {
      const existing = await this.db.user.findUnique({where: {email}});
      if (purpose === 'register' && existing)
        throw new ConflictException('该邮箱已注册，请登录或找回密码。');
      if (purpose === 'reset' && !existing)
        throw new BadRequestException('该邮箱尚未注册，请先创建账户。');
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
      const now = new Date();
      if (!captchaProofConsumed) {
        const proof = await tx.captchaProof.updateMany({
          where: {
            keyHash: hash(captchaKey),
            ipHash: digest(`captcha-ip:${ip}`),
            consumedAt: null,
            expiresAt: {gt: now},
          },
          data: {consumedAt: now},
        });
        if (proof.count !== 1)
          throw new UnauthorizedException(
            '请先完成通用安全验证，再获取邮箱验证码。',
          );
      }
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
      await tx.captchaProof.deleteMany({where: {expiresAt: {lt: now}}});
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

  private async consumeCaptchaProof(captchaKey: string, ip: string) {
    const result = await this.db.captchaProof.updateMany({
      where: {
        keyHash: hash(captchaKey),
        ipHash: digest(`captcha-ip:${ip}`),
        consumedAt: null,
        expiresAt: {gt: new Date()},
      },
      data: {consumedAt: new Date()},
    });
    if (result.count !== 1)
      throw new UnauthorizedException(
        '请先完成通用安全验证，再获取邮箱验证码。',
      );
  }

  private async consumeChallenge(
    tx: Prisma.TransactionClient,
    input: CodeInput,
    purpose: CodePurpose,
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

  async consume(input: CodeInput, purpose: CodePurpose) {
    const valid = await this.db.$transaction(tx =>
      this.consumeChallenge(tx, input, purpose),
    );
    // Throw outside the transaction so failed attempts remain committed.
    if (!valid)
      throw new UnauthorizedException('验证码不正确、已过期或已使用。');
  }

  private async createUserSession(user: {id: string}, reply: FastifyReply) {
    const token = randomBytes(32).toString('base64url');
    await this.db.userSession.deleteMany({
      where: {expiresAt: {lt: new Date()}},
    });
    await this.db.userSession.create({
      data: {
        userId: user.id,
        tokenHash: hash(token),
        expiresAt: new Date(Date.now() + 7 * 86400000),
      },
    });
    reply.setCookie('dsh_user', token, {
      httpOnly: true,
      secure: config.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/api',
      maxAge: 7 * 86400,
    });
  }

  async register(input: CodeInput, password: string, reply: FastifyReply) {
    if (await this.db.user.findUnique({where: {email: input.email}}))
      throw new ConflictException('该邮箱已注册，请登录或找回密码。');
    const passwordHash = await hashPassword(password);
    const user = await this.db.$transaction(async tx => {
      if (!(await this.consumeChallenge(tx, input, 'register'))) return null;
      return tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          verifiedAt: new Date(),
        },
      });
    });
    if (!user)
      throw new UnauthorizedException('验证码不正确、已过期或已使用。');
    await this.createUserSession(user, reply);
    return {user: {id: user.id, email: user.email, role: user.role}};
  }

  private async checkLoginBuckets(email: string, ip: string) {
    const keys = [
      digest(`user-login-email:${email}`),
      digest(`user-login-ip:${ip}`),
    ];
    return this.db.$transaction(async tx => {
      for (const key of keys)
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-login:${key}`}))`;
      const rows = await tx.authAttempt.findMany({
        where: {keyHash: {in: keys}},
      });
      return !rows.some(
        row => row.blockedUntil && row.blockedUntil > new Date(),
      );
    });
  }

  private async recordFailedLogin(email: string, ip: string) {
    const keys = [
      digest(`user-login-email:${email}`),
      digest(`user-login-ip:${ip}`),
    ];
    await this.db.$transaction(async tx => {
      for (const key of keys)
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`user-login:${key}`}))`;
      const now = new Date();
      await tx.authAttempt.deleteMany({
        where: {windowStartedAt: {lt: new Date(now.getTime() - 24 * 3600000)}},
      });
      for (const keyHash of keys) {
        const prior = await tx.authAttempt.findUnique({where: {keyHash}});
        if (
          !prior ||
          prior.windowStartedAt.getTime() < now.getTime() - LOGIN_WINDOW_MS
        ) {
          await tx.authAttempt.upsert({
            where: {keyHash},
            create: {keyHash, attempts: 1, windowStartedAt: now},
            update: {attempts: 1, windowStartedAt: now, blockedUntil: null},
          });
          continue;
        }
        const attempts = prior.attempts + 1;
        await tx.authAttempt.update({
          where: {keyHash},
          data: {
            attempts,
            ...(attempts >= LOGIN_ATTEMPT_LIMIT
              ? {blockedUntil: new Date(now.getTime() + LOGIN_WINDOW_MS)}
              : {}),
          },
        });
      }
    });
  }

  async login(
    email: string,
    password: string,
    ip: string,
    reply: FastifyReply,
  ) {
    if (!(await this.checkLoginBuckets(email, ip)))
      throw new HttpException('登录尝试过多，请 15 分钟后重试。', 429);
    const user = await this.db.user.findUnique({where: {email}});
    const passwordMatches = await verifyUserPassword(
      password,
      user?.passwordHash ?? null,
    );
    if (!user || !user.passwordHash || !passwordMatches) {
      await this.recordFailedLogin(email, ip);
      throw new UnauthorizedException('邮箱或密码不正确；旧账户请先找回密码。');
    }
    await this.db.authAttempt.deleteMany({
      where: {
        keyHash: {
          in: [
            digest(`user-login-email:${email}`),
            digest(`user-login-ip:${ip}`),
          ],
        },
      },
    });
    const updated = await this.db.user.update({
      where: {id: user.id},
      data: {lastLoginAt: new Date()},
    });
    await this.createUserSession(updated, reply);
    return {user: {id: updated.id, email: updated.email, role: updated.role}};
  }

  async resetPassword(input: CodeInput, password: string) {
    const passwordHash = await hashPassword(password);
    const user = await this.db.$transaction(async tx => {
      if (!(await this.consumeChallenge(tx, input, 'reset'))) return null;
      const updated = await tx.user.update({
        where: {email: input.email},
        data: {passwordHash, lastLoginAt: new Date()},
      });
      await tx.userSession.deleteMany({where: {userId: updated.id}});
      await tx.adminSession.deleteMany({where: {userId: updated.id}});
      return updated;
    });
    if (!user)
      throw new UnauthorizedException('验证码不正确、已过期或已使用。');
    return {reset: true};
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
    email: string | undefined,
    password: string,
    input: CodeInput | undefined,
    ip: string,
    reply: FastifyReply,
  ) {
    if ((await this.db.user.count({where: {role: 'admin'}})) === 0) {
      this.auth.verifyPassword(password);
      const bootstrap = await this.db.$transaction(async tx => {
        if ((await tx.user.count({where: {role: 'admin'}})) > 0) return null;
        await tx.auditLog.create({data: {action: 'admin.bootstrap.start'}});
        return this.auth.createSession(tx);
      });
      if (!bootstrap)
        throw new UnauthorizedException(
          '管理员初始化已完成，请使用管理员账户登录。',
        );
      return this.auth.setSessionCookie(reply, bootstrap);
    }
    if (!email || !input)
      throw new UnauthorizedException('管理员登录需要邮箱、密码和邮箱验证码。');
    if (!(await this.checkLoginBuckets(email, ip)))
      throw new HttpException('登录尝试过多，请 15 分钟后重试。', 429);
    const candidate = await this.db.user.findUnique({where: {email}});
    const passwordMatches = await verifyUserPassword(
      password,
      candidate?.passwordHash ?? null,
    );
    if (!permissionsForRole(candidate?.role || '').length || !passwordMatches) {
      await this.recordFailedLogin(email, ip);
      throw new UnauthorizedException('邮箱或密码不正确。');
    }
    const token = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('user-role-management'))`;
      const user = await tx.user.findUnique({where: {email}});
      if (
        !user ||
        !candidate ||
        !permissionsForRole(user.role).length ||
        user.id !== candidate.id
      )
        return null;
      if (!(await this.consumeChallenge(tx, input, 'admin'))) return null;
      await tx.authAttempt.deleteMany({
        where: {
          keyHash: {
            in: [
              digest(`user-login-email:${email}`),
              digest(`user-login-ip:${ip}`),
            ],
          },
        },
      });
      await tx.user.update({
        where: {id: user.id},
        data: {lastLoginAt: new Date()},
      });
      await tx.auditLog.create({
        data: {actorId: user.id, action: 'admin.login', target: user.id},
      });
      return this.auth.createSession(tx, user.id);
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

  async setRole(
    id: string,
    role: 'user' | 'admin' | 'operator' | 'auditor',
    token: string,
    actorId: string | null,
  ) {
    if (role !== 'user' && !this.email.available())
      throw new BadRequestException('请先配置邮件服务。');
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('user-role-management'))`;
      const session = await tx.adminSession.findUnique({
        where: {tokenHash: hash(token)},
        include: {user: {select: {role: true}}},
      });
      const bootstrap =
        session &&
        !session.userId &&
        (await tx.user.count({where: {role: 'admin'}})) === 0;
      if (
        !session ||
        session.expiresAt.getTime() <= Date.now() ||
        (bootstrap
          ? role !== 'admin'
          : session.user?.role !== 'admin' || session.userId !== actorId)
      )
        throw new UnauthorizedException('管理员会话已失效，请重新登录。');
      const user = await tx.user.findUnique({where: {id}});
      if (!user)
        throw new BadRequestException('用户不存在，请先完成邮箱注册。');
      if (
        user.role === 'admin' &&
        role !== 'admin' &&
        (await tx.user.count({where: {role: 'admin'}})) <= 1
      )
        throw new ForbiddenException('至少保留一位管理员。');
      if (user.role !== role) {
        await tx.user.update({where: {id}, data: {role}});
        // Role changes invalidate existing administrator sessions immediately.
        await tx.adminSession.deleteMany();
        await tx.auditLog.create({
          data: {actorId, action: `user.role.${role}`, target: id},
        });
      }
      return {id, role};
    });
  }

  async audit(page = 1) {
    const [items, total] = await this.db.$transaction([
      this.db.auditLog.findMany({
        orderBy: {createdAt: 'desc'},
        skip: (page - 1) * 50,
        take: 50,
        select: {
          id: true,
          action: true,
          target: true,
          outcome: true,
          createdAt: true,
          actor: {select: {id: true, email: true}},
        },
      }),
      this.db.auditLog.count(),
    ]);
    return {items, total, page, pages: Math.ceil(total / 50)};
  }
}
