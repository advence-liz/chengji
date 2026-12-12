import { DomainError } from '../../core/src/index.ts';

export async function createPrivateModel(config?: { provider: 'anthropic' | 'deepseek'; model: string; maxOutputTokens?: number }) {
  const provider = config?.provider ?? process.env.AI_NOTES_MODEL_PROVIDER ?? 'anthropic';
  if (provider !== 'anthropic' && provider !== 'deepseek') throw new DomainError('MODEL_NOT_CONFIGURED', '不支持的模型服务商', 503);
  const apiKey = provider === 'deepseek' ? process.env.DEEPSEEK_API_KEY : process.env.AI_NOTES_ANTHROPIC_API_KEY;
  if (process.env.AI_NOTES_ENABLE_MODEL !== '1' || !apiKey?.trim()) {
    throw new DomainError('MODEL_DISABLED', 'AI 尚未启用：请在运行环境中显式配置私人项目模型开关与专属凭证', 503);
  }
  if (provider === 'deepseek') {
    if (process.env.OPENAI_CUSTOM_HEADERS?.trim()) throw new DomainError('MODEL_NOT_CONFIGURED', '检测到环境中的自定义模型请求头；请在移除该变量的独立进程中运行私人项目', 503);
    const { ChatOpenAI } = await import('@langchain/openai');
    return new ChatOpenAI({
      apiKey,
      model: config?.model ?? (process.env.AI_NOTES_MODEL?.trim() || 'deepseek-flash'),
      useResponsesApi: false,
      modelKwargs: { thinking: { type: 'disabled' } },
      configuration: { baseURL: 'https://api.deepseek.com', organization: null, project: null, adminAPIKey: null, timeout: 55_000, logLevel: 'off' },
      maxTokens: config?.maxOutputTokens ?? 8192,
      maxRetries: 0,
    });
  }
  if (process.env.ANTHROPIC_CUSTOM_HEADERS?.trim()) throw new DomainError('MODEL_NOT_CONFIGURED', '检测到环境中的自定义模型请求头；请在移除该变量的独立进程中运行私人项目', 503);
  const { ChatAnthropic } = await import('@langchain/anthropic');
  return new ChatAnthropic({
    apiKey,
    model: config?.model ?? process.env.AI_NOTES_MODEL ?? 'claude-opus-5-5',
    anthropicApiUrl: 'https://api.anthropic.com',
    clientOptions: { baseURL: 'https://api.anthropic.com', authToken: null, timeout: 55_000 },
    maxTokens: config?.maxOutputTokens ?? 8192,
    maxRetries: 0,
  });
}
