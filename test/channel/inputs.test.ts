import { describe, expect, it } from 'vitest';
import { parseAuth, parseEncrypt } from '../../src/channel/inputs.js';

describe('parseEncrypt', () => {
  it('is true unless it is false', () => {
    for (const value of ['', ' ', 'true', ' TRUE ']) expect(parseEncrypt(value)).toBe(true);
    for (const value of ['false', ' False ']) expect(parseEncrypt(value)).toBe(false);
  });

  it('rejects anything else', () => {
    for (const value of ['yes', '0', 'tls']) {
      expect(() => parseEncrypt(value)).toThrow(`Input encrypt must be true or false, not "${value}".`);
    }
  });
});

describe('parseAuth', () => {
  it('accepts auto, oidc, key and none', () => {
    expect(parseAuth(' auto ')).toBe('auto');
    expect(parseAuth('oidc')).toBe('oidc');
    expect(parseAuth('key')).toBe('key');
    expect(parseAuth('none')).toBe('none');
  });

  it('rejects anything else, and the names that auth had before', () => {
    for (const value of ['password', 'required', 'oidc:required', 'oidc:optional']) {
      expect(() => parseAuth(value)).toThrow(`Input auth must be auto, oidc, key or none, not "${value}".`);
    }
  });
});
