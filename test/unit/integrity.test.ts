import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
  CacheService,
  resumeDecision,
  verifyIntegrity,
} from '../../src/cache.js';

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, {recursive: true, force: true});
});
describe('artifact acceptance', () => {
  it('rejects traversal and malformed artifact IDs before file access', () => {
    for (const id of [
      '../config',
      '..\\config',
      '/etc/passwd',
      'bad-id',
      'a/b',
    ])
      expect(() => CacheService.prototype.path(id)).toThrow('缓存标识无效');
  });
  it('rejects tampering against the source digest and accepts exact bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-integrity-'));
    folders.push(dir);
    const file = join(dir, 'package.tgz');
    const original = Buffer.from('fixed upstream artifact');
    const expected =
      'sha512-' + createHash('sha512').update(original).digest('base64');
    await writeFile(file, original);
    await expect(verifyIntegrity(file, expected)).resolves.toBe(expected);
    await writeFile(file, Buffer.from('tampered artifact'));
    await expect(verifyIntegrity(file, expected)).rejects.toThrow('哈希');
  });
  it('never treats a complete 200 response as a resumed segment', () => {
    expect(resumeDecision(200, null, 512)).toBe('restart');
    expect(resumeDecision(206, 'bytes 512-1023/1024', 512)).toBe('append');
    expect(resumeDecision(206, 'bytes 0-1023/1024', 512)).toBe('restart');
  });
});
