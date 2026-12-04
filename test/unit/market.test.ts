import {describe, expect, it} from 'vitest';
import {parseMarketIndex} from '@deepseek-ai/dsh-plugin-market-index';
import {compatibility, normalizeIndex, normalizeNpm} from '../../src/market.js';
import {isPrivateAddress} from '../../src/http.js';

const index = {
  format: 1,
  title: 'Test fixture',
  plugins: [
    {
      name: 'dsh-test-fixture',
      versions: [
        {version: '1.0.0', publishTimestamp: 1795020576, source: {type: 'npm'}},
      ],
    },
  ],
};

describe('DSH import boundaries', () => {
  it('preserves real version and publication coordinates', () => {
    const result = normalizeIndex(index, 'https://example.com/index.json', 10);
    expect(result[0]?.versions[0]?.publishedAt).toBe(
      '2026-11-18T16:49:36.000Z',
    );
    expect(result[0]?.packageName).toBe('dsh-test-fixture');
  });
  it('rejects invalid versions before any publication', () => {
    expect(() =>
      normalizeIndex(
        {
          ...index,
          plugins: [
            {
              ...index.plugins[0],
              versions: [
                {version: '^1.0', publishTimestamp: 1, source: {type: 'npm'}},
              ],
            },
          ],
        },
        'https://example.com/index.json',
        10,
      ),
    ).toThrow();
  });
  it('converts real npm millisecond timestamps to integer export seconds', () => {
    const result = normalizeNpm(
      {
        name: 'dsh-test-fixture',
        time: {'1.0.0': '2026-11-18T16:49:36.367Z'},
        versions: {
          '1.0.0': {
            dsh: {bundle: {patch: './cordis.patch.yml'}},
            dist: {
              integrity: 'sha512-example',
              tarball: 'https://registry.npmjs.org/example.tgz',
            },
          },
        },
      },
      'https://registry.npmjs.org/dsh-test-fixture',
    );
    expect(result[0]?.versions[0]?.publishedAt).toBe(
      '2026-11-18T16:49:36.367Z',
    );
    expect(() =>
      parseMarketIndex(
        {
          format: 1,
          title: 'export',
          plugins: [
            {
              name: result[0]!.packageName,
              versions: result[0]!.versions.map(v => ({
                version: v.version,
                publishTimestamp: Math.floor(Date.parse(v.publishedAt) / 1000),
                source: v.installSource,
              })),
            },
          ],
        },
        'https://example.com/index.json',
      ),
    ).not.toThrow();
  });
  it('keeps unknown compatibility distinct from declared compatibility', () => {
    expect(compatibility(null)).toBe('unknown');
    expect(compatibility('>=0.2.2-rc.5 <0.3.0')).toBe('compatible');
    expect(compatibility('>=1.0.0')).toBe('incompatible');
  });
  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
  ])('blocks private or metadata address %s', value => {
    expect(isPrivateAddress(value)).toBe(true);
  });
});
