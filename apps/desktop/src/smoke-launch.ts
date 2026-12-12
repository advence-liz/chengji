export function smokeAssertionTimeout(targetArchitecture: string | undefined, hostArchitecture: string): number {
  return targetArchitecture === 'x64' && hostArchitecture === 'arm64' ? 15_000 : 5_000;
}

export function smokeStartupTimeout(targetArchitecture: string | undefined, hostArchitecture: string): number {
  return targetArchitecture === 'x64' && hostArchitecture === 'arm64' ? 90_000 : 30_000;
}
