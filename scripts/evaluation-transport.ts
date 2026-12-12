export function evaluationTransport(fetcher: typeof fetch, maximum = 18) {
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 18) throw new Error('Invalid evaluation model-call budget');
  let requests = 0;
  const request: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    const official = url.protocol === 'https:' && url.hostname === 'api.deepseek.com' && (!url.port || url.port === '443') && /^\/(?:v1\/)?chat\/completions$/.test(url.pathname);
    if (url.username || url.password || url.hash || (!local && !official)) throw new Error('Unapproved evaluation destination');
    if (official) {
      if (requests >= maximum) throw new Error('Supplemental evaluation model-call budget reached');
      requests++;
    }
    return fetcher(input, { ...init, redirect: 'error' });
  };
  return { request, count: () => requests };
}
