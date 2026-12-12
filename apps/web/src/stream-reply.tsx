import type { AgentStreamView,StreamTool } from './agent-stream.ts';
import './stream-reply.css';
import { SafeMarkdown } from './markdown';
const toolLabels:Record<string,string>={delegate_task:'委派子任务',read_note:'读取笔记',search_notes:'检索笔记',list_notes:'查看笔记',create_note:'新建笔记',update_note:'修改笔记',ask_user:'补充信息',verify_schedule:'核验时间建议'};
const statusLabels={running:'正在调用',completed:'调用结束',failed:'调用未完成',waiting:'等待确认'};
export function StreamToolActivity({tools}:{tools:StreamTool[]}){
 if(!tools.length)return null;
 return <ol className="stream-tools" aria-label="工具调用过程">{tools.map((tool,index)=><li key={index}><span>{toolLabels[tool.toolName]??'工具调用'}</span><span className={`stream-tool-${tool.status}`}>{statusLabels[tool.status]}{tool.errorCode&&tool.errorCode!=='TOOL_SUSPENDED'?` · ${tool.errorCode}`:''}</span></li>)}</ol>;
}
export function AgentStreamReply({view,parentStatus}:{view?:AgentStreamView;parentStatus:string}){
 if(!view)return null;
 const messages=Object.values(view.messages).filter(message=>message.role==='master'&&message.text);
 const tools=Object.values(view.tools).filter(tool=>tool.role==='master');
 const provisional=parentStatus!=='completed'&&messages.length>0;
 return <>{provisional&&<section className="stream-draft" aria-label="助手流式输出"><p className="stream-note">{parentStatus==='running'?'正在生成':'部分输出'} · 尚未提交，以最终回复为准</p>{messages.map((message,index)=><div className="message-text" key={index}><SafeMarkdown>{message.text}</SafeMarkdown></div>)}</section>}<StreamToolActivity tools={tools}/>{view.notice&&parentStatus==='running'&&<p className="stream-note" role="status">流式连接不可用，已切换普通请求与状态轮询；任务仍以服务端记录为准。</p>}</>;
}
