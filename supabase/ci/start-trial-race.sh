#!/usr/bin/env bash
# A suspension made while the owner's first visit is starting the trial must
# stand. Two sessions: A suspends the account and holds its transaction open
# until B, which is calling start_trial_if_created(), waits on A's lock.
#
# It COMMITS a login and an account, so it is for a database that is thrown
# away. It refuses to run where any login already exists.
#
# Usage: start-trial-race.sh <database container> [database name]
set -euo pipefail

container=${1:?usage: start-trial-race.sh <database container> [database name]}
database=${2:-postgres}
owner='a0000000-0000-4000-8000-000000000083'

run_sql() {
  docker exec -i "$container" psql -X -q -t -A -U postgres -d "$database" -v ON_ERROR_STOP=1
}

logins=$(echo 'SELECT count(*) FROM auth.users;' | run_sql)
if [ "$logins" != "0" ]; then
  echo "refused: this database has logins; the race check runs only on an empty one" >&2
  exit 1
fi

run_sql <<SQL
INSERT INTO auth.users (id, email) VALUES ('$owner', 'race@ci.test');
UPDATE public.accounts SET status = 'created' WHERE owner_user_id = '$owner';
SQL

# Session A. Every wait gives up after a minute, so a broken run fails.
run_sql >/dev/null <<SQL &
SET application_name = 'race_a';
BEGIN;
SELECT public.account_transition(id, 'suspended', 'admin', 'non_payment')
FROM public.accounts WHERE owner_user_id = '$owner';
DO \$\$
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a
               WHERE a.application_name = 'race_b' AND a.datname = current_database()
                 AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'the second session never waited for the first';
END
\$\$;
COMMIT;
SQL
session_a=$!

# Session B starts once A holds the lock, which is when A is sleeping.
returned=$(run_sql <<SQL
SET application_name = 'race_b';
DO \$\$
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity
               WHERE application_name = 'race_a' AND datname = current_database()
                 AND wait_event = 'PgSleep') THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'the first session never took the lock';
END
\$\$;
\o /dev/null
SELECT set_config('request.jwt.claims', '{"sub":"$owner","role":"authenticated"}', false);
\o
SET ROLE authenticated;
SELECT public.start_trial_if_created();
SQL
)
wait "$session_a"

status=$(echo "SELECT status FROM public.accounts WHERE owner_user_id = '$owner';" | run_sql)
if [ "$status" != "suspended" ] || [ "$returned" != "suspended" ]; then
  echo "FAILED: a first sign-in undid a suspension (status $status, call returned $returned)" >&2
  exit 1
fi
echo "start trial race check passed"
