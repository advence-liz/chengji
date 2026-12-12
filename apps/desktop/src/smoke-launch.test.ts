import { describe, expect, it } from 'vitest';
import { smokeAssertionTimeout, smokeStartupTimeout } from './smoke-launch.ts';

describe('packaged smoke assertion budget', () => {
  it('allows fifteen seconds for actual UI results under x64 emulation on arm64', () => {
    expect(smokeAssertionTimeout('x64', 'arm64')).toBe(15_000);
  });

  it.each([
    ['arm64', 'arm64'],
    ['x64', 'x64'],
    [undefined, 'arm64'],
    ['unexpected', 'arm64'],
  ])('keeps native and unspecified %s on %s at five seconds', (target, host) => {
    expect(smokeAssertionTimeout(target, host!)).toBe(5_000);
  });
});

describe('packaged smoke startup budget', () => {
  it('allows a bounded ninety seconds only for x64 emulation on arm64', () => {
    expect(smokeStartupTimeout('x64', 'arm64')).toBe(90_000);
  });

  it.each([
    ['arm64', 'arm64'],
    ['x64', 'x64'],
    [undefined, 'arm64'],
    ['unexpected', 'arm64'],
  ])('keeps native and unspecified %s on %s at thirty seconds', (target, host) => {
    expect(smokeStartupTimeout(target, host!)).toBe(30_000);
  });
});
