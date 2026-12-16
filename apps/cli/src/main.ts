import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { LocalFileWorkspace } from '../../../packages/local-files/src/index.ts';

const help = `澄记 Chengji · 个人笔记本地工具

pnpm cli file read --root <目录> --file <相对路径>
pnpm cli file propose --root <目录> --file <相对路径> --replacement <新内容文件>
pnpm cli file agent --root <目录> --file <相对路径> --instruction <修改要求> --allow-model-upload [--runtime-config <非敏感运行快照 JSON>]
pnpm cli file accept --root <目录> --id <提案标识>
pnpm cli file reject --root <目录> --id <提案标识>
pnpm cli file restore --root <目录> --id <已接受提案标识>
pnpm cli file show --root <目录> --id <提案标识>

propose/agent 仅生成 diff，accept 才写原文件；restore 也会检查后续外部改动。
默认备份和提案存在用户应用数据目录，--state 可指定授权目录之外的专用目录。
模型默认不启用，agent 命令只接受该私人项目显式配置的模型凭证。
--allow-model-upload 明确同意把本次指定文件内容、相对路径和指令发送给本次配置的模型服务，可能产生费用。`;
try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    'allow-model-upload': { type: 'boolean' },
    'runtime-config': {type:'string'},
    root: { type: 'string' }, state: { type: 'string' }, file: { type: 'string' }, replacement: { type: 'string' }, id: { type: 'string' }, instruction: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help || positionals.length === 0) { console.log(help); }
  else {
    if (positionals[0] !== 'file' || !values.root) throw new Error('必须指定 file 子命令与 --root；使用 --help 查看用法');
    const root = resolve(values.root);
    const state = values.state ?? join(homedir(), '.local', 'share', 'ai-notes', 'files', createHash('sha256').update(root).digest('hex').slice(0, 24));
    const workspace = new LocalFileWorkspace(root, state);
    const command = positionals[1];
    const file = () => { if (!values.file) throw new Error('缺少 --file'); return values.file; };
    const id = () => { if (!values.id) throw new Error('缺少 --id'); return values.id; };
    if (command === 'read') console.log(await workspace.read(file()));
    else if (command === 'propose') {
      if (!values.replacement) throw new Error('缺少 --replacement 新内容文件');
      const proposal = await workspace.propose(file(), await readFile(resolve(values.replacement), 'utf8'));
      console.log(proposal.diff); console.log(`提案：${proposal.id}\n状态：待确认，原文件未改动`);
    } else if (command === 'show') console.log(JSON.stringify(await workspace.get(id()), null, 2));
    else if (command === 'accept' || command === 'reject' || command === 'restore') console.log(JSON.stringify(await workspace[command](id()), null, 2));
    else if (command === 'agent') {
      if (!values.instruction) throw new Error('缺少 --instruction');
      if (!values['allow-model-upload']) throw new Error('指定文件的内容、相对路径和指令会发送给模型服务；明确同意后添加 --allow-model-upload');
      const { runCliFileAgent } = await import('./file-agent.ts');
      let runtimeSnapshot:unknown;
      if(values['runtime-config']) {try {runtimeSnapshot=JSON.parse(await readFile(resolve(values['runtime-config']),'utf8'));}catch {throw new Error('运行快照文件不是有效 JSON');}}
      const requestId=randomUUID();
      const proposal=await runCliFileAgent({workspace,path:file(),instruction:values.instruction,runtimeSnapshot,onDiagnostic:async event=>{console.error(JSON.stringify({requestId,...event}));}});
      console.log(proposal.diff); console.log(`提案：${proposal.id}\n状态：待确认，原文件未改动`);
    } else throw new Error('未知子命令；使用 --help 查看用法');
  }
} catch (error) { console.error(error instanceof Error ? error.message : '操作失败'); process.exitCode = 1; }
