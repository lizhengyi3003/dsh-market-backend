import {randomBytes, scrypt, timingSafeEqual} from 'node:crypto';

const PASSWORD_BYTES = 64;
const PASSWORD_MAXMEM = 64 * 1024 * 1024;
const LEGACY_PROFILE = {N: 16384, r: 8, p: 1};
const CURRENT_PROFILE = {N: 32768, r: 8, p: 3};
const PASSWORD_PROFILES = [LEGACY_PROFILE, CURRENT_PROFILE] as const;

type PasswordProfile = (typeof PASSWORD_PROFILES)[number];

function derivePassword(
  password: string,
  salt: Buffer,
  profile: PasswordProfile,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      PASSWORD_BYTES,
      {...profile, maxmem: PASSWORD_MAXMEM},
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

function parsePasswordHash(encoded: string | null) {
  const parts = encoded?.split('$') ?? [];
  const profile = PASSWORD_PROFILES.find(
    candidate =>
      parts[0] === 'scrypt' &&
      parts[1] === String(candidate.N) &&
      parts[2] === String(candidate.r) &&
      parts[3] === String(candidate.p),
  );
  if (
    !profile ||
    parts.length !== 6 ||
    !/^[a-f0-9]{32}$/.test(parts[4] || '') ||
    !/^[a-f0-9]{128}$/.test(parts[5] || '')
  )
    return null;
  return {parts, profile};
}

export async function hashUserPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derivePassword(password, salt, CURRENT_PROFILE);
  return `scrypt$${CURRENT_PROFILE.N}$${CURRENT_PROFILE.r}$${CURRENT_PROFILE.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function needsPasswordRehash(encoded: string | null): boolean {
  const parsed = parsePasswordHash(encoded);
  return Boolean(
    parsed &&
    (parsed.profile.N !== CURRENT_PROFILE.N ||
      parsed.profile.r !== CURRENT_PROFILE.r ||
      parsed.profile.p !== CURRENT_PROFILE.p),
  );
}

export async function verifyUserPassword(
  password: string,
  encoded: string | null,
): Promise<boolean> {
  const parsed = parsePasswordHash(encoded);
  const salt = parsed ? Buffer.from(parsed.parts[4]!, 'hex') : Buffer.alloc(16);
  const expected = parsed
    ? Buffer.from(parsed.parts[5]!, 'hex')
    : Buffer.alloc(PASSWORD_BYTES);
  const actual = await derivePassword(
    password,
    salt,
    parsed?.profile ?? CURRENT_PROFILE,
  );
  return Boolean(parsed && timingSafeEqual(actual, expected));
}
