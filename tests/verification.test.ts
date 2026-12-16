import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireVerificationSlot, manualChecks, runVerification, verificationEnvironment, verificationSteps } from '../scripts/verify.ts';

describe('project verification contract', () => {
  it('maps conversational forget and memory query visibility to browser and explicit Desktop acceptance', () => {
    expect(verificationSteps.find(step => step.id === 'web-browser')?.flows).toEqual(expect.arrayContaining(['memory-forget', 'memory-query-visibility']));
    expect(manualChecks.find(check => check.id === 'desktop')?.requirements.join(' ')).toContain('tests/desktop-memory-correction.smoke.ts --forget');
  });
  it('maps conversational memory correction to real browser and explicit packaged acceptance',()=>{
    expect(verificationSteps.find(step=>step.id==='web-browser')?.flows).toContain('memory-correction');
    expect(manualChecks.find(check=>check.id==='desktop')?.requirements.join(' ')).toContain('tests/desktop-memory-correction.smoke.ts');
    expect(existsSync(resolve('tests/desktop-memory-correction.smoke.ts'))).toBe(true);
  });
  it('maps completed Worker recovery without enabling paid package acceptance in the default gate',()=>{
    expect(verificationSteps.find(step=>step.id==='unit')?.flows).toContain('completed-worker-recovery');
    const desktop=manualChecks.find(check=>check.id==='desktop')?.requirements.join(' ');
    expect(desktop).toContain('tests/desktop-stream-paid.smoke.ts --paid');expect(desktop).toContain('--reconcile');
    expect(verificationSteps.some(step=>step.args.some(arg=>arg.includes('desktop-stream-paid')))).toBe(false);
  });
  it('maps desktop streaming IPC to behavior tests and explicit native acceptance',()=>{
    expect(verificationSteps.find(step=>step.id==='unit')?.flows).toContain('desktop-streaming');
    expect(manualChecks.find(check=>check.id==='desktop')?.requirements.join(' ')).toContain('tests/desktop-stream.smoke.ts');
    expect(existsSync(resolve('tests/desktop-stream-ipc.test.ts'))).toBe(true);
  });
  it('maps grounded complete schedule checks to behavioral and browser gates',()=>{
    for(const id of ['unit','web-browser'])expect(verificationSteps.find(step=>step.id===id)?.flows).toContain('schedule-verification');
    expect(existsSync(resolve('tests/e2e/schedule-verification.spec.ts'))).toBe(true);
  });
  it('maps streaming text, Worker lifecycle and nonstream fallback to behavioral and browser gates',()=>{
    for(const id of ['unit','web-browser'])expect(verificationSteps.find(step=>step.id===id)?.flows).toContain('agent-streaming');
    expect(existsSync(resolve('tests/e2e/streaming-chat.spec.ts'))).toBe(true);
  });
  it('maps master-worker delegation to both behavioral and real browser gates', () => {
    for (const id of ['unit', 'web-browser']) expect(verificationSteps.find(step => step.id === id)?.flows).toContain('master-worker');
  });
  it('maps native inference lifecycle and project privacy to explicit nonpaid checks', () => {
    expect(verificationSteps.find(step => step.id === 'unit')?.flows).toEqual(expect.arrayContaining(['semantic-native-lifecycle', 'project-privacy']));
    expect(manualChecks.find(check => check.id === 'offline-semantic')?.requirements.join(' ')).toContain('tests/semantic-native-lifecycle.test.ts');
    expect(manualChecks.find(check => check.id === 'offline-semantic')?.requirements.join(' ')).toContain('AI_NOTES_SEMANTIC_PACKAGE_ACCEPTANCE=1');
  });
  it('lists nonpaid packaged DOCX/PDF download acceptance independently from paid model journeys', () => {
    expect(manualChecks.find(check => check.id === 'desktop')?.requirements.join(' ')).toContain('standalone.smoke.ts --exports');
  });
  it('maps server management, followups, exact citations and file processing to real API and browser journeys', () => {
    const flows = ['runtime-management', 'skill-packages', 'task-followups', 'source-citations', 'resumable-upload', 'file-provenance', 'document-export'];
    for (const id of ['unit', 'web-browser']) expect(verificationSteps.find(step => step.id === id)?.flows).toEqual(expect.arrayContaining(flows));
    expect(verificationSteps.find(step => step.id === 'unit')?.flows).toContain('desktop-discovery');
  });
  it('maps personal files, source-backed tools, and skill reuse to API and browser gates', () => {
    const flows = ['file-organization','document-library','library-bundle','workspace-tools','personal-skills'];
    for (const id of ['unit','web-browser']) expect(verificationSteps.find(step => step.id === id)?.flows).toEqual(expect.arrayContaining(flows));
  });
  it('maps durable tasks, extraction, sandbox artifacts and local browsing without claiming device acceptance', () => {
    expect(verificationSteps.find(step => step.id==='unit')?.flows).toEqual(expect.arrayContaining(['background-tasks','document-extraction','script-sandbox','generated-files','local-browse']));
    expect(verificationSteps.find(step => step.id==='web-browser')?.flows).toEqual(expect.arrayContaining(['background-tasks','generated-files']));
  });
  it('maps unified inventory, history, selection, and durable approvals without confusing offline vectors with paid evaluation', () => {
    const flows = ['unified-materials', 'library-versions', 'selection-editing', 'tables', 'conversation-controls', 'multi-source-contexts', 'durable-approvals', 'semantic-search'];
    for (const id of ['unit', 'web-browser']) expect(verificationSteps.find(step => step.id === id)?.flows).toEqual(expect.arrayContaining(flows));
    expect(verificationSteps.find(step => step.id === 'mobile')?.flows).toContain('mobile-workspace');
    expect(manualChecks.find(check => check.id === 'offline-semantic')?.requirements.join(' ')).toContain('AI_NOTES_SEMANTIC_MODEL_DIR');
  });
  it('includes every non-paid runner, both mobile checks, and a built browser journey', () => {
    expect(verificationSteps.map(step => step.id)).toEqual([
      'unit', 'mobile', 'native-driver', 'local-files', 'types', 'mobile-types',
      'lint', 'mobile-lint', 'docs-build', 'docs-browser', 'web-build', 'web-browser',
    ]);
    expect(verificationSteps.find(step => step.id === 'mobile')?.args).toContain('apps/mobile/vitest.config.ts');
    expect(verificationSteps.find(step => step.id === 'mobile-lint')?.args).toContain('--no-ignore');
    expect(verificationSteps.flatMap(step => step.flows)).toEqual(expect.arrayContaining([
      'authentication', 'notes', 'attachments', 'conversations', 'memory', 'proposals', 'local-files', 'mobile-state', 'github-authentication', 'backup-restore', 'deployment-configuration', 'desktop-packaging', 'local-development', 'module-maintenance', 'web-packaging',
    ]));
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
    expect(pkg.scripts.verify).toBe('tsx scripts/verify.ts');
  });

  it('maps outcome regressions, bounded history, and restart recovery without paid calls', () => {
    expect(verificationSteps.find(step => step.id === 'unit')?.flows).toEqual(expect.arrayContaining(['agent-outcomes', 'conversation-window', 'conversation-restart']));
    expect(verificationSteps.find(step => step.id === 'web-browser')?.flows).toContain('note-quick-switcher');
    expect(verificationSteps.some(step => step.args.includes('--paid'))).toBe(false);
  });

  it('maps automatic note append and undo to both API and browser checks, with separate paid desktop acceptance', () => {
    for (const id of ['unit', 'web-browser']) expect(verificationSteps.find(step => step.id === id)?.flows).toContain('note-append-undo');
    expect(manualChecks.find(check => check.id === 'desktop')?.requirements.join(' ')).toContain('standalone.smoke.ts --append');
  });

  it('maps portable setup and offline migration separately from explicit clean-machine and context acceptance', () => {
    expect(verificationSteps.find(step => step.id === 'unit')?.flows).toEqual(expect.arrayContaining(['portable-setup', 'desktop-data-migration', 'artifact-acceptance']));
    expect(manualChecks.find(check => check.id === 'desktop')?.requirements.join(' ')).toContain('apps/desktop/src/migration.smoke.ts');
    const portable = manualChecks.find(check => check.id === 'portable-environment');
    expect(portable?.requirements.join(' ')).toContain('pnpm test:context');
    expect(portable?.requirements.join(' ')).toContain('scripts/clean-room.Dockerfile');
  });

  it('runs checks sequentially and does not skip later gates after success', async () => {
    const executed: string[] = [];
    const result = await runVerification(async step => { executed.push(step.id); return 0; });
    expect(executed).toEqual(verificationSteps.map(step => step.id));
    expect(executed.length).toBeGreaterThan(0);
    expect(result.passed).toBe(true);
    expect(result.steps.every(step => step.status === 'passed')).toBe(true);
  });

  it('fails closed and marks unexecuted checks as skipped after a failed gate', async () => {
    const executed: string[] = [];
    const result = await runVerification(async step => { executed.push(step.id); return 7; });
    expect(result.passed).toBe(false);
    expect(executed).toEqual(['unit']);
    expect(result.steps[0]).toMatchObject({ id: 'unit', status: 'failed', exitCode: 7 });
    expect(result.steps.slice(1).every(step => step.status === 'skipped')).toBe(true);
  });

  it('disables paid models and tracing without mutating the parent environment', () => {
    const parent = { PATH: '/bin', AI_NOTES_ENABLE_MODEL: '1', DEEPSEEK_API_KEY: 'synthetic-private-key', AI_NOTES_ANTHROPIC_API_KEY: 'synthetic-other-key', LANGCHAIN_TRACING: 'true', LANGSMITH_TRACING: 'true' };
    const env = verificationEnvironment(parent);
    expect(env.AI_NOTES_ENABLE_MODEL).toBe('0');
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(env.AI_NOTES_ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.LANGCHAIN_TRACING).toBe('');
    expect(env.LANGSMITH_TRACING).toBe('false');
    expect(env.PATH).toBe('/bin');
    expect(parent.AI_NOTES_ENABLE_MODEL).toBe('1');
  });

  it('does not inherit real OAuth, deployment database or data-directory configuration into synthetic tests', () => {
    const env = verificationEnvironment({ AI_NOTES_GITHUB_CLIENT_ID: 'real-client', AI_NOTES_GITHUB_CLIENT_SECRET: 'synthetic-secret', AI_NOTES_GITHUB_ALLOWED_IDS: '123', AI_NOTES_DATABASE_URL: 'postgres://production.example.test/notes', AI_NOTES_AUTH_BASE_URL: 'https://notes.example.test', AI_NOTES_DATA_DIR: '/private/notes', AI_NOTES_AUTH_SECRET: 'synthetic-auth', PGPASSWORD: 'ambient-database-password', AI_NOTES_BACKUP_CONTAINER: 'ci-test-container', AI_NOTES_DEV_API_ORIGIN: 'https://production.example.test' });
    for (const key of ['AI_NOTES_GITHUB_CLIENT_ID', 'AI_NOTES_GITHUB_CLIENT_SECRET', 'AI_NOTES_GITHUB_ALLOWED_IDS', 'AI_NOTES_DATABASE_URL', 'AI_NOTES_AUTH_BASE_URL', 'AI_NOTES_DATA_DIR', 'AI_NOTES_AUTH_SECRET', 'PGPASSWORD', 'AI_NOTES_DEV_API_ORIGIN']) expect(env[key]).toBeUndefined();
    expect(env.AI_NOTES_BACKUP_CONTAINER).toBe('ci-test-container');
  });

  it('rejects a non-local database before verification can send project data outside the machine', () => {
    expect(() => verificationEnvironment({ AI_NOTES_TEST_DATABASE_URL: 'postgres://synthetic:fixture@database.example.test/notes' })).toThrow('local PostgreSQL');
    expect(verificationEnvironment({ AI_NOTES_TEST_DATABASE_URL: 'postgres://postgres@127.0.0.1:55439/ainotes' }).AI_NOTES_TEST_DATABASE_URL).toContain('127.0.0.1');
  });

  it.each(['host=remote.example.test', 'ho%73t=remote.example.test', 'sslcert=%2Fprivate%2Ffixture.pem'])('rejects PostgreSQL query overrides before handing the URL to pg: %s', query => {
    expect(() => verificationEnvironment({ AI_NOTES_TEST_DATABASE_URL: `postgres://127.0.0.1/ainotes?${query}` })).toThrow('local PostgreSQL');
  });

  it('rejects a simultaneous verifier before fixed-port fixtures can collide and releases the slot', async () => {
    const first = await acquireVerificationSlot(0);
    try {
      await expect(acquireVerificationSlot(first.port)).rejects.toThrow('already running');
    } finally { await first.release(); }
    const next = await acquireVerificationSlot(first.port);
    await next.release();
  });

  it('maps local runtime parity and cancellation separately from explicit standalone GUI acceptance', () => {
    expect(verificationSteps.find(step => step.id === 'unit')?.flows).toEqual(expect.arrayContaining(['desktop-local-runtime', 'runtime-business-parity', 'request-cancellation']));
    const desktop = manualChecks.find(check => check.id === 'desktop')!;
    expect(desktop.entrypoint).toBe('apps/desktop/src/standalone.smoke.ts');
    expect(desktop.requirements.join(' ')).toContain('AI_NOTES_ENABLE_MODEL=0');
    expect(desktop.requirements.join(' ')).toContain('without remote API, Docker or login');
    expect(desktop.requirements.join(' ')).toContain('Optional remote-service mode');
    expect(desktop.requirements.join(' ')).toContain('apps/desktop/src/native.smoke.ts');
    expect(desktop.requirements.join(' ')).toContain('apps/desktop/src/standalone.smoke.ts --credentials');
    expect(desktop.requirements.join(' ')).toContain('apps/desktop/src/standalone.smoke.ts --keychain-model');
    expect(desktop.requirements.join(' ')).toContain('apps/desktop/src/standalone.smoke.ts --model');
  });

  it('maps automatic audio transcription to behavioral, browser and explicit offline model acceptance', () => {
    for (const id of ['unit', 'web-browser']) expect(verificationSteps.find(step => step.id === id)?.flows).toContain('audio-transcription');
    const check = manualChecks.find(item => item.id === 'offline-transcription');
    expect(check?.entrypoint).toBe('scripts/prepare-transcription-model.ts');
    expect(check?.requirements.join(' ')).toContain('AI_NOTES_WHISPER_MODEL_DIR');
    expect(check?.requirements.join(' ')).toContain('ffmpeg');
  });

  it('lists platform smoke entrypoints separately from the automated gate', () => {
    for (const id of ['android', 'ios']) {
      const instructions = manualChecks.find(check => check.id === id)?.requirements.join(' ');
      expect(instructions).toContain('tests/mobile/workspace.smoke.mjs');
      expect(instructions).toContain('AI_NOTES_MEDIA_PORT');
    }
    expect(manualChecks.find(check => check.id === 'desktop')?.requirements.join(' ')).toContain('apps/desktop/src/triage.smoke.ts');
  });

  it('registers RN Web component acceptance explicitly without claiming native, login, upload or system export acceptance', () => {
    const check = manualChecks.find(check => check.id === 'mobile-components');
    expect(check?.entrypoint).toBe('apps/mobile/acceptance/components.smoke.mjs');
    const requirements = check?.requirements.join(' ');
    expect(requirements).toContain('synthetic in-memory API');
    expect(requirements).toContain('AI_NOTES_COMPONENT_PORT');
    expect(requirements).toContain('not native-device or authenticated-login acceptance');
    expect(requirements).toContain('Native upload and system export require separate device acceptance');
    expect(verificationSteps.some(step => step.id === 'mobile-components')).toBe(false);
  });
  it('keeps GUI and paid acceptance explicit and links real maintenance entrypoints', () => {
    expect(manualChecks.map(check => check.id)).toEqual(['offline-semantic', 'offline-transcription', 'windows-desktop', 'desktop', 'android', 'ios', 'mobile-components', 'paid-model', 'portable-environment']);
    expect(manualChecks.find(check => check.id === 'windows-desktop')?.entrypoint).toBe('apps/desktop/src/windows.smoke.ts');
    for (const check of manualChecks) {
      expect(check.requirements.length).toBeGreaterThan(0);
      expect(existsSync(resolve(check.entrypoint))).toBe(true);
    }
    expect(verificationSteps.find(step => step.id === 'web-browser')?.flows).toContain('note-quick-switcher');
    expect(verificationSteps.some(step => step.args.includes('--paid'))).toBe(false);
    expect(manualChecks.find(check => check.id === 'desktop')?.requirements.join(' ')).toContain('apps/desktop/src/agent.smoke.ts --paid');
    expect(manualChecks.find(check => check.id === 'ios')?.requirements.join(' ')).toContain('apps/mobile/acceptance/media.ios.mjs');
  });
});
