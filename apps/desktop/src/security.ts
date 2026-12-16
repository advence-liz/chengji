import path from 'node:path';

export function desktopWorkerEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const provider = parent.AI_NOTES_MODEL_PROVIDER ?? 'anthropic';
  const enabled = parent.AI_NOTES_ENABLE_MODEL === '1';
  return {
    ELECTRON_RUN_AS_NODE: '1', AI_NOTES_ENABLE_MODEL: enabled ? '1' : '0',
    AI_NOTES_MODEL_PROVIDER: provider, AI_NOTES_MODEL: parent.AI_NOTES_MODEL,
    ...(enabled && provider === 'deepseek' ? { DEEPSEEK_API_KEY: parent.DEEPSEEK_API_KEY } : {}),
    ...(enabled && provider === 'anthropic' ? { AI_NOTES_ANTHROPIC_API_KEY: parent.AI_NOTES_ANTHROPIC_API_KEY } : {}),
    LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING_V2: 'false',
    OTEL_ENABLED: 'false', LANGSMITH_OTEL_ENABLED: 'false', LANGCHAIN_OTEL_ENABLED: 'false',
  };
}

export function desktopServiceUrl(input = 'http://127.0.0.1:4340'): string {
  const url = new URL(input);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw new Error('桌面服务地址必须是 HTTPS 根地址或本机调试地址，不允许凭证、路径或查询参数');
  return url.origin;
}

export function trustedRenderer(input: string, serviceOrigin?: string): boolean {
  try {
    const url = new URL(input);
    if (url.username || url.password) return false;
    if (url.protocol === 'app:' && url.host === 'notes') return true;
    if (serviceOrigin) return url.origin === desktopServiceUrl(serviceOrigin);
    return false;
  } catch { return false; }
}

export function assertRelativeFile(input: unknown): string {
  if (typeof input !== 'string' || !input || input.length > 1024 || input.includes('\0') || input.includes('\\') || path.posix.isAbsolute(input) || path.win32.isAbsolute(input)) throw new Error('请选择工作区内的相对文件路径');
  const parts = input.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /^\.(?:env(?:\..*)?|ssh|aws|git)$/i.test(part) || /\.(?:key|pem|p12|pfx)$/i.test(part))) throw new Error('路径越界或包含受保护文件');
  if (!/\.(?:md|txt|json)$/i.test(input)) throw new Error('当前只支持 Markdown、纯文本和 JSON 文件');
  return input;
}

export function parseFileProposal(input: unknown): { path: string; text: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('文件修改参数无效');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => !['path', 'text'].includes(key)) || typeof value.text !== 'string' || value.text.length > 2_000_000) throw new Error('文件修改内容无效或超过限制');
  return { path: assertRelativeFile(value.path), text: value.text };
}

export function parseAgentRequest(input: unknown): { path: string; instruction: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('AI 编辑参数无效');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => !['path', 'instruction'].includes(key)) || typeof value.instruction !== 'string' || !value.instruction.trim() || value.instruction.length > 20_000) throw new Error('请输入不超过 20000 字的编辑指令');
  return { path: assertRelativeFile(value.path), instruction: value.instruction };
}

export function parseDiscoveryRequest(input: unknown): { instruction: string; allowProposals: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('目录检索参数无效');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => !['instruction', 'allowProposals'].includes(key)) || typeof value.instruction !== 'string' || !value.instruction.trim() || value.instruction.length > 20_000 || value.allowProposals !== undefined && typeof value.allowProposals !== 'boolean') throw new Error('请输入不超过 20000 字的检索问题');
  return { instruction: value.instruction.trim(), allowProposals: value.allowProposals === true };
}

export function assertOperationId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) throw new Error('操作标识无效');
  return value;
}

export function resolveBundledAsset(root: string, encodedPath: string): string {
  const decoded = decodeURIComponent(encodedPath);
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').includes('..')) throw new Error('资源路径无效');
  const relative = decoded.replace(/^\/+/, '') || 'index.html';
  const resolved = path.resolve(root, relative);
  if (resolved !== root && !resolved.startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error('资源路径越界');
  return resolved;
}

export function displayMediaRequestAllowed(input: { securityOrigin: string; frameUrl: string | null; videoRequested: boolean; audioRequested: boolean; userGesture: boolean }, serviceOrigin?: string): boolean {
  if (!input.videoRequested || !input.userGesture || !input.frameUrl) return false;
  const trusted = (value: string) => {
    if (!trustedRenderer(value, serviceOrigin)) return false;
    if (!serviceOrigin) return true;
    try { return new URL(value).origin === desktopServiceUrl(serviceOrigin); } catch { return false; }
  };
  return trusted(input.securityOrigin) && trusted(input.frameUrl);
}

export function displayMediaStreams(request: { videoRequested: boolean; audioRequested: boolean }, source: unknown, platform = process.platform): { video?: unknown; audio?: 'loopback' } {
  if (!request.videoRequested) return {};
  if (!request.audioRequested || platform !== 'win32') return { video: source };
  return { video: source, audio: 'loopback' };
}
