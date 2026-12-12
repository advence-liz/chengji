import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeConfiguration } from './native-environment.mjs';

test('native acceptance never silently selects a previous machine SDK or retained device', () => {
  assert.throws(() => nativeConfiguration({}, 'android'), /ANDROID_HOME/);
  assert.throws(() => nativeConfiguration({ ANDROID_HOME: '/opt/android' }, 'android'), /AI_NOTES_ANDROID_SERIAL/);
  assert.throws(() => nativeConfiguration({}, 'ios'), /AI_NOTES_NATIVE_TOOLS/);
  assert.throws(() => nativeConfiguration({}, 'other'), /platform/);
});
test('Android tools and serial are explicitly scoped to the chosen device', () => {
  const config = nativeConfiguration({ ANDROID_HOME: '/opt/android', AI_NOTES_ANDROID_SERIAL: 'emulator-5558' });
  assert.equal(config.sdk, '/opt/android');
  assert.equal(config.device, 'emulator-5558');
  assert.equal(config.adb, '/opt/android/platform-tools/adb');
  assert.throws(() => nativeConfiguration({ ANDROID_HOME: 'relative/sdk', AI_NOTES_ANDROID_SERIAL: 'emulator-5558' }), /absolute/);
});
test('iOS XCTest input is explicit and restricted to a local port', () => {
  const env = { AI_NOTES_NATIVE_TOOLS: '/opt/native', AI_NOTES_IOS_DEVICE: 'F81F41A4-75EE-4B9A-8183-855DA7F4ED84', AI_NOTES_IOS_INPUT_PORT: '22088', JAVA_HOME: '/opt/java' };
  const config = nativeConfiguration(env, 'ios');
  assert.equal(config.device, env.AI_NOTES_IOS_DEVICE);
  assert.equal(config.inputTextURL, 'http://127.0.0.1:22088/inputText');
  assert.equal(config.javaHome, '/opt/java');
  assert.throws(() => nativeConfiguration({ ...env, AI_NOTES_IOS_INPUT_PORT: undefined }, 'ios'), /AI_NOTES_IOS_INPUT_PORT/);
  for (const port of ['0', '65536', 'https://remote.test', '-1', '1.5']) assert.throws(() => nativeConfiguration({ ...env, AI_NOTES_IOS_INPUT_PORT: port }, 'ios'), /port/);
  assert.throws(() => nativeConfiguration({ ...env, AI_NOTES_IOS_DEVICE: 'booted' }, 'ios'), /UUID/);
});
