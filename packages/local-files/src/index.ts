import { constants } from 'node:fs';
import { mkdir, open, opendir, lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

export type FileProposal = {
  id: string; path: string; before: string; after: string; diff: string; baseHash: string; afterHash: string;
  rootKey: string; device: number; inode: number; createdAt: string;
  status: 'pending' | 'applying' | 'accepted' | 'rejected' | 'restored';
};
export type DirectoryFile = { path: string; name: string; size: number; updatedAt: string };
export type DirectoryBrowse = { items: DirectoryFile[]; truncated: boolean; visited: number };
const limit = 2 * 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }); }
function within(root: string, path: string) { const rel = relative(root, path); return rel !== '' && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel); }
function validatePath(path: string) {
  if (!path || isAbsolute(path) || path.includes('\\') || path.includes('\0') || path.split('/').some((part) => !part || part === '..' || part.startsWith('.')) || !['.md', '.markdown', '.txt', '.json'].includes(extname(path).toLowerCase())) fail('PATH_DENIED', '仅允许授权目录内的 Markdown、TXT、JSON 普通文件');
}
function validateContent(path: string, text: string) {
  if (Buffer.byteLength(text) > limit || text.includes('\0')) fail('INVALID_CONTENT', '内容过大或不是文本');
  if (extname(path).toLowerCase() === '.json') { try { JSON.parse(text); } catch { fail('INVALID_CONTENT', 'JSON 格式无效'); } }
}
function makeDiff(path: string, before: string, after: string) {
  return `--- ${path}\n+++ ${path}\n@@ -1,${before.split('\n').length} +1,${after.split('\n').length} @@\n${before.split('\n').map((line) => `-${line}`).join('\n')}\n${after.split('\n').map((line) => `+${line}`).join('\n')}\n`;
}

export class LocalFileWorkspace {
  readonly root: string;
  readonly stateDir: string;
  constructor(root: string, stateDir: string) { this.root = resolve(root); this.stateDir = resolve(stateDir); }

