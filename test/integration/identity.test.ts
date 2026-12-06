import {createHash, randomUUID, scryptSync} from 'node:crypto';
import type {FastifyReply, FastifyRequest} from 'fastify';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {Database} from '../../src/database.js';
import {Auth} from '../../src/auth.js';
import {IdentityService} from '../../src/identity.js';
import type {BehaviorCaptchaService} from '../../src/captcha.js';
import type {EmailService} from '../../src/email.js';
import {provisionFirstAdmin} from '../../src/provision-admin.js';

const db = new Database();
const auth = new Auth(db);
const mail = {
  available: vi.fn().mockReturnValue(true),
  sendCode: vi.fn().mockResolvedValue(undefined),
};
const captcha = {
  getChallenge: vi.fn(),
  check: vi.fn().mockResolvedValue(true),
  isPassed: vi.fn().mockResolvedValue(true),
};
const identity = new IdentityService(
  db,
  mail as unknown as EmailService,
  auth,
  captcha as unknown as BehaviorCaptchaService,
);
const reply = () =>
  ({setCookie: vi.fn(), clearCookie: vi.fn()}) as unknown as FastifyReply;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const adminToken = 'integration-admin-session-token';
async function adminSession(userId: string) {
  await db.adminSession.create({
    data: {
      tokenHash: hash(adminToken),
      userId,
      expiresAt: new Date(Date.now() + 60000),
    },
  });
}
async function challenge(
  email = 'user@example.com',
  purpose: 'register' | 'reset' | 'admin' = 'register',
  password = 'a-strong-test-password',
) {
  const ip = '192.0.2.10';
  const captchaKey = `test-captcha-${randomUUID()}`;
  await identity.checkCaptcha({captchaKey, x: 20, y: 30}, ip);
  const result = await identity.requestCode(
    email,
    purpose,
    ip,
    password,
    captchaKey,
  );
  const code = mail.sendCode.mock.calls.at(-1)![1] as string;
  return {email, challengeId: result.challengeId, code};
}
beforeAll(() => db.$connect());
beforeEach(async () => {
  await db.emailChallenge.deleteMany();
  await db.captchaProof.deleteMany();
  await db.authAttempt.deleteMany();
  await db.userSession.deleteMany();
  await db.user.deleteMany();
  await db.adminSession.deleteMany();
  mail.sendCode.mockReset().mockResolvedValue(undefined);
  mail.available.mockReturnValue(true);
});
afterAll(() => db.$disconnect());

