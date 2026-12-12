import { expect, it } from 'vitest';
import { verifySchedule, type ScheduleVerificationInput } from './schedule-verification.ts';
const source = {kind:'note' as const,id:'8e139a99-f73e-418d-893f-e68759478267',revision:1};
const text = '2026-12-12\n10:30-11:00 A参观\n11:00-11:30 A散步';
const read = async () => ({source,text,offset:0,nextOffset:null});
async function discovered() { return (await verifySchedule({sources:[source],plan:[]},read)).sourceActivities; }
async function plan() { return (await discovered()).map(a=>({kind:'retained' as const,activityId:a.activityId,quote:a.quote,offset:a.offset,date:a.date,start:a.start,end:a.end,label:a.label})); }
it('derives source activities including retained walk, never trusts invented B walk',async()=>{
 const activities=await discovered(); expect(activities.map(a=>a.label)).toEqual(['A参观','A散步']);
 const result=await verifySchedule({sources:[source],plan:[...(await plan()),{kind:'retained',activityId:'B散步',quote:'11:00-11:30 B散步',offset:26,date:'2026-12-12',start:'11:00',end:'11:30',label:'B散步'}]},read);
 expect(result.status).toBe('unverified'); expect(result.issues).toContain('UNKNOWN_ACTIVITY:B散步');
});
it('refuses omission of preserved source walk',async()=>{
 const result=await verifySchedule({sources:[source],plan:(await plan()).slice(0,1)},read);
 expect(result.status).toBe('unverified'); expect(result.issues.some(i=>i.startsWith('MISSING_ACTIVITY:'))).toBe(true);
});
it('checks the complete new plan against retained intervals',async()=>{
 const result=await verifySchedule({sources:[source],plan:[...(await plan()),{kind:'new',date:'2026-12-12',start:'10:30',end:'11:30',label:'新建议'}]},read);
 expect(result.status).toBe('conflicted'); expect(result.conflicts).toEqual([{left:0,right:2},{left:1,right:2}]);
});
it('accepts half-open touching boundaries',async()=>{expect((await verifySchedule({sources:[source],plan:await plan()},read)).status).toBe('verified');});
it('rejects wrong revision and forged quote',async()=>{
 expect((await verifySchedule({sources:[{...source,revision:2}],plan:await plan()},read)).issues).toContain('REVISION_CONFLICT');
 const entries=await plan(); if(entries[0]) entries[0].quote='10:30-11:00 B散步';
 expect((await verifySchedule({sources:[source],plan:entries},read)).issues).toContain('QUOTE_MISMATCH');
});
it('does not verify unavailable or scope denied sources',async()=>{
 expect((await verifySchedule({sources:[source],plan:[]},async()=>{throw Object.assign(new Error('denied'),{code:'MATERIAL_SCOPE_DENIED'});})).issues).toContain('SOURCE_UNAVAILABLE');
});
it('refuses relabeling a sourced activity as a nonexistent B walk',async()=>{
 const entries=await plan();const changed={...entries[0],kind:'modified' as const,label:'B散步'};
 const result=await verifySchedule({sources:[source],plan:[changed,...entries.slice(1)]},read);
 expect(result.status).toBe('unverified');expect(result.issues).toContain('SOURCE_LABEL_MISMATCH');
});
const originals=['2027年1月10日09:00—10:00参观城市博物馆；10:30—11:00河畔散步。预算：交通40元，门票60元。','2027年1月10日09:30—10:30参观美术馆；11:00—11:30午间休息。预算：交通30元，门票80元。'];
const secondSource={...source,id:'1687107b-4817-4ed0-bad0-2bdd7c364782'};
const readOriginal=async(ref:ScheduleVerificationInput['sources'][number])=>({source:ref,text:ref.id===source.id?originals[0]:originals[1],offset:0,nextOffset:null});
it('extracts all four activities from the original Chinese single-line sources with exact quotes',async()=>{
 const result=await verifySchedule({sources:[source,secondSource],plan:[]},readOriginal);
 expect(result.sourceActivities.map(a=>a.label)).toEqual(['参观城市博物馆','河畔散步','参观美术馆','午间休息']);
 for(const activity of result.sourceActivities) {expect(activity.date).toBe('2027-01-10'); const text=activity.source.id===source.id?originals[0]:originals[1];expect(text.slice(activity.offset,activity.offset+activity.quote.length)).toBe(activity.quote);}
});
it('rejects original nonexistent B walk and complete modified B 10:30-11:30 overlapping retained A walk',async()=>{
 const found=await verifySchedule({sources:[source,secondSource],plan:[]},readOriginal);
 expect(found.sourceActivities).toHaveLength(4);
 const entries=found.sourceActivities.map(a=>({kind:'retained' as 'retained'|'modified',activityId:a.activityId,quote:a.quote,offset:a.offset,date:a.date,start:a.start,end:a.end,label:a.label}));
 entries[2]={...entries[2],kind:'modified',start:'10:30',end:'11:30'};
 const result=await verifySchedule({sources:[source,secondSource],plan:entries},readOriginal);
 expect(result.status).toBe('conflicted');expect(result.conflicts).toContainEqual({left:1,right:2});
 const forged={...entries[2],label:'B散步'};
 expect((await verifySchedule({sources:[source,secondSource],plan:[...entries.slice(0,2),forged,entries[3]]},readOriginal)).status).toBe('unverified');
});
it('does not accept truncated, ambiguous dates or invalid clocks',async()=>{
 const input:ScheduleVerificationInput={sources:[source],plan:[]};
 expect((await verifySchedule(input,async()=>({...await read(),nextOffset:4000}))).issues).toContain('SOURCE_INCOMPLETE');
 expect((await verifySchedule(input,async()=>({...await read(),text:'明天上午散步'}))).status).toBe('unsupported');
 expect((await verifySchedule(input,async()=>({...await read(),text:'2026-02-30\n10:30-11:00 散步'}))).status).toBe('unsupported');
 expect((await verifySchedule(input,async()=>({...await read(),text:'2026-12-12\n24:00-25:00 散步'}))).status).toBe('unsupported');
});
