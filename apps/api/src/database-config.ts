export function databaseConnectionOptions(input: string) {
  const invalid = () => new Error('Invalid PostgreSQL configuration; use a direct connection and supported TLS parameters');
  let url: URL;
  try { url = new URL(input); } catch { throw invalid(); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.pathname.length < 2 || url.hash) throw invalid();
  if (/-pooler(?:\.|$)/i.test(url.hostname)) throw new Error('A direct PostgreSQL connection is required for session-level migration and agent locks');
  const local = ['127.0.0.1', 'localhost', '[::1]', 'postgres'].includes(url.hostname);
  const keys = [...url.searchParams.keys()];
  if (new Set(keys).size !== keys.length || keys.some(key => !['sslmode', 'channel_binding'].includes(key))) throw invalid();
  const mode = url.searchParams.get('sslmode');
  if (mode && !['require', 'verify-full', ...(local ? ['disable'] : [])].includes(mode)) throw invalid();
  const binding = url.searchParams.get('channel_binding');
  if (binding && binding !== 'require') throw invalid();
  const tls = !local || mode === 'require' || mode === 'verify-full';
  url.search = '';
  return { connectionString: url.toString(), ...(tls ? { ssl: { rejectUnauthorized: true } } : {}), enableChannelBinding: binding === 'require' };
}
