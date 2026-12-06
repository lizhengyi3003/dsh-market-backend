import {z} from 'zod';

export const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const password = z
  .string()
  .min(12)
  .max(128)
  .refine(value => Buffer.byteLength(value, 'utf8') <= 256)
  .refine(value => /\S/.test(value));
export const captchaKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
export const codeInput = z.strictObject({
  email,
  challengeId: z.uuid(),
  code: z.string().regex(/^\d{6}$/),
});
