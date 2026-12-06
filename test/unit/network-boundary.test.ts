import {describe, expect, it} from 'vitest';
import {isPrivateAddress} from '../../src/http.js';

describe('upstream address boundary', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.31.1.1',
    '192.168.0.1',
    '100.64.0.1',
    '198.18.0.1',
    '224.0.0.1',
    '240.0.0.1',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'febf::1',
    'ff02::1',
    '::ffff:127.0.0.1',
  ])('rejects internal or non-unicast destination %s', address => {
    expect(isPrivateAddress(address)).toBe(true);
  });
  it.each([
    '104.16.1.35',
    '172.15.1.1',
    '172.32.1.1',
    '100.63.1.1',
    '2606:4700:4700::1111',
  ])('accepts a public destination %s', address => {
    expect(isPrivateAddress(address)).toBe(false);
  });
});
