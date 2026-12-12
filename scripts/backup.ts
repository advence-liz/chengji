import { resolve } from 'node:path';
import { backup, cliArguments, cliSignal, required, safeFailure } from './backup-core.ts';

if (process.argv.length === 3 && process.argv[2] === '--help') {
  process.stdout.write(`Usage: pnpm exec tsx scripts/backup.ts --output <new-directory> [--data-dir <source-data-directory>] [--timeout-ms <1..1800000>]
Required environment: AI_NOTES_DATABASE_URL; AI_NOTES_DATA_DIR unless --data-dir is supplied.
Optional: AI_NOTES_PG_CONTAINER (explicit local Docker container with matching PostgreSQL tools).
Without a container, matching pg_dump/pg_restore must be installed locally.
Uses an exported database snapshot plus its referenced immutable attachment and library originals.
Do not delete/replace originals or run external file GC during backup; this is not a filesystem snapshot.
Only the database and referenced originals are included, never runtime environment/configuration files.
Backups contain private product data (including account records); protect them accordingly.
`);
} else {
  const cancellation = cliSignal();
  try {
    const args = cliArguments(process.argv.slice(2), ['--output', '--data-dir', '--timeout-ms']);
    const outputDir = resolve(required(args['--output'], '--output'));
    const result = await backup({ databaseUrl: required(process.env.AI_NOTES_DATABASE_URL, 'AI_NOTES_DATABASE_URL'), dataDir: required(args['--data-dir'] ?? process.env.AI_NOTES_DATA_DIR, '--data-dir or AI_NOTES_DATA_DIR'), outputDir, container: process.env.AI_NOTES_PG_CONTAINER, timeoutMs: args['--timeout-ms'] === undefined ? undefined : Number(args['--timeout-ms']), signal: cancellation.signal });
    process.stdout.write(JSON.stringify({ outputDir, ...result }) + '\n');
  } catch (error) { process.stderr.write(safeFailure(error) + '\n'); process.exitCode = 1; }
  finally { cancellation.dispose(); }
}
