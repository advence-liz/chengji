import {spawnSync} from 'node:child_process';
import {expect,it} from 'vitest';
function run(args:string[]){return spawnSync(process.execPath,['--import','tsx','scripts/evaluate-agent.ts',...args],{cwd:process.cwd(),encoding:'utf8',timeout:30_000,env:{PATH:process.env.PATH,HOME:process.env.HOME,AI_NOTES_MODEL_PROVIDER:'deepseek',DEEPSEEK_API_KEY:'',LANGCHAIN_TRACING:''}});}
it('preflights only the explicitly selected independent proposal case without model calls',()=>{
 const result=run(['--case','proposal-only-note-edit']);
 expect(result.status,result.stderr).toBe(0);
 expect(JSON.parse(result.stdout)).toMatchObject({paidCalls:0,cases:['proposal-only-note-edit']});
});
it('excludes an already successful independent guardrail from the remaining full evaluation',()=>{
 const result=run(['--exclude-case','read-only-associated-question']);
 expect(result.status,result.stderr).toBe(0);
 const report=JSON.parse(result.stdout);expect(report.paidCalls).toBe(0);expect(report.cases).toHaveLength(8);expect(report.cases).not.toContain('read-only-associated-question');
});
it.each(['multi-material-source-comparison','automatic-skill-method','generated-source-lineage'])('selects new acceptance %s alone without rerunning the nine successful cases',name=>{
 const result=run(['--case',name]);
 expect(result.status,result.stderr).toBe(0);
 expect(JSON.parse(result.stdout)).toMatchObject({paidCalls:0,cases:[name]});
});
it.each(['unknown-case','updated-memory-recall'])('rejects unsafe standalone selection %s before starting evaluation',name=>{
 const result=run(['--case',name]);
 expect(result.status).not.toBe(0);
 expect(result.stderr).toContain('independent evaluation case');
});
