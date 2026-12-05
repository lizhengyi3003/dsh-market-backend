import {createHash} from 'node:crypto';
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
import type {EmailService} from '../../src/email.js';
import {config} from '../../src/config.js';

const db = new Database();
const auth = new Auth(db);
const mail = {
  available: vi.fn().mockReturnValue(true),
  sendCode: vi.fn().mockResolvedValue(undefined),
};
const identity = new IdentityService(db, mail as unknown as EmailService, auth);
const reply = () =>
  ({setCookie: vi.fn(), clearCookie: vi.fn()}) as unknown as FastifyReply;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const adminToken = 'integration-admin-session-token';
async function adminSession() {
  await db.adminSession.create({
    data: {
      tokenHash: hash(adminToken),
      expiresAt: new Date(Date.now() + 60000),
    },
  });
}
async function challenge(
  email = 'user@example.com',
  purpose: 'user' | 'admin' = 'user',
) {
  const result = await identity.requestCode(
    email,
    purpose,
    '192.0.2.10',
    config.ADMIN_PASSWORD,
  );
  const code = mail.sendCode.mock.calls.at(-1)![1] as string;
  return {email, challengeId: result.challengeId, code};
}
beforeAll(() => db.$connect());
beforeEach(async () => {
  await db.emailChallenge.deleteMany();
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

  it('keeps existing password login available until a verified administrator is assigned', async () => {
    await expect(
      identity.adminLogin(config.ADMIN_PASSWORD, undefined, reply()),
    ).resolves.toEqual({authenticated: true});
    await expect(
      identity.adminLogin('incorrect-password', undefined, reply()),
    ).rejects.toThrow();
  });
  it('creates only ordinary verified users, hashes OTPs and issues HttpOnly sessions', async () => {
    const input = await challenge();
    const stored = await db.emailChallenge.findUniqueOrThrow({
      where: {id: input.challengeId},
    });
    expect(stored.codeHash).not.toContain(input.code);
    expect(stored.codeHash).toHaveLength(64);
    const response = reply();
    const result = await identity.login(input, response);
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
    await expect(identity.login(input, reply())).rejects.toThrow();
  });
  it('commits failed attempts and blocks the correct code after five failures', async () => {
    const input = await challenge();
    const wrong = input.code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++)
      await expect(
        identity.consume({...input, code: wrong}, 'user'),
      ).rejects.toThrow();
    expect(
      (
        await db.emailChallenge.findUniqueOrThrow({
          where: {id: input.challengeId},
        })
      ).attempts,
    ).toBe(5);
    await expect(identity.consume(input, 'user')).rejects.toThrow();
  });
  it('rejects expired and wrong-purpose challenges', async () => {
    const input = await challenge();
    await expect(identity.consume(input, 'admin')).rejects.toThrow();
    await db.emailChallenge.update({
      where: {id: input.challengeId},
      data: {expiresAt: new Date(Date.now() - 1000)},
    });
    await expect(identity.consume(input, 'user')).rejects.toThrow();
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
      identity.consume(input, 'user'),
      identity.consume(input, 'user'),
    ]);
    expect(attempts.filter(x => x.status === 'fulfilled')).toHaveLength(1);
  });
  it('requires password and a purpose-bound admin OTP after role assignment', async () => {
    const user = (await identity.login(await challenge(), reply())).user;
    await adminSession();
    await identity.setRole(user.id, 'admin', adminToken);
    expect(await db.adminSession.count()).toBe(0);
    await expect(
      identity.adminLogin(config.ADMIN_PASSWORD, undefined, reply()),
    ).rejects.toThrow();
    await db.emailChallenge.updateMany({
      data: {createdAt: new Date(Date.now() - 61000)},
    });
    const input = await challenge(user.email, 'admin');
    await expect(
      identity.adminLogin('incorrect-password', input, reply()),
    ).rejects.toThrow();
    await expect(
      identity.adminLogin(config.ADMIN_PASSWORD, input, reply()),
    ).resolves.toEqual({authenticated: true});
    await expect(
      identity.adminLogin(config.ADMIN_PASSWORD, input, reply()),
    ).rejects.toThrow();
  });
  it('never permits ordinary users to request administrator OTPs or manage roles', async () => {
    const user = (await identity.login(await challenge(), reply())).user;
    await expect(
      identity.requestCode(
        user.email,
        'admin',
        '192.0.2.1',
        config.ADMIN_PASSWORD,
      ),
    ).rejects.toThrow();
    await expect(
      identity.setRole(user.id, 'admin', 'ordinary-user-token'),
    ).rejects.toThrow();
    expect((await db.user.findUniqueOrThrow({where: {id: user.id}})).role).toBe(
      'user',
    );
  });
  it('preserves the last administrator and rejects stale management sessions', async () => {
    const user = await db.user.create({
      data: {email: 'admin@example.com', role: 'admin', verifiedAt: new Date()},
    });
    await adminSession();
    await expect(identity.setRole(user.id, 'user', adminToken)).rejects.toThrow(
      '至少保留一位管理员',
    );
    await expect(
      identity.setRole(user.id, 'admin', 'stale-token'),
    ).rejects.toThrow();
  });
  it('invalidates the challenge if the email provider fails', async () => {
    mail.sendCode.mockRejectedValueOnce(new Error('provider failure'));
    await expect(
      identity.requestCode('fail@example.com', 'user', '192.0.2.2'),
    ).rejects.toThrow();
    const row = await db.emailChallenge.findFirstOrThrow({
      where: {email: 'fail@example.com'},
    });
    expect(row.usedAt).not.toBeNull();
  });
  it('revokes ordinary sessions on logout', async () => {
    const response = reply();
    await identity.login(await challenge(), response);
    const token = vi.mocked(response.setCookie).mock.calls[0]![1]!;
    const request = {cookies: {dsh_user: token}} as FastifyRequest;
    await identity.logout(request, reply());
    expect((await identity.session(request)).user).toBeNull();
  });
});
