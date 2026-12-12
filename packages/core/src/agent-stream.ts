import { z } from 'zod';
import { workerExecutionSchema } from './tasks.ts';
const identity={role:z.enum(['master','worker']),workerId:z.string().uuid().optional()};
const safeId=z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const toolIdentity={...identity,toolCallId:safeId,toolName:z.string().regex(/^[a-z][a-z0-9_]{0,79}$/),errorCode:z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/).optional()};
const requiresWorkerId=(value:{role:'master'|'worker';workerId?:string})=>value.role!=='worker'||!!value.workerId;
/** Only user-visible output and public execution state; never prompts or tool arguments. */
export const agentStreamEventSchema=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('text_delta'),...identity,messageId:safeId,text:z.string().min(1).max(4096)}).strict().refine(requiresWorkerId),
 z.object({kind:z.literal('text_final'),...identity,messageId:safeId,text:z.string().max(100000)}).strict().refine(requiresWorkerId),
 z.object({kind:z.literal('tool_start'),...toolIdentity}).strict().refine(requiresWorkerId),
 z.object({kind:z.literal('tool_end'),...toolIdentity}).strict().refine(requiresWorkerId),
 z.object({kind:z.literal('worker_state'),worker:workerExecutionSchema}).strict(),
 z.object({kind:z.literal('turn_started')}).strict(),
 z.object({kind:z.literal('turn_end'),status:z.enum(['completed','waiting_approval','waiting_input','failed','cancelled','unknown'])}).strict(),
 z.object({kind:z.literal('stream_notice'),code:z.enum(['STREAM_UNAVAILABLE','STREAM_LIMIT','CURSOR_EXPIRED'])}).strict(),
]);
export const agentStreamEnvelopeSchema=z.object({id:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),requestId:z.string().uuid(),event:agentStreamEventSchema}).strict();
export type AgentStreamEvent=z.infer<typeof agentStreamEventSchema>;
export type AgentStreamEnvelope=z.infer<typeof agentStreamEnvelopeSchema>;
