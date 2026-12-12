import argparse
import importlib.util
import hashlib
import json
import os
import pathlib
import re
import shutil
import stat
import subprocess
import sys
import zipfile

parser = argparse.ArgumentParser(description='Validate a GitHub packaging run and its actual downloaded applications using an explicitly selected repository and account')
parser.add_argument('--repo', required=True, metavar='OWNER/REPO', help='GitHub repository to validate; no default repository')
parser.add_argument('--github-user', required=True, metavar='LOGIN', help='Stored github.com account to use; no ambient token or account fallback')
parser.add_argument('--report-directory', required=True)
parser.add_argument('--expected-sha', required=True)
parser.add_argument('--run-id', required=True)
args = parser.parse_args()
login_pattern = r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?'
if not re.fullmatch(login_pattern, args.github_user): parser.error('Expected a GitHub account login')
if not re.fullmatch(login_pattern + r'/[A-Za-z0-9_.-]{1,100}', args.repo) or args.repo.split('/')[1] in ('.', '..'): parser.error('Expected a GitHub repository in OWNER/REPO form')
if not re.fullmatch(r'[a-f0-9]{40}', args.expected_sha): parser.error('Expected a full lowercase SHA')
if not re.fullmatch(r'[1-9][0-9]*', args.run_id): parser.error('Expected a numeric GitHub run ID')
script_directory = pathlib.Path(__file__).resolve().parent
root = pathlib.Path(args.report_directory).absolute()
if not root.parent.is_dir() or root.parent.resolve() != root.parent: parser.error('Report parent must already exist and contain no symlinks')
if root == script_directory or root in script_directory.parents or script_directory in root.parents: parser.error('Keep scripts and downloaded data in separate directory trees')
if root.exists(): parser.error('Report directory must be new and absent; existing evidence is never overwritten')
root.mkdir(mode=0o700)
repository = args.repo
sha = args.expected_sha
stage = 'github-authentication'

def save(name, value):
    (root / name).write_text(json.dumps(value, indent=2))

def command_json(command, environment, timeout=60):
    result = subprocess.run(command, env=environment, capture_output=True, timeout=timeout)
    if result.returncode: raise RuntimeError('Authenticated GitHub metadata request failed')
    return json.loads(result.stdout)

def check_outer_entries(bundle):
    entries = bundle.infolist()
    if len(entries) > 100000 or sum(entry.file_size for entry in entries) > 16 * 1024**3: raise ValueError('Outer archive exceeds bounded extraction limits')
    seen = set()
    for entry in entries:
        value = entry.filename.rstrip('/')
        if entry.orig_filename != entry.filename or not value or value.startswith('/') or '\\' in value or ':' in value or any(ord(c) < 32 or ord(c) == 127 for c in value): raise ValueError('Unsafe outer archive path')
        parts = value.split('/')
        if any(part in ('', '.', '..') for part in parts) or value.casefold() in seen: raise ValueError('Duplicate or unsafe outer archive path')
        seen.add(value.casefold())
        mode = entry.external_attr >> 16
        if stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR) or stat.S_ISLNK(mode): raise ValueError('Special outer archive entry')
    return entries

