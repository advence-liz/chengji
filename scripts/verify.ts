import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type VerificationStep = { id: string; label: string; args: string[]; flows: string[] };
export type StepResult = { id: string; status: 'skipped' | 'running' | 'passed' | 'failed'; exitCode?: number };
export const verificationSteps: VerificationStep[] = [
  { id: 'unit', label: 'Core, API, agent and CLI tests', args: ['test'], flows: ['authentication', 'notes', 'attachments', 'conversations', 'note-append-undo', 'memory', 'proposals', 'cli', 'github-authentication', 'backup-restore', 'deployment-configuration', 'desktop-packaging', 'local-development', 'module-maintenance', 'web-packaging', 'desktop-local-runtime', 'desktop-streaming', 'runtime-business-parity', 'request-cancellation', 'agent-outcomes', 'conversation-window', 'conversation-restart', 'completed-worker-recovery', 'portable-setup', 'desktop-data-migration', 'artifact-acceptance', 'file-organization', 'document-library', 'library-bundle', 'workspace-tools', 'personal-skills', 'background-tasks', 'master-worker', 'agent-streaming', 'schedule-verification', 'generated-files', 'document-extraction', 'script-sandbox', 'local-browse', 'desktop-discovery', 'unified-materials', 'library-versions', 'selection-editing', 'tables', 'conversation-controls', 'multi-source-contexts', 'durable-approvals', 'semantic-search', 'runtime-management', 'skill-packages', 'task-followups', 'source-citations', 'resumable-upload', 'file-provenance', 'document-export', 'semantic-native-lifecycle', 'project-privacy', 'documentation-site'] },
  { id: 'mobile', label: 'Mobile state tests', args: ['exec', 'vitest', 'run', '--config', 'apps/mobile/vitest.config.ts'], flows: ['mobile-state', 'mobile-workspace'] },
  { id: 'native-driver', label: 'Native driver regressions, without devices', args: ['exec', 'node', '--test', 'tests/mobile/native-driver.test.mjs', 'tests/mobile/native-environment.test.mjs'], flows: ['native-driver'] },
  { id: 'local-files', label: 'Original-file safety journey', args: ['exec', 'node', '--test', 'tests/local-files.smoke.mjs'], flows: ['local-files'] },
  { id: 'types', label: 'Root typecheck', args: ['typecheck'], flows: [] },
  { id: 'mobile-types', label: 'Mobile typecheck', args: ['--dir', 'apps/mobile', 'typecheck'], flows: [] },
  { id: 'lint', label: 'Root lint', args: ['lint'], flows: [] },
  { id: 'mobile-lint', label: 'Mobile lint, including root-ignored source', args: ['exec', 'eslint', '--no-ignore', 'apps/mobile/App.tsx', 'apps/mobile/src', 'apps/mobile/index.ts', 'apps/mobile/vitest.config.ts', 'apps/mobile/acceptance'], flows: [] },
  { id: 'docs-build', label: 'Build private product and technical documentation with checked links', args: ['docs:build'], flows: ['documentation-site'] },
  { id: 'docs-browser', label: 'Private documentation navigation, local search, diagrams and phone layout', args: ['exec', 'node', 'scripts/docs-smoke.mjs'], flows: ['documentation-site'] },
  { id: 'web-build', label: 'Build Web for isolated browser tests', args: ['build'], flows: [] },
  { id: 'web-browser', label: 'Browser journeys with synthetic models and microphone', args: ['test:e2e'], flows: ['authentication', 'notes', 'attachments', 'conversations', 'note-append-undo', 'memory', 'memory-correction', 'memory-forget', 'memory-query-visibility', 'proposals', 'recording', 'account-isolation', 'request-triage', 'note-quick-switcher', 'file-organization', 'document-library', 'library-bundle', 'workspace-tools', 'personal-skills', 'background-tasks', 'master-worker', 'agent-streaming', 'schedule-verification', 'generated-files', 'unified-materials', 'library-versions', 'selection-editing', 'tables', 'conversation-controls', 'multi-source-contexts', 'durable-approvals', 'semantic-search', 'runtime-management', 'skill-packages', 'task-followups', 'source-citations', 'resumable-upload', 'file-provenance', 'document-export'] },
];
const nativeWorkspaceSmoke = 'Non-paid workspace: start apps/mobile/acceptance/media-server.mts with an unused AI_NOTES_MEDIA_PORT and AI_NOTES_EXPO_PORT matching the local Metro port, open this revision in dedicated Expo Go, then run node tests/mobile/workspace.smoke.mjs with the same API port and explicit platform/device environment';
export const manualChecks = [
  { id: 'offline-semantic', entrypoint: 'scripts/prepare-semantic-model.ts', requirements: ['Native cancellation and recovery: AI_NOTES_SEMANTIC_MODEL_DIR=<verified-model-directory> pnpm exec vitest run tests/semantic-native-lifecycle.test.ts; real native execution must not crash its service host', 'Isolated packaged inference: AI_NOTES_SEMANTIC_PACKAGE_ACCEPTANCE=1 pnpm exec vitest run tests/semantic-runtime-package.test.ts; Node and Electron process transports are separately verified without paid calls', 'Prepare the pinned, checksum-verified multilingual model with pnpm exec tsx scripts/prepare-semantic-model.ts; local inference makes no paid API calls', 'Set AI_NOTES_SEMANTIC_MODEL_DIR to the verified model directory before pnpm verify to run the live offline semantic browser journey; without model assets the live journey is explicitly skipped, not replaced by keyword search', 'Desktop packaging includes the checked model, tokenizer and native inference runtime; Node, Electron arm64, Intel and Windows acceptance are separate'] },
  { id: 'windows-desktop', entrypoint: 'apps/desktop/src/windows.smoke.ts', requirements: ['Native Windows x64 with an interactive session, Node 24 and pnpm desktop:package; point AI_NOTES_DESKTOP_PACKAGE at the absolute packaged .exe', 'GitHub Actions Windows x64 desktop package runs the actual window, verifies note and media persistence after restart, then runs apps/desktop/src/migration.smoke.ts against the same executable; zero paid model calls, development ZIP only, not installer acceptance'] },
  { id: 'desktop', entrypoint: 'apps/desktop/src/standalone.smoke.ts', requirements: ['Nonpaid conversational forget and memory query visibility: AI_NOTES_DESKTOP_PACKAGE=<absolute current .app> pnpm exec tsx tests/desktop-memory-correction.smoke.ts --forget; newly-created closed synthetic profile, real packaged API and stale revision checks, zero provider calls, not model or release acceptance', 'Nonpaid conversational memory correction: AI_NOTES_DESKTOP_PACKAGE=<absolute current .app> pnpm exec tsx tests/desktop-memory-correction.smoke.ts; real packaged app/API, same-record revision checks and explicit stale-version review. A completed suggestion fixture is seeded only into this run\'s newly-created closed synthetic profile; zero provider calls, no product test endpoint, not real-model or release acceptance', 'Paid packaged streaming: AI_NOTES_DESKTOP_PACKAGE=<absolute current .app> pnpm exec tsx tests/desktop-stream-paid.smoke.ts --paid; explicit official DeepSeek authorization, process-only key, one synthetic conversation and no provider retries. If the real turn completed but an assertion failed, use --reconcile with AI_NOTES_DESKTOP_PROFILE and AI_NOTES_DESKTOP_PRIOR_REPORT from that owned run; model disabled, zero new POSTs or paid calls, retain the original failed report', 'Non-paid native streaming development harness: pnpm build then pnpm exec tsx tests/desktop-stream.smoke.ts; real Electron app protocol and production IPC installer with a test-only synthetic Fastify/PGlite worker, no network listener or model credentials; not a packaged-provider or release-artifact acceptance', 'Non-paid DOCX/PDF exports: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> AI_NOTES_ENABLE_MODEL=0 pnpm exec tsx apps/desktop/src/standalone.smoke.ts --exports; click real UI export links, verify completed Electron native downloads and Chinese document bytes on disk', 'Packaged triage: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> pnpm exec tsx apps/desktop/src/triage.smoke.ts; add --paid only with explicit official DeepSeek authorization', 'Interactive Electron session; inspect related *.smoke.ts for account, conversation, memory and file-specific journeys', 'Official OAuth SDK synthetic acceptance: apps/desktop/src/auth.smoke.ts; real GitHub consent requires separately configured OAuth App credentials', 'Development package: pnpm desktop:package; unsigned and not notarized; optional AI_NOTES_ELECTRON_ZIP_DIR selects a previously checksum-verified official archive', 'Standalone packaged workspace: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> AI_NOTES_ENABLE_MODEL=0 tsx apps/desktop/src/standalone.smoke.ts; without remote API, Docker or login; checks local persistence and renderer network isolation', 'Offline workspace migration: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> tsx apps/desktop/src/migration.smoke.ts; backup closed source, restore a new profile, verify notes/assets/conversations/memory and reject active profiles or damaged backups', 'Original-file safety UI: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> AI_NOTES_ENABLE_MODEL=0 tsx apps/desktop/src/native.smoke.ts; directory consent, preview, confirmed write, restore and conflicts', 'Optional remote-service mode: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> AI_NOTES_DESKTOP_SERVICE_URL=<service origin> tsx apps/desktop/src/native.smoke.ts --web --keep-profile; requires a separately running API and account', 'Synthetic OS Keychain user journey: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> tsx apps/desktop/src/standalone.smoke.ts --credentials; UI save, full restart, masked input and durable removal; no model calls', 'Paid complete credential journey: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> tsx apps/desktop/src/standalone.smoke.ts --keychain-model; explicit official DeepSeek authorization, UI key entry, Keychain save and restart without injected environment key, one model turn, UI removal and disabled restart; dedicated credential removed in finally', 'Paid standalone Agent acceptance: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> DEEPSEEK_API_KEY=<process environment> tsx apps/desktop/src/standalone.smoke.ts --model; explicit authorization and official DeepSeek network access required', 'Paid append/undo acceptance: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> DEEPSEEK_API_KEY=<process environment> tsx apps/desktop/src/standalone.smoke.ts --append; two new official DeepSeek turns, automatic note append and natural-language undo with restart persistence; explicit authorization required', 'Paid local-worker acceptance: AI_NOTES_DESKTOP_PACKAGE=<absolute .app> DEEPSEEK_API_KEY=<process environment> tsx apps/desktop/src/agent.smoke.ts --paid; one generation without automatic retries; native consent dialogs answered by harness'] },
  { id: 'android', entrypoint: 'tests/mobile/memory.smoke.mjs', requirements: [nativeWorkspaceSmoke, 'Explicit paid-model authorization and dedicated memory-server.ts', 'Android SDK, explicitly selected emulator and Expo; run pnpm native:doctor --platform android before acceptance; configure AI_NOTES_NATIVE_PLATFORM/ANDROID_HOME/AI_NOTES_ANDROID_SERIAL/AI_NOTES_MEMORY_PORT', 'Non-paid media acceptance: apps/mobile/acceptance/media.android.mjs with its dedicated media-server.mts fixture'] },
  { id: 'ios', entrypoint: 'tests/mobile/memory.smoke.mjs', requirements: [nativeWorkspaceSmoke, 'macOS, explicit paid-model authorization and dedicated memory-server.ts', 'Simulator, Expo, Maestro/XCTest; run pnpm native:doctor --platform ios; configure AI_NOTES_NATIVE_PLATFORM/AI_NOTES_NATIVE_TOOLS/AI_NOTES_IOS_DEVICE/AI_NOTES_IOS_INPUT_PORT/AI_NOTES_NATIVE_JAVA_HOME/AI_NOTES_MEMORY_PORT', 'memory.*resume scripts are historical fixture-specific recovery, not fresh acceptance entrypoints', 'Non-paid media acceptance: apps/mobile/acceptance/media.ios.mjs; dedicated media-server.mts, explicit AI_NOTES_IOS_SIMULATOR_UUID/AI_NOTES_IOS_INPUT_PORT/AI_NOTES_MEDIA_DATABASE; direct official XCTest HTTP runner, never a default device'] },
  { id: 'mobile-components', entrypoint: 'apps/mobile/acceptance/components.smoke.mjs', requirements: ['Install the independent Mobile lockfile and configured Playwright browser, then run node apps/mobile/acceptance/components.smoke.mjs with an unused AI_NOTES_COMPONENT_PORT (default 8096); the runner starts and cleans up an isolated Expo Web project', 'RN Web components with a synthetic in-memory API, zero paid model calls; not native-device or authenticated-login acceptance', 'Native upload and system export require separate device acceptance; component checks cover references, approvals, failure-preserved inputs, task cancellation and immutable retries'] },
  { id: 'paid-model', entrypoint: 'scripts/evaluate-agent.ts', requirements: ['Explicit --paid authorization, dedicated provider/key in process environment, tracing disabled', 'No-argument evaluation is a zero-call configuration preflight, not a passed model evaluation', 'Dedicated Docker runtime: node tests/local-runtime.smoke.mjs --paid --restart-new-local; one real turn and restart only ai-notes-local containers on port 4340'] },
  { id: 'portable-environment', entrypoint: 'scripts/setup.ts', requirements: ['Node 24 and pnpm 10.33.0: pnpm bootstrap then pnpm run doctor; doctor actually renders with the selected browser, but does not prove a complete business journey', 'pnpm test:context requires the exact CLI version in package.config.contextCliVersion; isolated HOME and local protocol fixture, zero external model calls; verifies loading and tool rejection, not autonomous skill choice', 'Clean source: docker build --no-cache -f scripts/clean-room.Dockerfile -t ai-notes-clean . then run that image with --init --shm-size=1g, without host HOME, dependency caches, credentials or data mounts; retain container logs and test-results', 'CI downloads: python3 -I scripts/artifact-acceptance/pipeline.py --repo OWNER/REPOSITORY --github-user LOGIN --report-directory <new absolute directory> --expected-sha <full SHA> --run-id <successful package run>; requires explicitly selected GitHub repository/account access, local Docker, Chrome and macOS; unsigned development apps, not production deployment'] },
];

