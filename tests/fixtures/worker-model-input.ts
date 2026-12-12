import { isHumanMessage, type BaseMessage } from '@langchain/core/messages';
/** Test-only role selection follows the bounded task envelope, not system prompt formatting. */
export function isSyntheticWorkerInput(messages:BaseMessage[]):boolean {
  try {
    const envelope=JSON.parse(messages.findLast(isHumanMessage)?.text??'{}') as Record<string,unknown>;
    return typeof envelope.task==='string' && !('instruction' in envelope);
  } catch { return false; }
}
