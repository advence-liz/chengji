import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { expect,it } from 'vitest';
import { isSyntheticWorkerInput } from './fixtures/worker-model-input.ts';
it('recognizes a Worker task envelope independently of policy position and wording',()=>{
 expect(isSyntheticWorkerInput([new SystemMessage('arbitrary policy'),new HumanMessage(JSON.stringify({task:'research',context:'bounded'}))])).toBe(true);
 expect(isSyntheticWorkerInput([new HumanMessage({content:[{type:'text',text:JSON.stringify({task:'research'})}]})])).toBe(true);
});
it('does not confuse the master instruction envelope with a Worker task',()=>{
 expect(isSyntheticWorkerInput([new HumanMessage(JSON.stringify({instruction:'an instruction with task text',source:null}))])).toBe(false);
 expect(isSyntheticWorkerInput([new HumanMessage('ordinary conversation')])).toBe(false);
});
