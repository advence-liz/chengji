import { describe, expect, it } from 'vitest';
import { assertOperationId, desktopServiceUrl, desktopWorkerEnvironment, displayMediaRequestAllowed, displayMediaStreams, parseAgentRequest, parseFileProposal, resolveBundledAsset, trustedRenderer } from './security.ts';

describe('desktop trust boundary', () => {
  it('passes only the chosen provider credential into the isolated worker and disables all tracing', () => {
    const parent = { AI_NOTES_ENABLE_MODEL: '1', AI_NOTES_MODEL_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'synthetic-deepseek', AI_NOTES_ANTHROPIC_API_KEY: 'synthetic-anthropic', ANTHROPIC_API_KEY: 'ambient-not-authorized', LANGSMITH_TRACING: 'true', LANGSMITH_API_KEY: 'ambient-tracer' };
    const env = desktopWorkerEnvironment(parent);
    expect(env.AI_NOTES_MODEL_PROVIDER).toBe('deepseek');
    expect(env.DEEPSEEK_API_KEY).toBe('synthetic-deepseek');
    expect(env.AI_NOTES_ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.LANGSMITH_API_KEY).toBeUndefined();
    expect(env.LANGSMITH_TRACING).toBe('false');
    expect(env.OTEL_ENABLED).toBe('false');
    expect(parent.LANGSMITH_TRACING).toBe('true');
    expect(desktopWorkerEnvironment({ ...parent, AI_NOTES_ENABLE_MODEL: '0' }).DEEPSEEK_API_KEY).toBeUndefined();
  });
  it('accepts an explicitly configured HTTPS service or local debug origin but rejects credentials and remote HTTP', () => {
    expect(desktopServiceUrl()).toBe('http://127.0.0.1:4340');
    expect(desktopServiceUrl('https://notes.example.test/')).toBe('https://notes.example.test');
    expect(desktopServiceUrl('http://127.0.0.1:4340')).toBe('http://127.0.0.1:4340');
    for (const input of ['http://notes.example.test', 'https://user:secret@notes.example.test', 'https://notes.example.test/a', 'https://notes.example.test?token=x', 'file:///tmp/a', 'https://notes.example.test/#x']) expect(() => desktopServiceUrl(input)).toThrow();
  });
  it('only trusts exact loopback service origins and the built-in local tool origin', () => {
    expect(trustedRenderer('https://notes.example.test/','https://notes.example.test')).toBe(true);
    expect(trustedRenderer('https://notes.example.test.evil.test/','https://notes.example.test')).toBe(false);
    expect(trustedRenderer('http://127.0.0.1:4340/','http://127.0.0.1:4340')).toBe(true);
    expect(trustedRenderer('http://127.0.0.1:4317/')).toBe(false);
    expect(trustedRenderer('http://127.0.0.1:4317.evil.test/')).toBe(false);
    expect(trustedRenderer('http://127.0.0.1:4317@evil.test/')).toBe(false);
    expect(trustedRenderer('http://127.0.0.1:4318/')).toBe(false);
    expect(trustedRenderer('http://127.0.0.1:4318.evil.test/')).toBe(false);
    expect(trustedRenderer('http://localhost:4318/')).toBe(false);
    expect(trustedRenderer('https://example.com/')).toBe(false);
    expect(trustedRenderer('app://notes/index.html')).toBe(true);
    expect(trustedRenderer('app://other/index.html')).toBe(false);
    expect(trustedRenderer('http://127.0.0.1:4318/')).toBe(false);
  });
  it('does not retain old loopback trust when a different service is configured', () => {
    for (const origin of ['https://notes.example.test', 'http://127.0.0.1:4340']) {
      expect(trustedRenderer('http://127.0.0.1:4317/', origin)).toBe(false);
      expect(trustedRenderer('http://127.0.0.1:4318/', origin)).toBe(false);
      expect(trustedRenderer('app://notes/__desktop/local-files.html', origin)).toBe(true);
    }
  });
  it('rejects file paths that could bypass an authorized workspace', () => {
    for (const path of ['../secret.txt', '/etc/passwd', 'C:\\private\\file.md', 'folder\\..\\secret.md', '.env', 'private.key']) {
      expect(() => parseFileProposal({ path, text: 'new' })).toThrow();
    }
    expect(parseFileProposal({ path: '旅行/计划.md', text: '周五出发' })).toEqual({ path: '旅行/计划.md', text: '周五出发' });
    expect(() => parseFileProposal({ path: 'note.md', text: 'x'.repeat(2_000_001) })).toThrow();
    expect(() => parseFileProposal({ path: 'note.md', text: 'x', root: '/' })).toThrow();
  });
  it('only accepts a bounded instruction and workspace-relative path for local AI', () => {
    expect(parseAgentRequest({ path: 'plan.md', instruction: '完善行程' })).toEqual({ path: 'plan.md', instruction: '完善行程' });
    for (const input of [{ path: '../secret.md', instruction: 'edit' }, { path: 'plan.md', instruction: ' ' }, { path: 'plan.md', instruction: 'x'.repeat(20_001) }, { path: 'plan.md', instruction: 'edit', apiKey: 'no' }]) expect(() => parseAgentRequest(input)).toThrow();
  });
  it('only accepts opaque operation identifiers', () => {
    expect(assertOperationId('239ab410-2222-4444-8888-aabbccddeeff')).toBe('239ab410-2222-4444-8888-aabbccddeeff');
    expect(() => assertOperationId('../operation')).toThrow();
  });
  it('allows display media only for trusted renderer user gestures requesting video', () => {
    const base = { securityOrigin: 'app://notes', frameUrl: 'app://notes/', videoRequested: true, audioRequested: true, userGesture: true };
    expect(displayMediaRequestAllowed(base)).toBe(true);
    expect(displayMediaRequestAllowed({ ...base, userGesture: false })).toBe(false);
    expect(displayMediaRequestAllowed({ ...base, videoRequested: false })).toBe(false);
    expect(displayMediaRequestAllowed({ ...base, frameUrl: 'https://untrusted.example/' })).toBe(false);
    expect(displayMediaRequestAllowed({ ...base, frameUrl: null })).toBe(false);
    expect(displayMediaRequestAllowed(base, 'https://notes.example.test')).toBe(false);
    expect(displayMediaRequestAllowed({ securityOrigin: 'https://notes.example.test', frameUrl: 'https://notes.example.test/', videoRequested: true, audioRequested: true, userGesture: true }, 'https://notes.example.test')).toBe(true);
  });
  it('captures system audio loopback only on Windows and otherwise grants video without fabricated audio', () => {
    const source = { id: 'screen:1' };
    expect(displayMediaStreams({ videoRequested: true, audioRequested: true }, source, 'win32')).toEqual({ video: source, audio: 'loopback' });
    expect(displayMediaStreams({ videoRequested: true, audioRequested: true }, source, 'darwin')).toEqual({ video: source });
    expect(displayMediaStreams({ videoRequested: true, audioRequested: true }, source, 'linux')).toEqual({ video: source });
    expect(displayMediaStreams({ videoRequested: true, audioRequested: false }, source, 'win32')).toEqual({ video: source });
    expect(displayMediaStreams({ videoRequested: false, audioRequested: true }, source, 'win32')).toEqual({});
  });
  it('keeps packaged assets inside the built web directory', () => {
    expect(resolveBundledAsset('/tmp/web/dist', '/')).toBe('/tmp/web/dist/index.html');
    expect(resolveBundledAsset('/tmp/web/dist', '/assets/main.js')).toBe('/tmp/web/dist/assets/main.js');
    for (const path of ['/%2e%2e/private', '/..%2fprivate', '/%5c..%5cprivate', '/a%00.js']) {
      expect(() => resolveBundledAsset('/tmp/web/dist', path)).toThrow();
    }
  });
});
