import {randomBytes, scrypt, timingSafeEqual} from 'node:crypto';

const PASSWORD_N = 16384;
const PASSWORD_R = 8;
const PASSWORD_P = 1;
const PASSWORD_BYTES = 64;
const PASSWORD_MAXMEM = 64 * 1024 * 1024;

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

export async function hashUserPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derivePassword(password, salt);
  return `scrypt$${PASSWORD_N}$${PASSWORD_R}$${PASSWORD_P}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyUserPassword(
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
