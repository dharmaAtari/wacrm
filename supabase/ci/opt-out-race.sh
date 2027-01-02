#!/usr/bin/env bash
# A STOP saved while a START is being applied must stay (migration 089). The
# START has already seen that no listed STOP is as late as itself; the STOP then
# commits, and the delete must look at the time again.
#
# Session B holds the later STOP in an open transaction until session A, the
# START, waits on the row. It does this for the phone list and the user id list.
#
# It COMMITS a login and an account, so it is for a database that is thrown away.
# It refuses to run where any login exists that a check did not make.
#
# Usage: opt-out-race.sh <database container> [database name]
set -euo pipefail

container=${1:?usage: opt-out-race.sh <database container> [database name]}
database=${2:-postgres}
owner='d0000000-0000-4000-8000-000000000089'
contact='89000000-0000-4000-8000-0000000000c1'
phone='15550089001'
user_id='US.89000000000000000001'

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
INSERT INTO auth.users (id, email) VALUES ('$owner', 'opt-out-race@ci.test');
UPDATE public.accounts SET status = 'active' WHERE owner_user_id = '$owner';
INSERT INTO public.contacts (id, user_id, account_id, phone, wa_user_id)
SELECT '$contact', a.owner_user_id, a.id, '$phone', '$user_id'
FROM public.accounts a WHERE a.owner_user_id = '$owner';
SQL
account=$(ask "SELECT id FROM public.accounts WHERE owner_user_id = '$owner';")

# race <list table>
race() {
  local table=$1 session_b

  # A STOP at 10:00, then a START at 11:00 racing a STOP at 12:00.
  run_sql >/dev/null <<SQL
DELETE FROM public.contact_opt_outs WHERE account_id = '$account';
DELETE FROM public.contact_opt_out_user_ids WHERE account_id = '$account';
SELECT public.set_contact_opt_out('$account', '$contact', true, 'keyword', '$phone', '$user_id', '2027-01-01 10:00Z');
SQL

  run_sql >/dev/null <<SQL &
SET application_name = 'stop_$table';
BEGIN;
UPDATE public.$table SET last_stop_at = '2027-01-01 12:00Z' WHERE account_id = '$account';
DO \$\$
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a
               WHERE a.application_name = 'start_$table' AND a.datname = current_database()
                 AND pg_backend_pid() = ANY (pg_blocking_pids(a.pid))) THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'the START never waited for the STOP';
END
\$\$;
COMMIT;
SQL
  session_b=$!

  run_sql >/dev/null <<SQL
SET application_name = 'start_$table';
DO \$\$
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity
               WHERE application_name = 'stop_$table' AND datname = current_database()
                 AND wait_event = 'PgSleep') THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'the STOP never took the lock';
END
\$\$;
SELECT public.set_contact_opt_out('$account', '$contact', false, 'keyword', '$phone', '$user_id', '2027-01-01 11:00Z');
SQL
  wait "$session_b"

  local left
  left=$(ask "SELECT count(*) FROM public.$table WHERE account_id = '$account';")
  if [ "$left" != "1" ]; then
    echo "FAILED: an older START removed a later STOP from $table" >&2
    exit 1
  fi
}

race contact_opt_outs
race contact_opt_out_user_ids

echo "opt-out race check passed"
