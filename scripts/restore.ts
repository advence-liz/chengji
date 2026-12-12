import { resolve } from 'node:path';
import { restore, cliArguments, cliSignal, required, safeFailure } from './backup-core.ts';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  process.stdout.write(`Usage: pnpm exec tsx scripts/restore.ts --from <backup-directory> --database <ai_notes_restore_UUIDhex32> --data-dir <new-parent/ai-notes-restore-UUIDhex32> [--timeout-ms <1..1800000>]
Required environment: AI_NOTES_RESTORE_ADMIN_DATABASE_URL (connect to an existing maintenance database).
Optional: AI_NOTES_PG_CONTAINER (explicit local Docker container with matching PostgreSQL tools).
The target database and directory must both be new; existing targets, defaults and symlinks are refused.
No tar extraction, --clean, DROP or existing-target reuse. Only lowercase 32-digit UUID suffixes are allowed.
Restore executes SQL: use only trusted local backups. SHA-256 detects corruption, not authenticity.
On interruption after database creation, new UUID targets may remain incomplete; never reuse them.
Runtime auth/model configuration is intentionally not restored; supply it separately when starting the app.
`);
} else {
  const cancellation = cliSignal();
  try {
    const args = cliArguments(process.argv.slice(2), ['--from', '--database', '--data-dir', '--timeout-ms']);
    const targetDataDir = resolve(required(args['--data-dir'], '--data-dir'));
    const result = await restore({ databaseUrl: required(process.env.AI_NOTES_RESTORE_ADMIN_DATABASE_URL, 'AI_NOTES_RESTORE_ADMIN_DATABASE_URL'), backupDir: required(args['--from'], '--from'), targetDatabase: required(args['--database'], '--database'), targetDataDir, container: process.env.AI_NOTES_PG_CONTAINER, timeoutMs: args['--timeout-ms'] === undefined ? undefined : Number(args['--timeout-ms']), signal: cancellation.signal });
    process.stdout.write(JSON.stringify({ targetDataDir, ...result }) + '\n');
  } catch (error) { process.stderr.write(safeFailure(error) + '\n'); process.exitCode = 1; }
  finally { cancellation.dispose(); }
}
