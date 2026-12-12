import { z } from 'zod';
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^\d{2}:\d{2}$/);
const source = z.object({ kind: z.enum(['note','file']), id: z.string().uuid(), revision: z.number().int().positive() }).strict();
export const scheduleVerificationInputSchema = z.object({
  sources: z.array(source).min(1).max(3),
  plan: z.array(z.object({ kind: z.enum(['retained','modified','new']), activityId: z.string().max(100).optional(), quote: z.string().max(500).optional(), offset: z.number().int().nonnegative().optional(), date, start: time, end: time, label: z.string().trim().min(1).max(160) }).strict()).max(30),
}).strict();
export type ScheduleVerificationInput = z.infer<typeof scheduleVerificationInputSchema>;
export const scheduleVerificationResultSchema = z.object({
  status: z.enum(['verified','conflicted','unsupported','unverified']),
  readUsage: z.object({calls:z.number().int().nonnegative().max(12),chars:z.number().int().nonnegative().max(16000)}).strict().optional(),
  sources: z.array(source).max(3),
  sourceActivities: z.array(z.object({ activityId: z.string(), source, quote: z.string(), offset: z.number().int().nonnegative(), date, start: time, end: time, label: z.string() }).strict()).max(30),
  plan: scheduleVerificationInputSchema.shape.plan,
  conflicts: z.array(z.object({ left: z.number().int().nonnegative(), right: z.number().int().nonnegative() }).strict()).max(435),
  issues: z.array(z.string().max(200)).max(100),
}).strict();
export type ScheduleVerificationResult = z.infer<typeof scheduleVerificationResultSchema>;
export type ScheduleSourceRead = { source: {kind:'note'|'file';id:string;revision:number}; text:string; offset:number; nextOffset:number|null; extraction?:unknown };
export const unverifiedSchedule = (issue = 'NO_VERIFICATION_RESULT'): ScheduleVerificationResult => ({status:'unverified',sources:[],sourceActivities:[],plan:[],conflicts:[],issues:[issue]});
function validDate(value:string) { const parsed=new Date(`${value}T00:00:00Z`); return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0,10)===value; }
function validTime(value:string) { return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value); }
export function renderScheduleVerification(result: ScheduleVerificationResult): string {
  const status={verified:'已验证：以下结构化完整方案在列出的来源版本内无时间重叠。',conflicted:'存在冲突：完整方案中的时间段重叠。',unsupported:'不支持核验：来源格式或时间无法可靠解析。',unverified:'未验证：证据、完整方案或最新来源版本不足。'}[result.status];
  return [status,'核验仅覆盖所列来源和明确的同日时间段；不证明交通可行性，也不覆盖模型其他文字。',...result.plan.map((entry,index)=>`${index+1}. ${entry.date} ${entry.start}-${entry.end} ${entry.label}（${{new:'新建议，非原文事实',retained:'保留',modified:'修改建议'}[entry.kind]}）`),...result.conflicts.map(pair=>`冲突：活动 ${pair.left+1} 与 ${pair.right+1}`),...(result.issues.length?[`核验限制：${result.issues.join('；')}`]:[])].join('\n');
}
export async function verifySchedule(input: ScheduleVerificationInput, read: (source: ScheduleVerificationInput['sources'][number]) => Promise<ScheduleSourceRead>, signal?: AbortSignal): Promise<ScheduleVerificationResult> {
  input = scheduleVerificationInputSchema.parse(input);
  const result: ScheduleVerificationResult = {...unverifiedSchedule(),sources:input.sources,plan:input.plan,issues:[]};
  let unsupported = false;
  const issue = (code:string) => { if(!result.issues.includes(code) && result.issues.length<100) result.issues.push(code); };
  const seenSources = new Set<string>();
  for(const ref of input.sources) {
    signal?.throwIfAborted();
    const key=`${ref.kind}:${ref.id}`;
    if(seenSources.has(key)) { issue('DUPLICATE_SOURCE'); continue; }
    seenSources.add(key);
    let loaded:ScheduleSourceRead;
    try { loaded = await read(ref); } catch { signal?.throwIfAborted(); issue('SOURCE_UNAVAILABLE'); continue; }
    signal?.throwIfAborted();
    if(loaded.source.kind!==ref.kind || loaded.source.id!==ref.id) {issue('SOURCE_MISMATCH');continue;}
    if(loaded.source.revision!==ref.revision) {issue('REVISION_CONFLICT');continue;}
    if(loaded.offset!==0 || loaded.nextOffset!==null || loaded.text.length>4000) {issue('SOURCE_INCOMPLETE');continue;}
    if(ref.kind==='file' && loaded.extraction!=='ready') {issue('EXTRACTION_UNAVAILABLE');continue;}
    let currentDate:string|undefined;
    // Only explicit separators are recognized. Quotes remain original UTF-16 substrings.
    for(const segment of loaded.text.matchAll(/[^；;。\n]+/g)) {
      const quote=segment[0].replace(/\r$/,'');
      const offset=segment.index;
      const prefix=/^\s*(?:#{1,6}\s*)?((?:\d{4}-\d{2}-\d{2})|(?:\d{4}年\d{1,2}月\d{1,2}日))\s*/.exec(quote);
      let body=quote;
      if(prefix) {
        const chinese=/^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(prefix[1]);
        currentDate=chinese?`${chinese[1]}-${chinese[2].padStart(2,'0')}-${chinese[3].padStart(2,'0')}`:prefix[1];
        body=quote.slice(prefix[0].length);
        if(!validDate(currentDate)) {unsupported=true;issue('UNSUPPORTED_DATE');}
        if(!body.trim()) continue;
      }
      // Ignore only clearly non-temporal monetary budget fragments, not arbitrary prose.
      if(/^\s*预算[:：]\s*(?:(?:交通|门票|住宿|餐饮)\s*\d+(?:\.\d+)?\s*元\s*[，,]?\s*)+$/.test(body)) continue;
      const activity=/^\s*(?:[-*]\s+)?(\d{2}:\d{2})\s*[-–—]\s*(\d{2}:\d{2})\s*(.+?)\s*$/.exec(body);
      if(activity) {
        if(!currentDate || !validDate(currentDate) || !validTime(activity[1]) || !validTime(activity[2]) || activity[1]>=activity[2] || activity[3].length>160 || /\d{1,2}[:：]\d{2}|\d{4}年/.test(activity[3]) || quote.length>500) {unsupported=true;issue('UNSUPPORTED_INTERVAL');}
        else if(result.sourceActivities.length>=30) {unsupported=true;issue('ACTIVITY_LIMIT');}
        else result.sourceActivities.push({activityId:`${key}:${offset}`,source:ref,quote,offset,date:currentDate,start:activity[1],end:activity[2],label:activity[3]});
      } else if(quote.trim()) {unsupported=true;issue('UNSUPPORTED_SOURCE_FORMAT');}
    }
  }
  if(!result.sourceActivities.length) {unsupported=true;issue('NO_SOURCE_ACTIVITIES');}
  const included = new Set<string>();
  for(const entry of input.plan) {
    if(!validDate(entry.date) || !validTime(entry.start) || !validTime(entry.end) || entry.start>=entry.end) issue('INVALID_PLAN_INTERVAL');
    if(entry.kind==='new') {if(entry.activityId!==undefined || entry.quote!==undefined || entry.offset!==undefined) issue('NEW_ACTIVITY_HAS_SOURCE_CLAIM'); continue;}
    const original=result.sourceActivities.find(a=>a.activityId===entry.activityId);
    if(!original) {issue(`UNKNOWN_ACTIVITY:${entry.activityId??'missing'}`.slice(0,200));continue;}
    if(included.has(original.activityId)) issue('DUPLICATE_ACTIVITY');
    included.add(original.activityId);
    if(entry.label!==original.label) issue('SOURCE_LABEL_MISMATCH');
    if(original.quote!==entry.quote || original.offset!==entry.offset) issue('QUOTE_MISMATCH');
    if(entry.kind==='retained' && (entry.date!==original.date || entry.start!==original.start || entry.end!==original.end || entry.label!==original.label)) issue('RETAINED_ACTIVITY_CHANGED');
  }
  for(const original of result.sourceActivities) if(!included.has(original.activityId)) issue(`MISSING_ACTIVITY:${original.activityId}`);
  for(let left=0;left<input.plan.length;left++) for(let right=left+1;right<input.plan.length;right++) {
    const a=input.plan[left],b=input.plan[right];
    if(a.date===b.date && a.start<b.end && b.start<a.end) result.conflicts.push({left,right});
  }
  // Evidence or source completeness errors cannot be converted into a green interval check.
  const evidenceFailure=result.issues.some(code=>!['UNSUPPORTED_DATE','UNSUPPORTED_INTERVAL','UNSUPPORTED_SOURCE_FORMAT','NO_SOURCE_ACTIVITIES','ACTIVITY_LIMIT'].includes(code));
  result.status=evidenceFailure?'unverified':unsupported?'unsupported':result.conflicts.length?'conflicted':'verified';
  return scheduleVerificationResultSchema.parse(result);
}
