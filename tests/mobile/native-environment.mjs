import { isAbsolute, join } from 'node:path';

function directory(value, name) {
  if (!value) throw new Error(`Configure ${name} for native acceptance`);
  if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
  return value;
}
export function nativeConfiguration(env, platform = env.AI_NOTES_NATIVE_PLATFORM ?? 'android') {
  if (platform === 'android') {
    const sdk = directory(env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT, 'ANDROID_HOME');
    const device = env.AI_NOTES_ANDROID_SERIAL;
    if (!device || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(device)) throw new Error('Configure AI_NOTES_ANDROID_SERIAL explicitly');
    return { platform, sdk, device, adb: join(sdk, 'platform-tools/adb'), cli: join(sdk, 'cmdline-tools/latest/bin/android') };
  }
  if (platform !== 'ios') throw new Error('Unsupported native platform; choose android or ios');
  const tools = directory(env.AI_NOTES_NATIVE_TOOLS, 'AI_NOTES_NATIVE_TOOLS');
  const device = env.AI_NOTES_IOS_DEVICE;
  if (!device || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(device)) throw new Error('Configure AI_NOTES_IOS_DEVICE as an explicit simulator UUID');
  const inputPort = env.AI_NOTES_IOS_INPUT_PORT;
  if (!inputPort) throw new Error('Configure AI_NOTES_IOS_INPUT_PORT for the selected simulator');
  if (!/^\d+$/.test(inputPort) || Number(inputPort) < 1 || Number(inputPort) > 65535) throw new Error('Invalid local XCTest input port');
  const javaHome = directory(env.AI_NOTES_NATIVE_JAVA_HOME ?? env.JAVA_HOME, 'AI_NOTES_NATIVE_JAVA_HOME or JAVA_HOME');
  return { platform, tools, device, javaHome, maestro: join(tools, 'tools/maestro/maestro/bin/maestro'), inputTextURL: `http://127.0.0.1:${Number(inputPort)}/inputText` };
}
