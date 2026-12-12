import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = process.env.CONTEXT_CLI || 'claude';
const rule = '.claude/rules/desktop-runtime.md';
const skill = '.claude/skills/ai-notes-maintain/SKILL.md';
const e2eSkills = ['web', 'desktop', 'android', 'ios'].map(platform => `ai-notes-e2e-${platform}`);
const cases = [
  ['apps/desktop/src/runtime.ts', true],
  ['tests/api/desktop-local.test.ts', true],
  ['packages/core/src/index.ts', false],
];
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const contains = (request, text) => JSON.stringify(request).includes(JSON.stringify(text.trim()).slice(1, -1));
function body(file) {
  const text = readFileSync(resolve(root, file), 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  assert(match, `Missing YAML frontmatter: ${file}`);
  const metadata = parse(match[1]);
  assert(metadata && typeof metadata === 'object');
  return match[2];
}
function respond(response, model, content, index) {
  const tool = content.type === 'tool_use';
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  emit('message_start', { type: 'message_start', message: { id: `msg_${index}`, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  emit('content_block_start', { type: 'content_block_start', index: 0, content_block: tool ? { ...content, input: {} } : { type: 'text', text: '' } });
  emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } : { type: 'text_delta', text: content.text } });
  emit('content_block_stop', { type: 'content_block_stop', index: 0 });
  emit('message_delta', { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  emit('message_stop', { type: 'message_stop' });
  response.end();
}
async function fixture(t, actions, eventCount = 1) {
  const temporary = realpathSync(mkdtempSync(resolve(tmpdir(), 'ai-notes-context-')));
  const project = resolve(temporary, 'project');
  const home = resolve(temporary, 'home');
  mkdirSync(home);
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  for (const file of ['CLAUDE.md', skill, ...e2eSkills.map(name => `.claude/skills/${name}/SKILL.md`), ...(existsSync(resolve(root, rule)) ? [rule] : []), ...cases.map(([file]) => file)]) {
    mkdirSync(dirname(resolve(project, file)), { recursive: true });
    copyFileSync(resolve(root, file), resolve(project, file));
  }
  const eventsPath = resolve(temporary, 'events.jsonl');
  writeFileSync(resolve(temporary, 'settings.json'), JSON.stringify({ autoMemoryEnabled: false,
    hooks: { InstructionsLoaded: [{ hooks: [{ type: 'command', command: [process.execPath, resolve(root, 'scripts/context-hook.mjs'), eventsPath, project].map(quote).join(' '), timeout: 10 }] }] } }));
  let loading;
  const waitForInstructions = () => loading ??= new Promise((accept, reject) => {
    const check = () => {
      if (!existsSync(eventsPath)) return;
      const text = readFileSync(eventsPath, 'utf8').trim();
      if (!text || !text.endsWith('}')) return;
      const records = text.split('\n').map(line => JSON.parse(line));
      if (records.length >= eventCount) { clearTimeout(timer); watcher.close(); accept(records); }
    };
    const watcher = watch(temporary, check);
    const timer = setTimeout(() => { watcher.close(); reject(new Error('Instruction hook acknowledgement timed out')); }, 5000);
    check();
  });
  const requests = [];
  let hookError;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/messages?beta=true') {
      response.writeHead(400); return response.end('Unexpected fixture request');
    }
    let text = '';
    for await (const chunk of request) text += chunk;
    const input = JSON.parse(text);
    requests.push(input);
    const action = actions[requests.length - 1];
    if (!action) await waitForInstructions().catch(error => { hookError = error; });
    respond(response, input.model, action ? { type: 'tool_use', id: `fixture_${requests.length}`, name: action.name,
      input: typeof action.input === 'function' ? action.input(project) : action.input } : { type: 'text', text: 'Local protocol fixture complete.' }, requests.length);
  });
  await new Promise(accept => server.listen(0, '127.0.0.1', accept));
  t.after(() => new Promise(accept => { server.closeAllConnections(); server.close(accept); }));
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG,
    HOME: home, CLAUDE_CONFIG_DIR: resolve(home, '.claude'), ANTHROPIC_API_KEY: 'local-fixture-not-a-credential',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  const expectedVersion = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).config.contextCliVersion;
  const version = execFileSync(cli, ['--version'], { env, cwd: project, encoding: 'utf8', timeout: 15000 });
  assert(version.startsWith(`${expectedVersion} `), `Use context CLI ${expectedVersion}; got ${version.trim()}`);
  const child = spawn(cli, ['-p', 'Execute this local protocol fixture, without any external model.', '--model', 'offline-context-fixture',
    '--setting-sources', 'project', '--settings', resolve(temporary, 'settings.json'), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', 'Read,Skill', '--allowedTools', 'Read,Skill', '--permission-mode', 'dontAsk', '--no-session-persistence',
    '--max-turns', String(actions.length + 2), '--output-format', 'stream-json', '--verbose'],
  { cwd: project, env, timeout: 45000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let output = '';
  let diagnostic = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('close', accept); });
  assert.equal(code, 0, diagnostic);
  const messages = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(messages.at(-1).is_error, false);
  assert.equal(requests.length, actions.length + 1);
  if (hookError) throw hookError;
  const events = await waitForInstructions();
  assert(events.some(event => event.file === 'CLAUDE.md' && event.reason === 'session_start'));
  return { requests, events, messages, project };
}
for (const [file, expected] of cases) {
  test(`real CLI loads the desktop rule only for matching path ${file}`, { timeout: 65000 }, async t => {
    const { requests, events } = await fixture(t, [{ name: 'Read', input: project => ({ file_path: resolve(project, file), limit: 1 }) }], expected ? 2 : 1);
    assert(contains(requests[0], readFileSync(resolve(root, 'CLAUDE.md'), 'utf8')));
    assert.equal(events.some(event => event.file === rule && event.reason === 'path_glob_match' && event.trigger === file), expected,
      `Actual instruction-loading events: ${JSON.stringify(events)}`);
    if (existsSync(resolve(root, rule))) {
      assert.equal(contains(requests[0], body(rule)), false);
      assert.equal(contains(requests[1], body(rule)), expected);
    }
  });
}
test('real CLI discovers the project skill and loads its body only after invocation', { timeout: 65000 }, async t => {
  const { requests, messages } = await fixture(t, [{ name: 'Skill', input: { skill: 'ai-notes-maintain' } }]);
  assert(messages.find(message => message.subtype === 'init').skills.includes('ai-notes-maintain'));
  assert.equal(contains(requests[0], body(skill)), false);
  assert.equal(contains(requests[1], body(skill)), true);
});
test('four platform skills are visible and their bodies load only when selected', { timeout: 65000 }, async t => {
  const { requests, messages } = await fixture(t, e2eSkills.map(skill => ({ name: 'Skill', input: { skill } })));
  const discovered = messages.find(message => message.subtype === 'init').skills;
  for (const [index, skill] of e2eSkills.entries()) {
    assert(discovered.includes(skill), `Missing project skill: ${skill}`);
    const instructions = body(`.claude/skills/${skill}/SKILL.md`);
    assert.equal(contains(requests[index], instructions), false, `${skill} loaded too early`);
    assert.equal(contains(requests[index + 1], instructions), true, `${skill} did not load`);
  }
});
test('the read-only real CLI toolset rejects shell execution without its side effect', { timeout: 65000 }, async t => {
  const { requests, messages, project } = await fixture(t, [{ name: 'Bash', input: project => ({ command: `touch ${quote(resolve(project, 'unexpected-write'))}` }) }]);
  assert.deepEqual(messages.find(message => message.subtype === 'init').tools.sort(), ['Read', 'Skill']);
  assert.equal(existsSync(resolve(project, 'unexpected-write')), false);
  assert(requests[1].messages.some(message => message.role === 'user' && Array.isArray(message.content)
    && message.content.some(block => block.type === 'tool_result' && block.is_error)));
});
