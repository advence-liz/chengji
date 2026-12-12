import { spawnSync } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function transferEnvironment(parent: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  const allowed = /^(path|home|tmpdir|lang|display|xauthority|systemroot|windir|userprofile|localappdata|appdata|temp|tmp|programdata|comspec)$/i;
  for (const [key, value] of Object.entries(parent)) if (allowed.test(key) && value) env[key] = value;
  return { ...env, AI_NOTES_ENABLE_MODEL: '0', LANGSMITH_TRACING: 'false', LANGSMITH_TRACING_V2: 'false', LANGCHAIN_TRACING_V2: 'false', OTEL_ENABLED: 'false', LANGSMITH_OTEL_ENABLED: 'false', LANGCHAIN_OTEL_ENABLED: 'false' };
}

export function packagedTransferExecutable(application: string) {
  if (process.platform === 'win32' && process.arch === 'x64' && /[\\/]AI Notes\.exe$/i.test(application)) return application;
  if (process.platform === 'darwin' && application.endsWith('.app')) return join(application, 'Contents', 'MacOS', 'AI Notes');
  throw new Error('Expected a packaged macOS .app or Windows x64 AI Notes.exe for this host');
}

export async function transferDesktopData(args: string[], parent = process.env) {
  const [mode, ...options] = args;
  if (!['backup', 'restore'].includes(mode)) throw new Error('Choose backup or restore; use --help');
  const values: Record<string, string> = {};
  const allowed = ['--app', '--profile', mode === 'backup' ? '--output' : '--from'];
  for (let index = 0; index < options.length; index += 2) {
    const key = options[index]; const value = options[index + 1];
    if (!allowed.includes(key) || values[key] || !value || !isAbsolute(value)) throw new Error('Explicit unique absolute paths are required; use --help');
    values[key] = value;
  }
  if (allowed.some(key => !values[key])) throw new Error('Missing required path; use --help');
  if (mode === 'restore') {
    const existing = await lstat(values['--profile']).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
    if (existing) throw new Error('Restore profile must not exist; no existing user data will be overwritten');
  }
  const executable = packagedTransferExecutable(values['--app']);
  if (!(await lstat(executable)).isFile()) throw new Error('Expected a regular packaged AI Notes executable');
  const argument = mode === 'backup' ? values['--output'] : values['--from'];
  const result = spawnSync(executable, [`--user-data-dir=${values['--profile']}`, `--ai-notes-workspace-${mode}=${argument}`], {
    env: transferEnvironment(parent), timeout: 310_000, encoding: 'utf8', maxBuffer: 1024 * 1024,
  });
  if (result.status !== 0 || result.error || result.signal) throw new Error('Desktop transfer failed; close the selected profile and check the explicit source/new destination paths');
  const receipt = result.stdout.split('\n').find(line => {
    try { const value = JSON.parse(line); return value.workspaceTransfer === mode && value.status === 'passed' && Number.isSafeInteger(value.files) && value.files > 0; } catch { return false; }
  });
  if (!receipt) throw new Error('Application did not acknowledge workspace transfer; use a current package');
  return JSON.parse(receipt) as { workspaceTransfer: string; status: string; files: number };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log('Usage: pnpm exec tsx scripts/desktop-data.ts backup --app <absolute .app or Windows x64 AI Notes.exe> --profile <closed profile> --output <new backup directory>\n       pnpm exec tsx scripts/desktop-data.ts restore --app <absolute .app or Windows x64 AI Notes.exe> --profile <new nonexistent profile> --from <backup directory>\nPackaged macOS or Windows x64 application required. The application acquires its profile lock before copying the closed PGlite workspace. Backups include notes, assets, versions, conversations and memories; not API keys, browser sessions or original-file permissions/history. Protect private backups. SHA256 detects corruption, not authenticity; restore only trusted backups. Database format is pinned to PGlite 0.6.3. Never copy an open workspace or overwrite an existing profile.');
  else try { console.log(JSON.stringify(await transferDesktopData(process.argv.slice(2)))); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Desktop transfer failed'); process.exitCode = 1; }
}
