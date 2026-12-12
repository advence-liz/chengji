import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { acquireVerificationSlot, verificationEnvironment, verificationSteps } from '../../scripts/verify.ts';

// Targeted Web acceptance retains the exact full-gate environment and process coordination.
const slot = await acquireVerificationSlot();
try {
  const env = verificationEnvironment(process.env);
  const output = mkdtempSync(resolve('test-results/streaming-web-'));
  console.log(`Isolated synthetic streaming Web acceptance: ${output}`);
  const targets = process.argv.slice(2).filter(arg => /^tests\/e2e\/[a-z-]+\.spec\.ts$/.test(arg));
  const options = process.argv.slice(2).filter(arg => !targets.includes(arg));
  for (const id of ['web-build', 'web-browser']) {
    const step = verificationSteps.find(step => step.id === id)!;
    const args = id === 'web-browser' ? [...step.args, ...(targets.length ? targets : ['tests/e2e/streaming-chat.spec.ts']), `--output=${output}`, ...options] : step.args;
    const child = spawnSync('pnpm', args, { env, stdio: 'inherit', timeout: 600000 });
    if (child.status !== 0) { process.exitCode = child.status ?? 1; break; }
  }
} finally { await slot.release(); }
