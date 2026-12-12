import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import browserConfig from '../playwright.config.ts';

const root = resolve(import.meta.dirname, '..');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');
const pkg = JSON.parse(read('package.json'));

describe('portable maintenance contract', () => {
  it('uses the user-cache Chromium installed without sudo unless a browser is explicitly selected', () => {
    expect(browserConfig.use?.channel).toBe(process.env.AI_NOTES_TEST_BROWSER ?? 'chromium');
  });

  it('exposes cold installation, actual doctor, context and data migration commands from the repository', () => {
    expect(pkg.scripts.bootstrap).toBe('node scripts/setup.ts bootstrap');
    expect(pkg.scripts.doctor).toBe('node scripts/setup.ts doctor');
    expect(pkg.scripts['test:context']).toBe('node --test scripts/context.test.mjs');
    expect(pkg.config.contextCliVersion).toBe('2.1.337');
    expect(pkg.scripts['desktop:data']).toBe('tsx scripts/desktop-data.ts');
  });

  it('invokes the project doctor explicitly instead of the pnpm builtin of the same name', () => {
    expect(read('.github/workflows/verify.yml')).toContain('run: pnpm run doctor');
    expect(read('scripts/container-check.sh')).toContain('pnpm run doctor');
    const doctor = spawnSync('pnpm', ['run', 'doctor', '--structural'], { cwd: root, encoding: 'utf8', timeout: 20_000 });
    expect(doctor.status, doctor.stderr).toBe(0);
    expect(doctor.stdout).toContain('"scope": "structure-only"');
    expect(doctor.stdout).toContain('"id": "knowledge"');
  });

  it('keeps downloaded artifact drivers in versioned source rather than personal data', () => {
    for (const name of ['pipeline.py', 'inspect-extract.py', 'web-runtime.mjs', 'desktop-runtime.mjs', 'scheduler.py']) {
      expect(existsSync(resolve(root, 'scripts/artifact-acceptance', name)), name).toBe(true);
    }
    expect(read('scripts/artifact-acceptance/pipeline.py')).toContain('scheduler.accept_artifacts(artifacts, prepare, runtime, max_workers=3)');
    expect(read('scripts/artifact-acceptance/pipeline.py')).not.toContain('pool.map(download, artifacts)');
  });

  it.each([
    [],
    ['--repo', 'sample-owner/sample-repo'],
    ['--github-user', 'sample-user'],
    ['--repo', 'https://github.com/sample-owner/sample-repo', '--github-user', 'sample-user'],
    ['--repo', 'sample-owner/../sample-repo', '--github-user', 'sample-user'],
    ['--repo', 'sample-owner/sample-repo', '--github-user', '--other-account'],
    ['--repo', 'sample-owner/sample-repo', '--github-user', 'invalid/user'],
  ])('requires explicit valid artifact repository and account before creating evidence: %j', (...identity) => {
    const directory = mkdtempSync(resolve(tmpdir(), 'ai-notes-pipeline-input-'));
    const evidence = resolve(directory, 'evidence');
    try {
      const result = spawnSync('python3', ['-I', resolve(root, 'scripts/artifact-acceptance/pipeline.py'),
        '--report-directory', evidence, '--expected-sha', 'a'.repeat(40), '--run-id', '123', ...identity],
      { encoding: 'utf8', timeout: 10_000 });
      expect(result.status, result.stderr).toBe(2);
      expect(existsSync(evidence)).toBe(false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it.each(['available', 'unavailable'])('uses only the caller-selected artifact account without exposing its token: %s', mode => {
    const directory = mkdtempSync(resolve(tmpdir(), 'ai-notes-pipeline-auth-'));
    try {
      const result = spawnSync('python3', ['-I', '-c', `
import contextlib, io, json, os, pathlib, runpy, subprocess, sys
from unittest.mock import patch
script, directory, mode = sys.argv[1:]
evidence = pathlib.Path(directory).resolve() / 'evidence'
calls = []
token = 'synthetic-token-never-output'
def run(command, **kwargs):
    calls.append(command)
    environment = kwargs['env']
    if command[:3] == ['gh', 'auth', 'token']:
        assert command == ['gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'sample-user'], command
        assert all(key not in environment for key in ('GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'))
        return subprocess.CompletedProcess(command, 0 if mode == 'available' else 1, stdout=token.encode() if mode == 'available' else b'', stderr=b'')
    assert mode == 'available'
    assert environment['GH_TOKEN'] == token
    assert environment['GH_HOST'] == 'github.com'
    assert all(key not in environment for key in ('GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'))
    assert command == ['gh', 'run', 'view', '123', '--repo', 'sample-owner/sample-repo', '--json', 'databaseId,headSha,url,status,conclusion,jobs,event,workflowName'], command
    # Wrong revision must still fail provenance before any artifact download/runtime.
    workflow = {'databaseId': 123, 'headSha': 'b' * 40, 'status': 'completed', 'conclusion': 'success', 'jobs': []}
    return subprocess.CompletedProcess(command, 0, stdout=json.dumps(workflow).encode(), stderr=b'')
sys.argv = [script, '--repo', 'sample-owner/sample-repo', '--github-user', 'sample-user', '--report-directory', str(evidence), '--expected-sha', 'a' * 40, '--run-id', '123']
output = io.StringIO()
with patch.dict(os.environ, {key: 'ambient-secret' for key in ('GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN')}), patch('subprocess.run', side_effect=run), contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
    try:
        runpy.run_path(script, run_name='__main__')
    except SystemExit as error:
        assert error.code == 1, error.code
report = json.loads((evidence / 'pipeline-failure.json').read_text())
assert report['stage'] == ('workflow-provenance' if mode == 'available' else 'github-authentication'), report
assert len(calls) == (2 if mode == 'available' else 1), calls
for text in [output.getvalue(), *(path.read_text() for path in evidence.rglob('*.json'))]:
    assert token not in text and 'ambient-secret' not in text, text
`, resolve(root, 'scripts/artifact-acceptance/pipeline.py'), directory, mode], { encoding: 'utf8', timeout: 10_000 });
      expect(result.status, result.stderr).toBe(0);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('passes the verified artifact architecture to every bounded desktop smoke startup', () => {
    const driver = read('scripts/artifact-acceptance/desktop-runtime.mjs');
    expect(driver.match(/AI_NOTES_DESKTOP_TEST_ARCH: arch/g)).toHaveLength(3);
    for (const name of ['standalone', 'migration', 'native']) {
      const smoke = read(`apps/desktop/src/${name}.smoke.ts`);
      expect(smoke).toContain('smokeStartupTimeout(process.env.AI_NOTES_DESKTOP_TEST_ARCH, process.arch)');
      expect(smoke).toContain('timeout: startupTimeout');
      expect(smoke).not.toContain('.firstWindow()');
    }
    expect(read('apps/desktop/src/main.ts')).toContain('modelEnvironment(), app.runningUnderARM64Translation)');
  });

  it('opens desktop media uploads through user-facing buttons instead of bypassing their busy state', () => {
    const smoke = read('apps/desktop/src/standalone.smoke.ts');
    expect(/getByLabel\('选择(?:图片|录音)'/.test(smoke)).toBe(false);
    expect(smoke.match(/waitForEvent\('filechooser'/g)).toHaveLength(2);
    for (const name of ['插入图片', '上传录音']) expect(smoke).toContain(`getByRole('button', { name: '${name}', exact: true }).click({ timeout: startupTimeout })`);
  });

  it('runs only the requested downloaded desktop architecture and isolates file UI output', () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'ai-notes-artifact-arch-'));
    try {
      const sha = 'a'.repeat(40);
      writeFileSync(resolve(directory, 'artifact-report.json'), JSON.stringify({ passed: true, headSHA: sha }));
      const result = spawnSync('node', [resolve(root, 'scripts/artifact-acceptance/desktop-runtime.mjs'), directory, sha, 'x64'], { encoding: 'utf8', timeout: 10_000 });
      expect(result.status).toBe(1);
      const report = JSON.parse(readFileSync(resolve(directory, 'desktop-report.json'), 'utf8'));
      expect(report.results.map((item: { arch: string }) => item.arch)).toEqual(['x64']);
      expect(report.results[0]).toMatchObject({ passed: false, failure: { stage: 'architecture' } });
      expect(read('apps/desktop/src/native.smoke.ts')).toContain("process.env.AI_NOTES_DESKTOP_TEST_OUTPUT ?? path.join(project, 'dist')");
      expect(read('scripts/artifact-acceptance/desktop-runtime.mjs')).toContain('AI_NOTES_DESKTOP_TEST_OUTPUT: output');
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it.each([
    ['ready branches advance', `
from threading import Event
slow_started, fast_finished = Event(), Event()
def prepare(item):
    if item['name'] == 'slow':
        slow_started.set()
        assert fast_finished.wait(2), 'fast runtime blocked by slow download'
    else:
        assert slow_started.wait(2)
    return item['name']
def runtime(item, prepared):
    assert prepared == item['name']
    if prepared == 'fast': fast_finished.set()
    return {'passed': True}
results = scheduler.accept_artifacts([{'name': 'slow'}, {'name': 'fast'}], prepare, runtime)
assert all(item['passed'] for item in results), results
assert [item['artifact'] for item in results] == ['slow', 'fast']
`],
    ['invalid branches never launch', `
launched = []
def prepare(item):
    if item['name'] == 'corrupt': raise ValueError('checksum mismatch')
    return item['name']
def runtime(item, prepared):
    launched.append(prepared)
    if prepared == 'crash': raise RuntimeError('runtime failure')
    return {'passed': True}
results = scheduler.accept_artifacts([{'name': name} for name in ['corrupt', 'good', 'crash']], prepare, runtime)
assert [item['passed'] for item in results] == [False, True, False], results
assert 'corrupt' not in launched
assert results[0]['failure']['stage'] == 'validation'
assert results[2]['failure']['stage'] == 'runtime'
`],
    ['concurrency is bounded', `
from threading import Barrier, Lock
barrier, lock = Barrier(2), Lock()
active = peak = 0
def prepare(item):
    global active, peak
    with lock:
        active += 1
        peak = max(peak, active)
    return item['name']
def runtime(item, prepared):
    global active
    barrier.wait(timeout=2)
    with lock: active -= 1
    return {'passed': True}
results = scheduler.accept_artifacts([{'name': str(i)} for i in range(4)], prepare, runtime, max_workers=2)
assert all(item['passed'] for item in results), results
assert peak == 2, peak
`],
  ])('streams artifact validation and execution: %s', (_name, body) => {
    const result = spawnSync('python3', ['-I', '-c', `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('artifact_scheduler', sys.argv[1])
scheduler = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scheduler)
${body}
`, resolve(root, 'scripts/artifact-acceptance/scheduler.py')], { encoding: 'utf8', timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each(['traversal', 'symlink', 'duplicate', 'special', 'checksum'])('rejects a downloaded %s archive before extraction or execution', mode => {
    const directory = mkdtempSync(resolve(tmpdir(), 'ai-notes-artifact-contract-'));
    try {
      const fixture = spawnSync('python3', ['-I', '-c', `
import hashlib, pathlib, stat, sys, zipfile
root, mode = pathlib.Path(sys.argv[1]), sys.argv[2]
package = root / 'downloads-verified' / 'desktop-arm64'
package.mkdir(parents=True)
archive = package / 'package.zip'
with zipfile.ZipFile(archive, 'w') as output:
    if mode == 'traversal': output.writestr('../escaped', 'not allowed')
    elif mode == 'symlink':
        entry = zipfile.ZipInfo('link'); entry.create_system = 3
        entry.external_attr = (stat.S_IFLNK | 0o777) << 16
        output.writestr(entry, '../../escaped')
    elif mode == 'duplicate':
        output.writestr('File', 'first'); output.writestr('file', 'second')
    elif mode == 'special':
        entry = zipfile.ZipInfo('device'); entry.create_system = 3
        entry.external_attr = (stat.S_IFCHR | 0o600) << 16
        output.writestr(entry, '')
    else: output.writestr('ordinary', 'synthetic archive')
digest = '0' * 64 if mode == 'checksum' else hashlib.sha256(archive.read_bytes()).hexdigest()
(package / 'SHA256SUMS').write_text(digest + '  package.zip\\n')
`, directory, mode], { encoding: 'utf8', timeout: 10_000 });
      expect(fixture.status, fixture.stderr).toBe(0);
      const result = spawnSync('python3', ['-I', resolve(root, 'scripts/artifact-acceptance/inspect-extract.py'), directory, 'a'.repeat(40)], { encoding: 'utf8', timeout: 10_000 });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Unsafe archive|Escaping symlink|Duplicate archive|Special archive|Checksum mismatch/);
      expect(existsSync(resolve(directory, 'escaped'))).toBe(false);
      expect(existsSync(resolve(directory, 'artifact-report.json'))).toBe(false);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('supplies Compose configuration tooling and the default test database role without mounting a Docker daemon', () => {
    const image = read('scripts/clean-room.Dockerfile');
    expect(image).toContain('COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker');
    expect(image).toContain('/usr/local/libexec/docker/cli-plugins/docker-compose');
    const fixture = read('scripts/container-check.sh');
    expect(fixture).toContain('-U postgres --auth=trust');
    expect(fixture).toContain('postgresql://postgres@127.0.0.1:55439/ainotes');
    expect(fixture).not.toContain('docker.sock');
  });

  it('sets a UTF-8 locale in the clean browser image so Chinese downloads retain their filenames', () => {
    const image = read('scripts/clean-room.Dockerfile');
    expect(image).toMatch(/^ENV .*\bLANG=C\.UTF-8(?:\s|$)/m);
    expect(image).toMatch(/^ENV .*\bLC_ALL=C\.UTF-8(?:\s|$)/m);
  });

  it('runs a separate no-cache clean-machine job and retains its failure evidence', () => {
    const workflow = read('.github/workflows/verify.yml');
    expect(workflow).toContain('clean-machine:');
    expect(workflow).toContain('docker build --no-cache');
    expect(workflow).toContain('scripts/clean-room.Dockerfile');
    expect(workflow).toContain('docker cp');
    expect(workflow).toContain('if: always()');
  });
});
