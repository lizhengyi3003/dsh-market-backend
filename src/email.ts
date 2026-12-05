import {Injectable, ServiceUnavailableException} from '@nestjs/common';
import {config} from './config.js';

@Injectable()
export class EmailService {
  available() {
    return Boolean(config.SENDPULSE_API_KEY && config.SENDPULSE_FROM_EMAIL);
  }

  async sendCode(
    email: string,
    code: string,
    purpose: 'register' | 'reset' | 'admin',
  ) {
    if (!this.available())
      throw new ServiceUnavailableException('邮件服务尚未配置。');
    const action =
      purpose === 'admin'
        ? '管理员登录'
        : purpose === 'reset'
          ? '重置密码'
          : '注册账户';
    const text = `你的 ${action}验证码是 ${code}，10 分钟内有效，仅可使用一次。\n如果不是你本人操作，请忽略此邮件。\n飞船 DSH 插件市场 · ${config.PUBLIC_URL}`;
    try {
      const response = await fetch('https://api.sendpulse.com/smtp/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.SENDPULSE_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: {
            subject: `[DSH Market] ${action}验证码`,
            text,
            html: Buffer.from(
              `<div style="font-family:Arial,sans-serif;color:#233b36;max-width:480px;margin:32px auto"><p>飞船 DSH 插件市场</p><h2>${action}验证码</h2><p style="font-size:32px;letter-spacing:8px;color:#20745d">${code}</p><p>10 分钟内有效，仅可使用一次。请勿转发或分享。</p><p style="color:#7c8c83">如果不是你本人操作，请忽略此邮件。</p></div>`,
            ).toString('base64'),
            from: {
              email: config.SENDPULSE_FROM_EMAIL,
              name: config.SENDPULSE_FROM_NAME,
            },
            to: [{email}],
          },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      const body = (await response.json()) as {result?: boolean};
      if (!response.ok || body.result !== true)
        throw new Error('Email provider rejected the request.');
    } catch {
      throw new ServiceUnavailableException('验证码暂时无法发送，请稍后重试。');
    }
  }
}
