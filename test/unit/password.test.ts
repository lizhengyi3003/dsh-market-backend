import {randomBytes, scryptSync} from 'node:crypto';
import {describe, expect, it} from 'vitest';
import {
  hashUserPassword,
  needsPasswordRehash,
  verifyUserPassword,
} from '../../src/password.js';

describe('password hashing profiles', () => {
  it('uses the current memory-hard profile for new passwords', async () => {
    const encoded = await hashUserPassword('a long example password');
    expect(encoded).toMatch(/^scrypt\$32768\$8\$3\$/);
    await expect(
      verifyUserPassword('a long example password', encoded),
    ).resolves.toBe(true);
    await expect(
      verifyUserPassword('incorrect password', encoded),
    ).resolves.toBe(false);
    expect(needsPasswordRehash(encoded)).toBe(false);
  });

  it('accepts the previous profile and flags it for upgrade after login', async () => {
    const password = 'legacy example password';
    const salt = randomBytes(16);
    const key = scryptSync(password, salt, 64, {
      N: 16384,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const encoded = `scrypt$16384$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
    await expect(verifyUserPassword(password, encoded)).resolves.toBe(true);
    expect(needsPasswordRehash(encoded)).toBe(true);
  });

  it('refuses unrecognized attacker-controlled work factors', async () => {
    const encoded =
      'scrypt$1048576$8$1$' + '0'.repeat(32) + '$' + '0'.repeat(128);
    await expect(verifyUserPassword('password', encoded)).resolves.toBe(false);
    expect(needsPasswordRehash(encoded)).toBe(false);
  });
});