try:
    token_environment = {key: value for key, value in os.environ.items() if key not in ('GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN')}
    account_token = subprocess.run(['gh', 'auth', 'token', '--hostname', 'github.com', '--user', args.github_user], env=token_environment, capture_output=True, timeout=30)
    if account_token.returncode or not account_token.stdout.strip(): raise RuntimeError('Selected GitHub account authentication unavailable; no fallback account is allowed')
    environment = dict(token_environment)
    environment['GH_TOKEN'] = account_token.stdout.decode().strip()
    environment['GH_HOST'] = 'github.com'
    stage = 'workflow-provenance'
    workflow = command_json(['gh', 'run', 'view', args.run_id, '--repo', repository, '--json', 'databaseId,headSha,url,status,conclusion,jobs,event,workflowName'], environment)
    save('workflow-run.json', workflow)
    if str(workflow['databaseId']) != args.run_id or workflow['headSha'] != sha or workflow['status'] != 'completed' or workflow['conclusion'] != 'success' or len(workflow['jobs']) != 5 or any(job['conclusion'] != 'success' for job in workflow['jobs']): raise ValueError('Expected matching SHA and exactly five successful completed packaging jobs')
    if workflow['workflowName'] != 'Downloadable Web and Desktop packages': raise ValueError('Unexpected workflow identity')
    metadata = command_json(['gh', 'api', f'repos/{repository}/actions/runs/{args.run_id}/artifacts?per_page=100'], environment)
    save('ci-artifacts.json', metadata)
    expected_names = {f'ai-notes-web-linux-amd64-{sha}', f'ai-notes-desktop-macos-arm64-{sha}', f'ai-notes-desktop-macos-x64-{sha}'}
    all_artifacts = metadata['artifacts']
    artifacts = [item for item in all_artifacts if item['name'] not in ('verification-evidence', 'clean-machine-evidence')]
    if metadata['total_count'] != len(all_artifacts) or len(all_artifacts) not in (3, 4, 5) or len(artifacts) != 3 or {item['name'] for item in artifacts} != expected_names: raise ValueError('Expected exactly the three complete distribution artifacts and optional verification evidence for the requested SHA')
    for item in artifacts:
        if item.get('expired') or not re.fullmatch(r'sha256:[a-f0-9]{64}', item.get('digest', '')) or not isinstance(item['id'], int) or item['id'] <= 0: raise ValueError('Missing valid artifact identity, digest or retention')
        run = item.get('workflow_run')
        if run and (str(run['id']) != args.run_id or run.get('head_sha', sha) != sha): raise ValueError('Artifact run provenance mismatch')
    (root / 'attempts').mkdir()
    (root / 'ci-archives').mkdir()
    stage = 'streaming-artifact-acceptance'
    def download(item):
        attempt = root / 'attempts' / item['name']
        attempt.mkdir()
        (attempt / 'downloads-verified').mkdir()
        directory = root / 'ci-archives' / item['name']
        directory.mkdir()
        archive = directory / 'artifact.zip'
        with archive.open('xb') as output:
            result = subprocess.run(['gh', 'api', f'repos/{repository}/actions/artifacts/{item["id"]}/zip'], env=environment, stdout=output, stderr=subprocess.PIPE, timeout=1500)
        if result.returncode: raise RuntimeError('Selected-account artifact download failed')
        digest = hashlib.sha256()
        with archive.open('rb') as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b''): digest.update(chunk)
        if 'sha256:' + digest.hexdigest() != item['digest']: raise ValueError('GitHub outer artifact digest mismatch')
        output = attempt / 'downloads-verified' / item['name']
        output.mkdir()
        with zipfile.ZipFile(archive) as bundle:
            entries = check_outer_entries(bundle)
            for entry in entries:
                target = output / entry.filename
                if entry.is_dir(): target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with bundle.open(entry) as source, target.open('xb') as destination: shutil.copyfileobj(source, destination)
        print('Downloaded and digest-verified ' + item['name'], flush=True)
        result = {'artifact': item['name'], 'archive': str(archive), 'digest': item['digest'], 'directory': str(output), 'root': str(attempt)}
        (attempt / 'outer-download-report.json').write_text(json.dumps(result, indent=2))
        return result
    def prepare(item):
        downloaded = download(item)
        attempt = pathlib.Path(downloaded['root'])
        with (attempt / 'inspection.log').open('w') as log:
            subprocess.run(['python3', '-I', str(script_directory / 'inspect-extract.py'), str(attempt), sha], check=True, timeout=300, stdout=log, stderr=subprocess.STDOUT)
        print('Safely extracted ' + item['name'] + '; starting its runtime immediately', flush=True)
        return downloaded
    def runtime(item, downloaded):
        attempt = pathlib.Path(downloaded['root'])
        web_artifact = item['name'].startswith('ai-notes-web-')
        command = ['node', str(script_directory / ('web-runtime.mjs' if web_artifact else 'desktop-runtime.mjs')), str(attempt), sha]
        if not web_artifact: command.append('arm64' if '-macos-arm64-' in item['name'] else 'x64')
        result = subprocess.run(command, timeout=1200)
        if web_artifact:
            paths = list(attempt.glob('web-runtime-*/report.json'))
            if len(paths) != 1: raise ValueError('Expected exactly one Web runtime attempt')
            web = json.loads(paths[0].read_text())
            return {'passed': result.returncode == 0 and web['passed'], 'web': web, 'webReport': str(paths[0])}
        desktop = json.loads((attempt / 'desktop-report.json').read_text())
        return {'passed': result.returncode == 0 and desktop['passed'], 'desktop': desktop}
    scheduler_spec = importlib.util.spec_from_file_location('artifact_scheduler', script_directory / 'scheduler.py')
    scheduler = importlib.util.module_from_spec(scheduler_spec)
    scheduler_spec.loader.exec_module(scheduler)
    attempts = scheduler.accept_artifacts(artifacts, prepare, runtime, max_workers=3)
    save('artifact-attempts.json', attempts)
    downloads = [item['prepared'] for item in attempts if 'prepared' in item]
    validated = len(downloads) == 3
    save('outer-download-report.json', {'passed': validated, 'headSHA': sha, 'runID': args.run_id, 'artifacts': downloads})
    artifact_checks = [check for item in downloads for check in json.loads((pathlib.Path(item['root']) / 'artifact-report.json').read_text())['checks']]
    save('artifact-report.json', {'passed': validated, 'headSHA': sha, 'checks': artifact_checks})
    runtimes = [item['runtime'] for item in attempts if 'runtime' in item]
    web_runtime = next((item for item in runtimes if 'web' in item), {})
    web = web_runtime.get('web', {})
    desktop_results = [result for item in runtimes if 'desktop' in item for result in item['desktop']['results']]
    desktop = {'passed': len(desktop_results) == 2 and all(item['passed'] for item in desktop_results), 'expectedSHA': sha, 'automaticRetries': 0, 'results': desktop_results}
    save('desktop-report.json', desktop)
    passed = all(item['passed'] for item in attempts) and validated and web.get('passed') is True and desktop['passed'] and web.get('revision') == sha and len(web.get('checks', [])) == 12 and {item['arch'] for item in desktop_results} == {'arm64', 'x64'} and all(item['expectedSHA'] == sha and item['firstAttemptPassed'] and item['attempts'] == 1 and item['automaticRetries'] == 0 and item['realModelCalls'] == 0 for item in desktop_results) and web.get('realModelCalls') == 0
    report = {'passed': passed, 'headSHA': sha, 'runID': args.run_id, 'runURL': workflow['url'], 'jobsPassed': 5, 'artifactTypes': 3, 'realModelCalls': 0, 'automaticRetries': 0, 'firstAttemptPassed': passed, 'webRuntimeChecks': len(web.get('checks', [])), 'webReport': web_runtime.get('webReport'), 'desktopReport': str(root / 'desktop-report.json'), 'artifactReport': str(root / 'artifact-report.json'), 'outerDigestReport': str(root / 'outer-download-report.json'), 'artifactAttempts': str(root / 'artifact-attempts.json'), 'preservedResources': web.get('resources'), 'limitations': ['Unsigned and unnotarized macOS development apps; formal installation, Gatekeeper and distribution are not verified', 'No paid models, real GitHub OAuth or production HTTPS acceptance', 'Linux amd64 image uses Docker emulation and x64 macOS may use Rosetta on an arm64 host; first failures are retained without automatic retries']}
    save('report.json', report)
    print(('PASS' if passed else 'FAIL') + ' actual CI artifact acceptance; report: ' + str(root / 'report.json'), flush=True)
    if not passed: sys.exit(1)
except Exception as error:
    save('pipeline-failure.json', {'passed': False, 'headSHA': sha, 'runID': args.run_id, 'stage': stage, 'errorType': type(error).__name__, 'message': str(error)[:500], 'automaticRetries': 0})
    print('FAIL stage=' + stage + '; evidence: ' + str(root / 'pipeline-failure.json'), flush=True)
    sys.exit(1)
