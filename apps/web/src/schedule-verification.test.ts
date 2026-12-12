import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect,it } from 'vitest';
import type { ScheduleVerificationResult } from '../../../packages/core/src/schedule-verification.ts';
import { ScheduleVerificationCard } from './schedule-verification.tsx';
const source={kind:'note' as const,id:'00000000-0000-4000-8000-000000000001',revision:2};
const result:ScheduleVerificationResult={status:'conflicted',sources:[source],sourceActivities:[],plan:[{kind:'retained',label:'A散步',date:'2027-01-10',start:'10:30',end:'11:00'},{kind:'new',label:'B美术馆',date:'2027-01-10',start:'10:30',end:'11:30'}],conflicts:[{left:0,right:1}],issues:[]};
it('shows the actual machine conflict and does not treat an ended tool as verification success',()=>{
 const html=renderToStaticMarkup(createElement(ScheduleVerificationCard,{verification:result}));
 expect(html).toContain('时间表存在冲突');expect(html).toContain('A散步');expect(html).toContain('B美术馆');expect(html).toContain('活动 1 与 2');expect(html).toContain('新建议，非原文事实');expect(html).not.toContain('时间表已核验');expect(html).toContain('不表示资料已保存');
});
it('makes unsupported evidence distinct from verified source versions',()=>{
 const html=renderToStaticMarkup(createElement(ScheduleVerificationCard,{verification:{...result,status:'unverified',issues:['SOURCE_LABEL_MISMATCH']}}));
 expect(html).toContain('时间表尚未核验');expect(html).toContain('活动名称无法对应原文');expect(html).toContain('版本 2');
});
it('discloses that a verified result is limited to listed sources and not travel feasibility',()=>{
 const html=renderToStaticMarkup(createElement(ScheduleVerificationCard,{verification:{...result,status:'verified',conflicts:[],issues:[]}}));
 expect(html).toContain('时间表已核验');expect(html).toContain('所列来源版本');expect(html).toContain('不证明交通可行');
});
it('does not create a fake verification card for an ordinary answer',()=>{
 expect(renderToStaticMarkup(createElement(ScheduleVerificationCard,{}))).toBe('');
});
