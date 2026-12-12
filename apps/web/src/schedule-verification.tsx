import type { ScheduleVerificationResult } from '../../../packages/core/src/schedule-verification.ts';
import './schedule-verification.css';
const statusLabels={verified:'时间表已核验',conflicted:'时间表存在冲突',unsupported:'来源格式暂不支持',unverified:'时间表尚未核验'};
const issues:Record<string,string>={NO_VERIFICATION_RESULT:'没有机器核验结果',SOURCE_UNAVAILABLE:'来源不可用或不在授权范围',SOURCE_MISMATCH:'来源身份不匹配',REVISION_CONFLICT:'来源版本已变化',SOURCE_INCOMPLETE:'来源未完整读取',EXTRACTION_UNAVAILABLE:'文件正文尚不可用',UNSUPPORTED_DATE:'日期无法确认',UNSUPPORTED_INTERVAL:'原文时间段无法确认',UNSUPPORTED_SOURCE_FORMAT:'来源格式无法可靠解析',NO_SOURCE_ACTIVITIES:'未找到可核验的原文活动',INVALID_PLAN_INTERVAL:'建议的时间段无效',UNKNOWN_ACTIVITY:'活动无法对应原文',QUOTE_MISMATCH:'引用片段不匹配',MISSING_ACTIVITY:'完整方案遗漏原文活动',RETAINED_ACTIVITY_CHANGED:'保留活动被改动',SOURCE_LABEL_MISMATCH:'活动名称无法对应原文',ACTIVITY_LABEL_CHANGED:'活动名称无法对应原文',SOURCE_FRESHNESS_UNAVAILABLE:'无法确认来源仍为当前版本',DUPLICATE_ACTIVITY:'活动重复',NEW_ACTIVITY_HAS_SOURCE_CLAIM:'新建议被错误标为原文事实',ACTIVITY_LIMIT:'活动数量超过核验上限'};
export function ScheduleVerificationCard({verification}:{verification?:ScheduleVerificationResult}){
 if(!verification)return null;
 return <section className={`schedule-verification verification-${verification.status}`} aria-label="时间建议核验">
  <h3 role="status">{statusLabels[verification.status]}</h3>
  <p className="verification-note">机器核验只覆盖所列来源版本与完整时间表，不证明交通可行，也不表示资料已保存。</p>
  {verification.plan.length>0&&<ol className="verification-plan" aria-label="核验的结构化时间表">{verification.plan.map((entry,index)=><li key={index}><strong>{entry.label}</strong><span>{entry.date} · {entry.start}—{entry.end}</span><small>{entry.kind==='new'?'新建议，非原文事实':entry.kind==='modified'?'时间调整建议':'保留原文活动'}</small></li>)}</ol>}
  {verification.conflicts.length>0&&<ul className="verification-conflicts" aria-label="时间冲突">{verification.conflicts.map((pair,index)=>{const left=verification.plan[pair.left],right=verification.plan[pair.right];return <li key={index}>活动 {pair.left+1} 与 {pair.right+1}{left&&right?`：${left.label} / ${right.label} · ${left.start>right.start?left.start:right.start}—${left.end<right.end?left.end:right.end}`:''}</li>;})}</ul>}
  {verification.issues.length>0&&<details><summary>核验限制 · {verification.issues.length} 项</summary><ul>{verification.issues.slice(0,10).map((code,index)=><li key={index}>{issues[code.split(':')[0]]??'核验条件不满足，请重新核对来源和完整方案'}</li>)}</ul>{verification.issues.length>10&&<p>另有 {verification.issues.length-10} 项限制，当前不能视为通过。</p>}</details>}
  {verification.sources.length>0&&<details><summary>核验范围 · {verification.sources.length} 份资料</summary><ul>{verification.sources.map(source=><li key={`${source.kind}:${source.id}`}>{source.kind==='note'?'笔记':'文件'} · {source.id} · 版本 {source.revision}</li>)}</ul></details>}
 </section>;
}
