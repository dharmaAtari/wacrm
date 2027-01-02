#!/usr/bin/env bash
# The job queue with two sessions at once (migration 091).
#
#   1. A job being claimed is not handed to a second worker, which does not wait.
#   2. A key being enqueued cannot be enqueued again.
#   3. A failure reported during a suspension waits for it, then drops the job.
#   4. A claim during a suspension leaves an ended lease of that account alone,
#      instead of putting the job back in the queue.
#
# It COMMITS a login, an account and jobs, so it is for a database that is thrown
# away. It refuses to run where any login exists that a check did not make.
#
# Usage: jobs-race.sh <database container> [database name]
set -euo pipefail

container=${1:?usage: jobs-race.sh <database container> [database name]}
database=${2:-postgres}
owner='a0000000-0000-4000-8000-000000000191'

run_sql() {
  docker exec -i "$container" psql -X -q -t -A -U postgres -d "$database" -v ON_ERROR_STOP=1
}

# One value, without the line ending Windows may add.
ask() {
  echo "$1" | run_sql | tr -d '\r'
}

real=$(ask "SELECT count(*) FROM auth.users WHERE email IS NULL OR email NOT LIKE '%@ci.test';")
if [ "$real" != "0" ]; then
  echo "refused: this database has real logins; the race check runs only on a throwaway one" >&2
  exit 1
fi

run_sql >/dev/null <<SQL
DELETE FROM public.jobs;
DELETE FROM public.worker_heartbeats;
INSERT INTO auth.users (id, email) VALUES ('$owner', 'jobs-race@ci.test');
UPDATE public.accounts SET status = 'active' WHERE owner_user_id = '$owner';
SQL
account=$(ask "SELECT id FROM public.accounts WHERE owner_user_id = '$owner';")

fail() {
  echo "FAILED: $1" >&2
  exit 1
}

# What session A waits for before it commits, in a loop over a condition.
until_true() {
  cat <<SQL
DO \$\$
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF $1 THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION '$2';
END
\$\$;
SQL
}

# race <name> <mode> <statement of A> <statement of B>
# Mode "waits": A commits once B is blocked by it. Mode "passes": B must finish
# while A's transaction is still open, and says so with a heartbeat row.
# Prints what B printed.
race() {
  local name=$1 mode=$2 for_a=$3 for_b=$4 session_a output result=0 release after_b=''

  if [ "$mode" = waits ]; then
    release="EXISTS (SELECT 1 FROM pg_stat_activity a
               WHERE a.application_name = 'race_b_$name' AND a.datname = current_database()
                 AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid)))"
  else
    release="EXISTS (SELECT 1 FROM public.worker_heartbeats WHERE worker_id = 'done_$name')"
    after_b="SELECT public.record_worker_heartbeat('done_$name', NULL);"
  fi

  # Session A. It sleeps once it holds its locks, which is when B starts.
  run_sql >/dev/null <<SQL &
SET application_name = 'race_a_$name';
BEGIN;
$for_a;
$(until_true "$release" 'the second session did not do what was expected')
COMMIT;
SQL
  session_a=$!

  output=$(run_sql 2>&1 <<SQL
SET application_name = 'race_b_$name';
$(until_true "EXISTS (SELECT 1 FROM pg_stat_activity
               WHERE application_name = 'race_a_$name' AND datname = current_database()
                 AND wait_event = 'PgSleep')" 'the first session never took the lock')
$for_b;
$after_b
SQL
  ) || result=$?
  wait "$session_a" || fail "$name: the first session failed: $output"
  [ "$result" = 0 ] || fail "$name: the second session failed: $output"
  # The waiting blocks print nothing, so the first line is B's answer.
  printf '%s' "$output" | tr -d '\r' | head -n 1
}

expect() {
  [ "$2" = "$3" ] || fail "$1: expected '$3', found '$2'"
}

# 1. One job, two workers.
ask "SELECT public.enqueue_job('a.b', '$account');" >/dev/null
got=$(race claim passes \
  "SELECT count(*) FROM public.claim_jobs('worker-a', 5)" \
  "SELECT count(*) FROM public.claim_jobs('worker-b', 5)")
expect 'claim: the second worker' "$got" 0
expect 'claim: the holder' "$(ask "SELECT string_agg(locked_by || ' ' || attempts, ',') FROM public.jobs;")" 'worker-a 1'

# 2. One key, two callers.
ask "DELETE FROM public.jobs;" >/dev/null
enqueue="public.enqueue_job('a.b', '$account', p_dedupe_key => 'race')"
got=$(race enqueue waits "SELECT $enqueue" "SELECT coalesce(($enqueue)::text, 'none')")
expect 'enqueue: the second caller' "$got" none
expect 'enqueue: rows' "$(ask "SELECT count(*) FROM public.jobs WHERE dedupe_key = 'race';")" 1

# 3. A failure during a suspension.
ask "DELETE FROM public.jobs;" >/dev/null
job=$(ask "SELECT public.enqueue_job('a.b', '$account');")
ask "SELECT count(*) FROM public.claim_jobs('worker-a', 5);" >/dev/null
suspend="UPDATE public.accounts SET status = 'suspended' WHERE id = '$account'"
got=$(race fail waits "$suspend" "SELECT public.fail_job($job, 'worker-a', 'Error', 60)")
expect 'fail: the answer' "$got" dropped
expect 'fail: rows' "$(ask "SELECT count(*) FROM public.jobs;")" 0

# 4. An ended lease during a suspension.
ask "UPDATE public.accounts SET status = 'active' WHERE id = '$account';" >/dev/null
ask "SELECT public.enqueue_job('a.b', '$account');" >/dev/null
ask "SELECT count(*) FROM public.claim_jobs('worker-a', 5);" >/dev/null
ask "UPDATE public.jobs SET locked_until = now() - interval '1 second';" >/dev/null
got=$(race lease passes "$suspend" "SELECT count(*) FROM public.claim_jobs('worker-b', 5)")
expect 'lease: claimed' "$got" 0
expect 'lease: left alone' "$(ask "SELECT string_agg(status, ',') FROM public.jobs;")" running
ask "SELECT count(*) FROM public.claim_jobs('worker-b', 5);" >/dev/null
expect 'lease: dropped afterwards' "$(ask "SELECT count(*) FROM public.jobs;")" 0

echo "job queue race check passed"
