import type { DesktopFilesBridge, DirectoryBrowse, FileProposal } from './contracts.ts';

declare global { interface Window { aiNotesFiles: DesktopFilesBridge } }
const bridge = window.aiNotesFiles;
const input = (id: string) => document.getElementById(id) as HTMLInputElement;
const button = (id: string) => document.getElementById(id) as HTMLButtonElement;
const output = (id: string) => document.getElementById(id)!;
let proposal: FileProposal | undefined;
let restoreId: string | undefined;
let busy = false;
let authorized = false;
let operationEpoch = 0;
function refresh() {
  button('choose').disabled = busy;
  button('revoke').disabled = !authorized;
  for (const id of ['read', 'propose', 'generate', 'discover', 'browse', 'search-content']) button(id).disabled = busy || !authorized;
  for (const id of ['path', 'after', 'instruction', 'query', 'question', 'allow-discovery-proposal']) input(id).disabled = busy || !authorized;
  for (const result of output('files').querySelectorAll('button')) result.disabled = busy || !authorized;
  for (const result of output('discovery-sources').querySelectorAll('button')) result.disabled = busy || !authorized;
  button('accept').disabled = busy || !authorized || proposal?.status !== 'pending';
  button('reject').disabled = busy || !authorized || proposal?.status !== 'pending';
  button('restore').disabled = busy || !authorized || !restoreId;
}
function clearFile() {
  proposal = undefined; restoreId = undefined;
  output('discovery-answer').textContent = '尚未发送目录问题。'; output('discovery-sources').replaceChildren();
  input('before').value = ''; input('after').value = ''; output('diff').textContent = '尚无修改提案';
}
function showProposal(value: FileProposal) {
  proposal = value; input('before').value = value.before; input('after').value = value.after;
  output('diff').textContent = value.diff || '内容没有变化';
}
async function run(action: () => Promise<void>) {
  if (busy) return;
  const epoch = operationEpoch;
  busy = true; refresh(); output('status').className = ''; output('status').textContent = '处理中…';
  try { await action(); }
  catch (error) {
    if (epoch === operationEpoch) { output('status').className = 'error'; output('status').textContent = error instanceof Error ? error.message : '操作失败；请重新读取文件检查当前内容'; }
  } finally {
    if (epoch === operationEpoch) { busy = false; button('cancel').hidden = true; button('cancel-browse').hidden = true; refresh(); }
  }
}
async function readFile(path: string) {
  const epoch = operationEpoch;
  const text = await bridge.read(path);
  if (epoch !== operationEpoch) return;
  input('path').value = path; input('before').value = text; input('after').value = text;
  proposal = undefined; restoreId = undefined; output('diff').textContent = '尚无修改提案'; output('status').textContent = '原文已读取，尚未修改';
}
function showFiles(result: DirectoryBrowse) {
  const list = output('files'); list.replaceChildren();
  for (const file of result.items) {
    const item = document.createElement('button'); item.type = 'button'; item.className = 'directory-result';
    const name = document.createElement('span'); name.textContent = file.path;
    const size = document.createElement('small'); size.textContent = `${(file.size / 1024).toFixed(1)} KB`;
    item.append(name, size); item.onclick = () => void run(() => readFile(file.path)); list.append(item);
  }
  output('browse-status').textContent = result.items.length ? `找到 ${result.items.length} 份资料，已查看 ${result.visited} 个目录项。${result.truncated ? '已达到浏览上限，仅展示部分结果；可缩小授权目录再查找。' : '点击一份资料可读取原文。'}` : `没有匹配的资料。${result.truncated ? '已达到浏览上限，可缩小授权目录再查找。' : '可以更换关键词或显式搜索授权目录内容。'}`;
}
async function browse(content: boolean) {
  const query = input('query').value.trim();
  if (content && !query) throw new Error('请先填写正文搜索关键词，再点击搜索授权目录内容');
  const epoch = operationEpoch;
  button('cancel-browse').hidden = false;
  const result = await bridge.browse({ query, content });
  if (epoch !== operationEpoch) return;
  showFiles(result); output('status').textContent = content ? '已完成本机授权目录内容搜索；未发送给模型，原文件未修改' : '目录名称浏览已完成；尚未读取正文或修改原文件';
}
button('choose').onclick = () => void run(async () => {
  const epoch = operationEpoch;
  const selected = await bridge.chooseDirectory();
  if (epoch !== operationEpoch) return;
  if (!selected) { output('status').textContent = '未切换目录'; return; }
  authorized = true; output('directory').textContent = selected.directory; clearFile(); input('path').value = ''; input('query').value = '';
  await browse(false);
});
button('revoke').onclick = () => {
  if (!authorized) return;
  operationEpoch++; authorized = false; busy = true; clearFile();
  input('path').value = ''; input('instruction').value = ''; input('query').value = ''; input('question').value = ''; input('allow-discovery-proposal').checked = false;
  output('directory').textContent = '尚未授权目录'; output('files').replaceChildren();
  output('browse-status').textContent = '授权已撤销，请重新选择目录后再浏览。';
  button('cancel').hidden = true; button('cancel-browse').hidden = true; refresh();
  output('status').className = ''; output('status').textContent = '正在撤销授权并停止本地任务…';
  void bridge.revokeDirectory().then(() => {
    output('status').textContent = '目录授权已撤销，本地任务已停止，旧提案不能再写入。此前已确认的写入和备份仍保留。';
  }).catch((error: unknown) => { output('status').className = 'error'; output('status').textContent = error instanceof Error ? error.message : '撤销授权未确认，请关闭原文件工作台后重新打开应用'; }).finally(() => { busy = false; refresh(); });
};
button('browse').onclick = () => void run(() => browse(false));
button('search-content').onclick = () => void run(() => browse(true));
button('cancel-browse').onclick = () => { void bridge.cancelBrowse().then(() => { output('status').textContent = '已请求取消目录搜索；原文件不会因此修改'; }).catch((error: unknown) => { output('status').textContent = error instanceof Error ? error.message : '取消失败，可撤销授权停止本地任务'; }); };
button('read').onclick = () => void run(() => readFile(input('path').value));
button('propose').onclick = () => void run(async () => {
  const epoch = operationEpoch; const result = await bridge.propose({ path: input('path').value, text: input('after').value });
  if (epoch !== operationEpoch) return;
  showProposal(result); output('status').textContent = '已生成差异，请检查后确认或拒绝';
});
button('generate').onclick = () => void run(async () => {
  const epoch = operationEpoch; button('cancel').hidden = false;
  const result = await bridge.generate({ path: input('path').value, instruction: input('instruction').value });
  if (epoch !== operationEpoch) return;
  if (!result) { output('status').textContent = '已取消，不会发送给模型'; return; }
  showProposal(result); output('status').textContent = 'AI 提案已生成；原文件尚未修改';
});
button('discover').onclick = () => void run(async () => {
  const epoch = operationEpoch; button('cancel').hidden = false;
  const result = await bridge.discover({ instruction: input('question').value, allowProposals: input('allow-discovery-proposal').checked });
  if (epoch !== operationEpoch) return;
  if (!result) { output('status').textContent = '本次目录问答未发送给模型'; return; }
  output('discovery-answer').textContent = result.content;
  const list = output('discovery-sources'); list.replaceChildren();
  for (const source of result.sources) {
    const item = document.createElement('button'); item.type = 'button'; item.className = 'directory-result';
    const name = document.createElement('span'); name.textContent = `${source.path} · SHA-256 ${source.hash} · 偏移 ${source.offset}${source.truncated ? ' · 片段' : ''}`;
    item.append(name); item.onclick = () => void run(() => readFile(source.path)); list.append(item);
  }
  if (result.proposal) { input('path').value = result.proposal.path; showProposal(result.proposal); }
  output('status').textContent = result.proposal ? '目录问答已完成，修改提案等待你确认；原文件未修改' : '目录问答已完成，仅列出实际读取的来源；原文件未修改';
});
button('cancel').onclick = () => { void bridge.cancelGeneration().then(() => { output('status').textContent = '已请求取消，等待本机 Agent 停止'; }).catch((error: unknown) => { output('status').textContent = error instanceof Error ? error.message : '取消失败'; }); };
button('accept').onclick = () => void run(async () => {
  if (!proposal) return;
  const epoch = operationEpoch; const result = await bridge.accept(proposal.id);
  if (epoch !== operationEpoch) return;
  if (!result) { output('status').textContent = '已取消写入'; return; }
  proposal = result; restoreId = result.id; input('before').value = result.after; output('status').textContent = '原文件已更新，备份已保留';
});
button('reject').onclick = () => void run(async () => {
  if (!proposal) return;
  const epoch = operationEpoch; const result = await bridge.reject(proposal.id);
  if (epoch !== operationEpoch) return;
  proposal = result; output('status').textContent = '已拒绝，原文件未修改';
});
button('restore').onclick = () => void run(async () => {
  if (!restoreId) return;
  const epoch = operationEpoch; const result = await bridge.restore(restoreId);
  if (epoch !== operationEpoch) return;
  if (!result) { output('status').textContent = '已取消恢复'; return; }
  restoreId = undefined; proposal = undefined; input('before').value = result.after; input('after').value = result.after;
  output('status').textContent = '已恢复修改前内容';
});
for (const id of ['path', 'after']) input(id).addEventListener('input', () => { proposal = undefined; output('diff').textContent = '内容或路径已变更，请重新生成差异'; if (id === 'path') restoreId = undefined; refresh(); });
refresh();
