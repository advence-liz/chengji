import { expect, it, vi } from 'vitest';
import { evaluationTransport } from '../scripts/evaluation-transport.ts';

it('counts actual official requests, leaves loopback API calls uncharged, and refuses excess before dispatch', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  const transport = evaluationTransport(fetcher, 2);
  await transport.request('http://127.0.0.1:45837/api/notes');
  expect(transport.count()).toBe(0);
  await transport.request('https://api.deepseek.com/chat/completions', { method: 'POST' });
  await transport.request(new Request('https://api.deepseek.com/chat/completions', { method: 'POST' }));
  expect(transport.count()).toBe(2);
  await expect(transport.request('https://api.deepseek.com/chat/completions')).rejects.toThrow('model-call budget');
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls[1][1]?.redirect).toBe('error');
});

it.each(['https://example.test/collect', 'http://api.deepseek.com/chat/completions'])('rejects unapproved destinations before dispatch: %s', async url => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  await expect(evaluationTransport(fetcher).request(url)).rejects.toThrow('destination');
  expect(fetcher).not.toHaveBeenCalled();
});