  private async context() {
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) fail('PATH_DENIED', '授权根目录不能是符号链接');
    const root = await realpath(this.root);
    if (root === sep || root === await realpath(homedir())) fail('PATH_DENIED', '请选择具体笔记目录，不能授权整个主目录或磁盘');
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    const stateInfo = await lstat(this.stateDir);
    if (!stateInfo.isDirectory() || stateInfo.isSymbolicLink()) fail('PATH_DENIED', '状态目录不能是符号链接');
    const state = await realpath(this.stateDir);
    if (state === root || within(root, state)) fail('PATH_DENIED', '备份目录必须在授权工作区之外');
    return { root, state, rootKey: hash(`${root}:${info.dev}:${info.ino}`) };
  }

  private async snapshot(path: string, access: 'read' | 'write' = 'read') {
    validatePath(path);
    const context = await this.context();
    const target = resolve(context.root, path);
    if (!within(context.root, target)) fail('PATH_DENIED', '文件超出授权目录');
    const parts = relative(context.root, target).split(sep);
    let cursor = context.root;
    for (const part of parts) {
      cursor = join(cursor, part);
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) fail('PATH_DENIED', '不允许通过符号链接读写文件');
    }
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) fail('PATH_DENIED', '不支持特殊文件、硬链接或过大文件');
      if (access === 'write' && !(stat.mode & 0o222)) fail('PATH_DENIED', '只读文件仅允许浏览和读取，不能写入');
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()); } catch { fail('INVALID_CONTENT', '文件不是有效 UTF-8 文本'); }
      validateContent(path, text);
      const actualParent = await realpath(dirname(target));
      if (actualParent !== context.root && !within(context.root, actualParent)) fail('PATH_DENIED', '父目录已移出授权范围');
      return { ...context, target, stat, text, contentHash: hash(text) };
    } finally { await handle.close(); }
  }

  async read(path: string): Promise<string> { return (await this.snapshot(path)).text; }

  async browse(input: { query?: string; content?: boolean; signal?: AbortSignal } = {}): Promise<DirectoryBrowse> {
    input.signal?.throwIfAborted();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, ...(input.signal ? [input.signal] : [])]);
    const timer = setTimeout(() => controller.abort(new DOMException('目录浏览超过 10 秒，请缩小目录后重试', 'TimeoutError')), 10_000);
    const query = (input.query ?? '').trim().toLocaleLowerCase();
    if (query.length > 200) { clearTimeout(timer); fail('INVALID_QUERY', '搜索内容不能超过 200 字符'); }
    const result: DirectoryBrowse = { items: [], truncated: false, visited: 0 };
    const skipped = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'PATH_DENIED', 'INVALID_CONTENT']);
    const execute = async () => {
      const context = await this.context();
      const walk = async (directory: string, depth: number): Promise<void> => {
        signal.throwIfAborted();
        const before = await lstat(directory);
        if (!before.isDirectory() || before.isSymbolicLink() || await realpath(directory) !== directory) return;
        if (directory !== context.root && !within(context.root, directory)) return;
        const handle = await opendir(directory, { bufferSize: 32 });
        try {
          while (result.visited < 1000 && result.items.length < 100) {
            signal.throwIfAborted();
            const entry = await handle.read();
            signal.throwIfAborted();
            if (!entry) return;
            result.visited++;
            if (entry.name.startsWith('.')) continue;
            const target = join(directory, entry.name);
            try {
              const info = await lstat(target);
              signal.throwIfAborted();
              if (info.isSymbolicLink()) continue;
              if (info.isDirectory()) {
                if (depth < 4) await walk(target, depth + 1);
                else result.truncated = true;
                continue;
              }
              if (!info.isFile() || info.nlink !== 1 || info.size > limit) continue;
              const file = relative(context.root, target).split(sep).join('/');
              validatePath(file);
              const actualParent = await realpath(directory);
              const current = await lstat(directory);
              if (actualParent !== directory || current.isSymbolicLink() || current.dev !== before.dev || current.ino !== before.ino) fail('PATH_DENIED', '目录在浏览时发生变化');
              let matches = !query || file.toLocaleLowerCase().includes(query);
              if (!matches && input.content === true) {
                const text = await this.read(file);
                signal.throwIfAborted();
                matches = text.toLocaleLowerCase().includes(query);
              }
              if (matches) result.items.push({ path: file, name: entry.name, size: info.size, updatedAt: info.mtime.toISOString() });
            } catch (error) {
              signal.throwIfAborted();
              if (!skipped.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
            }
          }
          result.truncated = true;
        } finally { await handle.close(); }
      };
      await walk(context.root, 0);
      signal.throwIfAborted();
      return { ...result, items: result.items.sort((a, b) => a.path.localeCompare(b.path)) };
    };
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([execute(), new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      })]);
    } finally { clearTimeout(timer); if (abort) signal.removeEventListener('abort', abort); }
  }

  private async store(proposal: FileProposal) {
    const { state, rootKey } = await this.context();
    if (proposal.rootKey !== rootKey) fail('PATH_DENIED', '提案不属于当前授权工作区');
    const temporary = join(state, `${randomUUID()}.tmp`);
    try { await writeFile(temporary, JSON.stringify(proposal), { mode: 0o600, flag: 'wx' }); await rename(temporary, join(state, `${proposal.id}.json`)); }
    finally { await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }); }
  }

  async get(id: string): Promise<FileProposal> {
    if (!/^[0-9a-f-]{36}$/.test(id)) fail('PATH_DENIED', '提案标识无效');
    const { state, rootKey } = await this.context();
    const target = join(state, `${id}.json`);
    if ((await lstat(target)).isSymbolicLink()) fail('PATH_DENIED', '状态文件不能是符号链接');
    const proposal = JSON.parse(await readFile(target, 'utf8')) as FileProposal;
    if (proposal.id !== id || proposal.rootKey !== rootKey || hash(proposal.before) !== proposal.baseHash || hash(proposal.after) !== proposal.afterHash) fail('INVALID_PROPOSAL', '提案数据损坏或不属于此目录');
    return proposal;
  }

  async propose(path: string, after: string, expectedBefore?: string): Promise<FileProposal> {
    validatePath(path); validateContent(path, after);
    const current = await this.snapshot(path, 'write');
    if (expectedBefore !== undefined && current.text !== expectedBefore) fail('FILE_CONFLICT', '生成期间原文件发生变化，请重新读取并生成提案');
    if (current.text === after) fail('NO_CHANGES', '文件内容没有变化');
    const proposal: FileProposal = { id: randomUUID(), path, before: current.text, after, diff: makeDiff(path, current.text, after), baseHash: current.contentHash, afterHash: hash(after), rootKey: current.rootKey, device: current.stat.dev, inode: current.stat.ino, createdAt: new Date().toISOString(), status: 'pending' };
    await this.store(proposal); return proposal;
  }

  private async locked<T>(proposal: FileProposal, action: () => Promise<T>): Promise<T> {
    const { state, rootKey } = await this.context();
    const lockPath = join(state, `${hash(`${rootKey}:${proposal.device}:${proposal.inode}`)}.lock`);
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('FILE_BUSY', '该文件正在处理，或上次任务中断后仍有锁；请检查运行进程'); throw error; }
    try { await lock.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })); return await action(); }
    finally { await lock.close(); await unlink(lockPath); }
  }

  async accept(id: string): Promise<FileProposal> {
    const initial = await this.get(id);
    return this.locked(initial, async () => {
      const proposal = await this.get(id);
      if (proposal.status === 'accepted') return proposal;
      if (proposal.status !== 'pending' && proposal.status !== 'applying') fail('PROPOSAL_CLOSED', '该提案已关闭');
      if (Date.now() - Date.parse(proposal.createdAt) > 86_400_000) fail('PROPOSAL_EXPIRED', '提案已过期，请重新生成');
      const current = await this.snapshot(proposal.path, 'write');
      if (proposal.status === 'applying') {
        if (current.contentHash === proposal.afterHash) { proposal.status = 'accepted'; await this.store(proposal); return proposal; }
        fail('OPERATION_UNCERTAIN', '上次写入中断，原文件未被自动覆盖，请检查后重新生成提案');
      }
      if (current.contentHash !== proposal.baseHash || current.stat.dev !== proposal.device || current.stat.ino !== proposal.inode) fail('FILE_CONFLICT', '原文件已被其它程序修改，请重新读取并预览');
      await writeFile(join(current.state, `${id}.backup`), current.text, { flag: 'wx', mode: 0o600 });
      const temp = join(dirname(current.target), `.ai-notes-${randomUUID()}.tmp`);
      try {
        const handle = await open(temp, 'wx', 0o600);
        try { await handle.writeFile(proposal.after, 'utf8'); await handle.chmod(current.stat.mode & 0o777); await handle.sync(); } finally { await handle.close(); }
        proposal.status = 'applying'; await this.store(proposal);
        // Check after durable metadata writes, not before an asynchronous gap.
        try {
          const beforeReplace = await this.snapshot(proposal.path, 'write');
          if (beforeReplace.contentHash !== proposal.baseHash || beforeReplace.stat.ino !== proposal.inode || beforeReplace.stat.dev !== proposal.device) fail('FILE_CONFLICT', '确认期间原文件发生变化，已停止写入');
        } catch (error) {
          proposal.status = 'pending'; await this.store(proposal);
          throw error;
        }
        await rename(temp, current.target);
        proposal.status = 'accepted'; await this.store(proposal); return proposal;
      } finally { await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }); }
    });
  }

  async reject(id: string): Promise<FileProposal> {
    const initial = await this.get(id);
    return this.locked(initial, async () => {
      const proposal = await this.get(id);
      if (proposal.status !== 'pending') fail('PROPOSAL_CLOSED', '该提案已关闭');
      proposal.status = 'rejected'; await this.store(proposal); return proposal;
    });
  }

  async restore(id: string): Promise<FileProposal> {
    const proposal = await this.get(id);
    if (proposal.status !== 'accepted') fail('PROPOSAL_CLOSED', '只能恢复已接受的修改');
    const current = await this.snapshot(proposal.path);
    if (current.contentHash !== proposal.afterHash) fail('FILE_CONFLICT', '文件后来又被修改，不能直接恢复');
    const inverse = await this.propose(proposal.path, proposal.before, current.text);
    const result = await this.accept(inverse.id);
    proposal.status = 'restored'; await this.store(proposal); return result;
  }
}
