import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {EmailService} from '../../src/email.js';
import {config} from '../../src/config.js';
const original = {
  key: config.SENDPULSE_API_KEY,
  sender: config.SENDPULSE_FROM_EMAIL,
};
beforeEach(() => {
  config.SENDPULSE_API_KEY = 'dummy-sendpulse-unit-key';
  config.SENDPULSE_FROM_EMAIL = 'dsh-market@example.com';
});
afterEach(() => {
  config.SENDPULSE_API_KEY = original.key;
  config.SENDPULSE_FROM_EMAIL = original.sender;
  vi.unstubAllGlobals();
});
describe('SendPulse transaction mail', () => {
  it('uses a fixed authenticated endpoint, service-specific sender and encoded HTML', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({result: true})));
    vi.stubGlobal('fetch', fetch);
    await new EmailService().sendCode('user@example.com', '012345', 'register');
    const [url, request] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.sendpulse.com/smtp/emails');
    expect(request.redirect).toBe('error');
    const {email} = JSON.parse(request.body);
    expect(email.from.email).toBe('dsh-market@example.com');
    expect(email.subject).toMatch(/^\[DSH Market\]/);
    expect(Buffer.from(email.html, 'base64').toString('utf8')).toContain(
      '012345',
    );
  });
  it('treats a provider result:false as failure without exposing its body or key', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({result: false, error: config.SENDPULSE_API_KEY}),
          ),
        ),
    );
    await expect(
      new EmailService().sendCode('user@example.com', '012345', 'admin'),
    ).rejects.toThrow('验证码暂时无法发送');
  });
});