describe('Email identity and administrator boundaries', () => {
  it('requires an active email identity before granting Agent access', async () => {
    await expect(
      identity.requireUser({cookies: {}} as FastifyRequest),
    ).rejects.toThrow('请先登录账户后使用 AI 助手。');

    const user = await db.user.create({
      data: {email: 'assistant@example.com', verifiedAt: new Date()},
    });
    const token = 'verified-assistant-session-token';
    await db.userSession.create({
      data: {
        tokenHash: hash(token),
        userId: user.id,
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    await expect(
      identity.requireUser({cookies: {dsh_user: token}} as FastifyRequest),
    ).resolves.toEqual({id: user.id});

    await expect(
      identity.requireUser({
        cookies: {dsh_user: 'invalid-session'},
      } as FastifyRequest),
    ).rejects.toThrow('请先登录账户后使用 AI 助手。');
  });

  it('rejects public administrator login before server-side provisioning', async () => {
    await expect(
      identity.adminLogin(
        'admin@example.com',
        'a-strong-test-password',
        undefined,
        '192.0.2.10',
        reply(),
      ),
    ).rejects.toThrow('管理员尚未由服务器运维人员初始化');
  });
  it('provisions the first administrator once through the server-only service', async () => {
    const result = await provisionFirstAdmin(
      db,
      ' Root@Example.com ',
      'a-strong-test-password',
    );
    const user = await db.user.findUniqueOrThrow({
      where: {email: 'root@example.com'},
    });
    expect(user).toMatchObject({id: result.id, role: 'admin'});
    expect(user.passwordHash).toMatch(/^scrypt\$32768\$8\$3\$/);
    await expect(
      provisionFirstAdmin(db, 'second@example.com', 'a-strong-test-password'),
    ).rejects.toThrow('A site administrator already exists.');
    await expect(
      db.user.findUnique({where: {email: 'second@example.com'}}),
    ).resolves.toBeNull();
    await expect(
      db.auditLog.findFirst({where: {action: 'admin.server.provision'}}),
    ).resolves.toMatchObject({actorId: null, target: user.id});
  });
  it('registers verified users with a password, hashes OTPs and issues HttpOnly sessions', async () => {
    const input = await challenge();
    const stored = await db.emailChallenge.findUniqueOrThrow({
      where: {id: input.challengeId},
    });
    expect(stored.codeHash).not.toContain(input.code);
    expect(stored.codeHash).toHaveLength(64);
    const response = reply();
    const result = await identity.register(
      input,
      'a-strong-test-password',
      response,
    );
    expect(result.user).toMatchObject({email: input.email, role: 'user'});
    expect(response.setCookie).toHaveBeenCalledWith(
      'dsh_user',
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
        path: '/api',
        sameSite: 'strict',
      }),
    );
    expect(await db.adminSession.count()).toBe(0);
    const token = vi.mocked(response.setCookie).mock.calls[0]![1]!;
    expect(
      (await identity.session({cookies: {dsh_user: token}} as FastifyRequest))
        .user?.email,
    ).toBe(input.email);
    await expect(
      identity.register(input, 'another-strong-test-password', reply()),
    ).rejects.toThrow();
    expect(
      (await db.user.findUniqueOrThrow({where: {email: input.email}}))
        .passwordHash,
    ).toMatch(/^scrypt\$32768\$8\$3\$/);
    await expect(
      identity.login(input.email, 'wrong-test-password', '192.0.2.10', reply()),
    ).rejects.toThrow('邮箱或密码不正确');
    const legacySalt = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
    const legacyHash = scryptSync('a-strong-test-password', legacySalt, 64, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    await db.user.update({
      where: {email: input.email},
      data: {
        passwordHash: `scrypt$16384$8$1$${legacySalt.toString('hex')}$${legacyHash.toString('hex')}`,
      },
    });
    await expect(
      identity.login(
        input.email,
        'a-strong-test-password',
        '192.0.2.10',
        reply(),
      ),
    ).resolves.toMatchObject({user: {email: input.email, role: 'user'}});
    expect(
      (await db.user.findUniqueOrThrow({where: {email: input.email}}))
        .passwordHash,
    ).toMatch(/^scrypt\$32768\$8\$3\$/);
  });
  it('commits failed verification attempts and blocks the correct code after five failures', async () => {
    const input = await challenge();
    const wrong = input.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++)
      await expect(
        identity.consume({...input, code: wrong}, 'register'),
      ).rejects.toThrow();
    expect(
      (
        await db.emailChallenge.findUniqueOrThrow({
          where: {id: input.challengeId},
        })
      ).attempts,
    ).toBe(5);
    await expect(identity.consume(input, 'register')).rejects.toThrow();
  });
  it('rejects expired and wrong-purpose challenges', async () => {
    const input = await challenge();
    await expect(identity.consume(input, 'admin')).rejects.toThrow();
    await db.emailChallenge.update({
      where: {id: input.challengeId},
      data: {expiresAt: new Date(Date.now() - 1000)},
    });
    await expect(identity.consume(input, 'register')).rejects.toThrow();
  });
  it('serializes simultaneous OTP sends and simultaneous redemption', async () => {
    const sends = await Promise.allSettled([challenge(), challenge()]);
    expect(sends.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(mail.sendCode).toHaveBeenCalledTimes(1);
    const input = (
      sends.find(x => x.status === 'fulfilled') as PromiseFulfilledResult<
        Awaited<ReturnType<typeof challenge>>
      >
    ).value;
    const attempts = await Promise.allSettled([
      identity.consume(input, 'register'),
      identity.consume(input, 'register'),
    ]);
    expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
  });
  it('requires password and a purpose-bound admin OTP after role assignment', async () => {
    const user = (
      await identity.register(
        await challenge(),
        'a-strong-test-password',
        reply(),
      )
    ).user;
    await provisionFirstAdmin(db, user.email, 'a-strong-test-password');
    await expect(
      identity.adminLogin(
        user.email,
        'a-strong-test-password',
        undefined,
        '192.0.2.10',
        reply(),
      ),
    ).rejects.toThrow();
    const oneUseCaptcha = `admin-captcha-${randomUUID()}`;
    await identity.checkCaptcha(
      {captchaKey: oneUseCaptcha, x: 20, y: 30},
      '192.0.2.10',
    );
    await expect(
      identity.requestCode(
        user.email,
        'admin',
        '192.0.2.10',
        'incorrect-password',
        oneUseCaptcha,
      ),
    ).rejects.toThrow();
    await expect(
      db.captchaProof.findUniqueOrThrow({
        where: {keyHash: hash(oneUseCaptcha)},
      }),
    ).resolves.toMatchObject({consumedAt: expect.any(Date)});
    await expect(
      identity.requestCode(
        user.email,
        'admin',
        '192.0.2.10',
        'a-strong-test-password',
        oneUseCaptcha,
      ),
    ).rejects.toThrow('请先完成通用安全验证');
    await db.emailChallenge.updateMany({
      data: {createdAt: new Date(Date.now() - 61000)},
    });
    const input = await challenge(
      user.email,
      'admin',
      'a-strong-test-password',
    );
    await expect(
      identity.adminLogin(
        user.email,
        'incorrect-password',
        input,
        '192.0.2.10',
        reply(),
      ),
    ).rejects.toThrow();
    await expect(
      identity.adminLogin(
        user.email,
        'a-strong-test-password',
        input,
        '192.0.2.10',
        reply(),
      ),
    ).resolves.toEqual({authenticated: true});
    await expect(
      identity.adminLogin(
        user.email,
        'a-strong-test-password',
        input,
        '192.0.2.10',
        reply(),
      ),
    ).rejects.toThrow();
  });
  it('never permits ordinary users to request administrator OTPs or manage roles', async () => {
    const user = (
      await identity.register(
        await challenge(),
        'a-strong-test-password',
        reply(),
      )
    ).user;
    await expect(
      identity.requestCode(
        user.email,
        'admin',
        '192.0.2.1',
        'a-strong-test-password',
        `test-captcha-${randomUUID()}`,
      ),
    ).rejects.toThrow();
    await expect(
      identity.setRole(user.id, 'admin', 'ordinary-user-token', user.id),
    ).rejects.toThrow();
    expect((await db.user.findUniqueOrThrow({where: {id: user.id}})).role).toBe(
      'user',
    );
  });
  it('preserves the last administrator and rejects stale management sessions', async () => {
    const user = await db.user.create({
      data: {email: 'admin@example.com', role: 'admin', verifiedAt: new Date()},
    });
    await adminSession(user.id);
    await expect(
      identity.setRole(user.id, 'user', adminToken, user.id),
    ).rejects.toThrow('至少保留一位管理员');
    await expect(
      identity.setRole(user.id, 'admin', 'stale-token', null),
    ).rejects.toThrow();
  });
  it('invalidates the challenge if the email provider fails', async () => {
    mail.sendCode.mockRejectedValueOnce(new Error('provider failure'));
    const captchaKey = `test-captcha-${randomUUID()}`;
    await identity.checkCaptcha({captchaKey, x: 10, y: 20}, '192.0.2.2');
    await expect(
      identity.requestCode(
        'fail@example.com',
        'register',
        '192.0.2.2',
        undefined,
        captchaKey,
      ),
    ).rejects.toThrow();
    const row = await db.emailChallenge.findFirstOrThrow({
      where: {email: 'fail@example.com'},
    });
    expect(row.usedAt).not.toBeNull();
  });
  it('revokes ordinary sessions on logout', async () => {
    const response = reply();
    await identity.register(
      await challenge(),
      'a-strong-test-password',
      response,
    );
    const token = vi.mocked(response.setCookie).mock.calls[0]![1]!;
    const request = {cookies: {dsh_user: token}} as FastifyRequest;
    await identity.logout(request, reply());
    expect((await identity.session(request)).user).toBeNull();
  });

  it('binds a one-time captcha proof to the requesting IP', async () => {
    const ip = '192.0.2.10';
    const captchaKey = `test-captcha-${randomUUID()}`;
    await identity.checkCaptcha({captchaKey, x: 10, y: 20}, ip);
    await expect(
      identity.requestCode(
        'captcha@example.com',
        'register',
        '192.0.2.11',
        undefined,
        captchaKey,
      ),
    ).rejects.toThrow('请先完成通用安全验证');
    await identity.requestCode(
      'captcha@example.com',
      'register',
      ip,
      undefined,
      captchaKey,
    );
    await expect(
      identity.requestCode(
        'captcha@example.com',
        'register',
        ip,
        undefined,
        captchaKey,
      ),
    ).rejects.toThrow('请先完成通用安全验证');
  });

  it('removes expired captcha proofs when recording a successful challenge', async () => {
    await db.captchaProof.create({
      data: {
        keyHash: hash('expired-captcha-proof'),
        ipHash: hash('expired-captcha-ip'),
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    const captchaKey = `test-captcha-${randomUUID()}`;

    await expect(
      identity.checkCaptcha({captchaKey, x: 10, y: 20}, '192.0.2.5'),
    ).resolves.toEqual({passed: true});

    await expect(db.captchaProof.count()).resolves.toBe(1);
    await expect(
      db.captchaProof.findUnique({
        where: {keyHash: hash('expired-captcha-proof')},
      }),
    ).resolves.toBeNull();
  });

  it('resets a password with email verification and revokes existing sessions', async () => {
    const registration = await challenge('reset@example.com');
    const firstSession = reply();
    const user = (
      await identity.register(
        registration,
        'a-strong-test-password',
        firstSession,
      )
    ).user;
    const token = vi.mocked(firstSession.setCookie).mock.calls[0]![1]!;
    const reset = await challenge('reset@example.com', 'reset');
    await identity.resetPassword(reset, 'a-different-strong-password');
    await expect(
      identity.session({cookies: {dsh_user: token}} as FastifyRequest),
    ).resolves.toEqual({user: null});
    await expect(
      identity.login(
        'reset@example.com',
        'a-strong-test-password',
        '192.0.2.10',
        reply(),
      ),
    ).rejects.toThrow();
    await expect(
      identity.login(
        'reset@example.com',
        'a-different-strong-password',
        '192.0.2.10',
        reply(),
      ),
    ).resolves.toMatchObject({user: {id: user.id}});
  });
});
