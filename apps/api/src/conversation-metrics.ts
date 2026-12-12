import { channel } from 'node:diagnostics_channel';

const metrics = channel('ai-notes.conversation.stage');
export async function measureConversationStage<T>(stage: 'claim' | 'execute' | 'commit', work: () => Promise<T>): Promise<T> {
  if (!metrics.hasSubscribers) return work();
  const start = performance.now();
  let outcome: 'ok' | 'error' = 'error';
  try {
    const result = await work();
    outcome = 'ok';
    return result;
  } finally {
    metrics.publish({ stage, outcome, milliseconds: performance.now() - start });
  }
}