export function verificationEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (parent.AI_NOTES_TEST_DATABASE_URL) {
    const url = URL.canParse(parent.AI_NOTES_TEST_DATABASE_URL) ? new URL(parent.AI_NOTES_TEST_DATABASE_URL) : null;
    if (!url || url.search || !['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Verification requires local PostgreSQL without query overrides via AI_NOTES_TEST_DATABASE_URL');
  }
  const env: NodeJS.ProcessEnv = { ...parent, AI_NOTES_ENABLE_MODEL: '0', LANGCHAIN_TRACING: '' };
  for (const key of Object.keys(env)) if (key.startsWith('AI_NOTES_GITHUB_') || key.startsWith('PG') || ['AI_NOTES_DATABASE_URL', 'AI_NOTES_AUTH_SECRET', 'AI_NOTES_AUTH_BASE_URL', 'AI_NOTES_DATA_DIR', 'AI_NOTES_ALLOW_SIGNUP', 'AI_NOTES_DESKTOP_SERVICE_URL', 'AI_NOTES_RESTORE_ADMIN_DATABASE_URL', 'AI_NOTES_LOCAL_DATABASE_URL', 'AI_NOTES_PG_CONTAINER', 'AI_NOTES_DB_PASSWORD', 'AI_NOTES_DEV_API_ORIGIN'].includes(key)) delete env[key];
  for (const key of ['DEEPSEEK_API_KEY', 'AI_NOTES_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'OPENAI_ADMIN_KEY', 'LANGSMITH_API_KEY', 'LANGCHAIN_API_KEY']) delete env[key];
  for (const key of ['LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING_V2', 'OTEL_ENABLED', 'LANGSMITH_OTEL_ENABLED', 'LANGCHAIN_OTEL_ENABLED']) env[key] = 'false';
  return env;
}

export async function runVerification(execute: (step: VerificationStep) => Promise<number>, record: (steps: StepResult[]) => void = () => {}) {
  const steps: StepResult[] = verificationSteps.map(step => ({ id: step.id, status: 'skipped' }));
  for (const [index, step] of verificationSteps.entries()) {
    steps[index].status = 'running'; record(steps);
    const exitCode = await execute(step);
    steps[index] = { id: step.id, status: exitCode === 0 ? 'passed' : 'failed', exitCode };
    record(steps);
    if (exitCode !== 0) return { passed: false, steps };
  }
  return { passed: true, steps };
}

export async function acquireVerificationSlot(port = 4331) {
  const server = createServer(connection => connection.destroy());
  await new Promise<void>((accept, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'EADDRINUSE' ? new Error('Verification already running, or its local coordination port is occupied') : error));
    server.listen(port, '127.0.0.1', accept);
  });
  return { port: (server.address() as AddressInfo).port, release: () => new Promise<void>((accept, reject) => server.close(error => error ? reject(error) : accept())) };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--list') {
    console.log(JSON.stringify({ automatic: verificationSteps, explicitAcceptance: manualChecks }, null, 2));
    return;
  }
  if (args.length) { console.error('Usage: pnpm verify [--list]'); process.exitCode = 2; return; }
  const env = verificationEnvironment(process.env);
  const slot = await acquireVerificationSlot();
  try {
    const root = fileURLToPath(new URL('..', import.meta.url));
    mkdirSync(resolve(root, 'test-results'), { recursive: true });
    const output = mkdtempSync(resolve(root, 'test-results/verify-'));
    const report = resolve(output, 'report.json');
    console.log(`Non-paid, single-instance verification; PostgreSQL and the configured Playwright browser must be installed (pnpm bootstrap, pnpm run doctor). Report: ${report}`);
    console.log('PostgreSQL setup: docker compose -f infra/compose.dev.yml up -d postgres');
    const result = await runVerification(async step => {
      console.log(`RUN ${step.id}: ${step.label}`);
      const commandArgs = step.id === 'web-browser' ? [...step.args, `--output=${resolve(output, 'browser')}`] : step.args;
      const child = spawnSync('pnpm', commandArgs, { cwd: root, env, stdio: 'inherit', timeout: 600_000 });
      const code = child.status ?? 1;
      console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${step.id}${child.signal ? ` signal=${child.signal}` : ''}${child.error ? ` error=${child.error.name}` : ''}`);
      return code;
    }, steps => writeFileSync(report, JSON.stringify({ modelCallsAllowed: false, steps, explicitAcceptance: manualChecks }, null, 2)));
    console.log(`${result.passed ? 'PASS' : 'FAIL'} non-paid verification; GUI and real-model acceptance are separate. Report: ${report}`);
    process.exitCode = result.passed ? 0 : 1;
  } finally { await slot.release(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) { console.error(error instanceof Error ? error.message : 'Verification failed'); process.exitCode = 1; }
}
