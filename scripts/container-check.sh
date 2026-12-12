#!/bin/bash
set -euo pipefail
PG_BIN="$(dirname "$(find /usr/lib/postgresql -name initdb -type f -print -quit)")"
export PATH="$PG_BIN:$PATH"
"$PG_BIN/initdb" -D /work/postgres -U postgres --auth=trust --encoding=UTF8 > /work/initdb.log
"$PG_BIN/pg_ctl" start -D /work/postgres -l /work/postgres.log -o '-p 55439 -h 127.0.0.1 -k /work'
trap '"$PG_BIN/pg_ctl" stop -D /work/postgres -m fast' EXIT
"$PG_BIN/createdb" -h 127.0.0.1 -p 55439 -U postgres ainotes
export AI_NOTES_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55439/ainotes
pnpm bootstrap
pnpm run doctor
pnpm verify
