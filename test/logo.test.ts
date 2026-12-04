import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('logo', () => {
  it('matches what scripts/logo.ts draws', () => {
    expect(() => execFileSync(process.execPath, ['scripts/logo.ts', '--check'], { stdio: 'pipe' })).not.toThrow();
  });
});
