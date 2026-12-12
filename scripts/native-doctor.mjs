import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import { nativeConfiguration } from '../tests/mobile/native-environment.mjs';

const args = process.argv.slice(2);
const exec = promisify(execFile);
const checks = [];
async function check(id, run) {
  try { await run(); checks.push({ id, available: true }); }
  catch { checks.push({ id, available: false }); }
}
try {
  if (args.length && !(args.length === 2 && args[0] === '--platform')) throw new Error('Usage: pnpm native:doctor [--platform android|ios]');
  const config = nativeConfiguration(process.env, args[1]);
  if (config.platform === 'android') {
    await check('adb-installed', () => access(config.adb));
    await check('android-ui-driver-installed', () => access(config.cli));
    await check('chosen-device-online', async () => {
      const { stdout } = await exec(config.adb, ['devices'], { timeout: 10_000 });
      if (!stdout.split('\n').some(line => line.split(/\s+/)[0] === config.device && line.split(/\s+/)[1] === 'device')) throw new Error('Device unavailable');
    });
  } else {
    await check('maestro-installed', () => access(config.maestro));
    await check('java-installed', () => access(`${config.javaHome}/bin/java`));
    await check('chosen-simulator-booted', async () => {
      const { stdout } = await exec('xcrun', ['simctl', 'list', 'devices', 'available', '--json'], { timeout: 10_000 });
      if (!Object.values(JSON.parse(stdout).devices).flat().some(device => device.udid === config.device && device.state === 'Booted')) throw new Error('Simulator unavailable');
    });
    await check('local-xctest-listener', async () => { await fetch(config.inputTextURL, { signal: AbortSignal.timeout(3000) }); });
  }
  const ready = checks.every(check => check.available);
  console.log(JSON.stringify({ platform: config.platform, device: config.device, prerequisitesReady: ready, acceptancePassed: false, checks, ...(config.platform === 'ios' ? { operatorRequirement: 'Confirm the explicitly configured XCTest port belongs to the chosen simulator before UI input' } : {}) }, null, 2));
  process.exitCode = ready ? 0 : 1;
} catch (error) {
  console.log(JSON.stringify({ prerequisitesReady: false, acceptancePassed: false, error: error.message }, null, 2));
  process.exitCode = 1;
}
