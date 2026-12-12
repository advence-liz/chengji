import { expect,it } from 'vitest';
import { agentStreamEnvelopeSchema,agentStreamEventSchema } from './agent-stream.ts';
const requestId='00000000-0000-4000-8000-000000000001',workerId='00000000-0000-4000-8000-000000000002';
it('accepts ordered public text and worker status events without diagnostic/private payloads',()=>{
 expect(agentStreamEnvelopeSchema.safeParse({id:1,requestId,event:{kind:'text_delta',role:'master',messageId:'m1',text:'hello'}}).success).toBe(true);
 expect(agentStreamEventSchema.safeParse({kind:'text_final',role:'worker',workerId,messageId:'w1',text:'summary'}).success).toBe(true);
 expect(agentStreamEventSchema.safeParse({kind:'worker_state',worker:{workerId,status:'running',startedAt:'2026-12-12T08:00:00.000Z'}}).success).toBe(true);
});
it('rejects unbounded text, invalid identities and prompts or arguments injected into events',()=>{
 const event={kind:'text_delta',role:'master',messageId:'m1',text:'hello'};
 for(const invalid of [{...event,text:'x'.repeat(4097)},{...event,prompt:'private'},{...event,arguments:{key:'private'}},{...event,role:'worker'},{...event,messageId:'private / value'}])expect(agentStreamEventSchema.safeParse(invalid).success).toBe(false);
 expect(agentStreamEnvelopeSchema.safeParse({id:0,requestId,event}).success).toBe(false);
});
