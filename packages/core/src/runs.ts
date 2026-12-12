export type AgentRunStatus = 'queued' | 'running' | 'waiting_approval' | 'waiting_input' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type AgentPendingValue = { kind: 'approval'; toolCallId: string; tool: string; args: Record<string, unknown>; description: string } | { kind: 'clarification'; question: string };
export type AgentPending = { id: string; value: AgentPendingValue };
export type AgentResume = { pendingId: string; decision: 'approve' | 'reject' } | { pendingId: string; answer: string };
export type AgentRun = { id: string; requestId: string; conversationId: string; status: AgentRunStatus; pending: AgentPending | null; error: string | null; createdAt: string; updatedAt: string };
