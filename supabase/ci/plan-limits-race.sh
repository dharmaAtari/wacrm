#!/usr/bin/env bash
# Two requests that both see one place left must not both take it: the last
# contact, the last seat, the last active automation and the last of the
# broadcast quota (migration 084).
#
# For each, session A takes the place and holds its transaction open until
# session B, asking for the same place, waits on A. Then A commits, and B must
# be refused.
#
# It COMMITS logins and accounts, so it is for a database that is thrown away.
# It refuses to run where any login exists that a check did not make.
#
# Usage: plan-limits-race.sh <database container> [database name]
set -euo pipefail

container=${1:?usage: plan-limits-race.sh <database container> [database name]}
database=${2:-postgres}
owner='a0000000-0000-4000-8000-000000000084'
first='b0000000-0000-4000-8000-000000000084'
second='c0000000-0000-4000-8000-000000000084'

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

# One of each limit, and one place free in each.
run_sql >/dev/null <<SQL
INSERT INTO auth.users (id, email) VALUES
  ('$owner', 'race-owner@ci.test'), ('$first', 'race-first@ci.test'), ('$second', 'race-second@ci.test');
UPDATE public.accounts SET status = 'active', plan_id = 'starter',
  limit_overrides = '{"max_contacts":1,"max_users":2,"max_active_automations":1,"max_broadcast_recipients":1}'
WHERE owner_user_id = '$owner';
INSERT INTO public.automations (id, account_id, user_id, name, trigger_type)
SELECT ids.id::uuid, a.id, a.owner_user_id, 'race', 'keyword_match'
FROM public.accounts a,
     unnest(ARRAY['84000000-0000-4000-8000-0000000000a1', '84000000-0000-4000-8000-0000000000b2']) AS ids(id)
WHERE a.owner_user_id = '$owner';
SQL
account=$(ask "SELECT id FROM public.accounts WHERE owner_user_id = '$owner';")

# race <name> <statement of A> <statement of B>
# Prints what B printed; returns B's exit status.
race() {
  local name=$1 for_a=$2 for_b=$3 session_a output result=0

  # Session A. Every wait gives up after a minute, so a broken run fails.
  run_sql >/dev/null <<SQL &
SET application_name = 'race_a_$name';
BEGIN;
$for_a;
DO \$\$
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity a
               WHERE a.application_name = 'race_b_$name' AND a.datname = current_database()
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
  output=$(run_sql 2>&1 <<SQL
SET application_name = 'race_b_$name';
DO \$\$
BEGIN
  FOR i IN 1..600 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity
               WHERE application_name = 'race_a_$name' AND datname = current_database()
                 AND wait_event = 'PgSleep') THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RAISE EXCEPTION 'the first session never took the lock';
END
\$\$;
$for_b;
SQL
  ) || result=$?
  if ! wait "$session_a"; then
    echo "FAILED: $name: the first session did not get the place" >&2
    exit 1
  fi
  printf '%s' "$output" | tr -d '\r'
  return "$result"
}

fail() {
  echo "FAILED: $1" >&2
  exit 1
}

# B must fail with the limit's own message.
expect_refused() {
  local name=$1 code=$2 output
  if output=$(race "$name" "$3" "$4"); then
    fail "$name: both sessions took the last place"
  fi
  case $output in
    *"ERROR:  $code"*) ;;
    *) fail "$name: refused for another reason: $output" ;;
  esac
}

expect_count() {
  local got
  got=$(ask "$2")
  [ "$got" = "$3" ] || fail "$1: expected $3, found $got"
}

contact() {
  echo "INSERT INTO public.contacts (user_id, account_id, phone) VALUES ('$owner', '$account', '$1')"
}
expect_refused contacts plan_limit_contacts "$(contact 15550084101)" "$(contact 15550084102)"
expect_count contacts "SELECT count(*) FROM public.contacts WHERE account_id = '$account';" 1

join_as() {
  echo "UPDATE public.profiles SET account_id = '$account', account_role = 'agent' WHERE user_id = '$1'"
}
expect_refused seats plan_limit_users "$(join_as "$first")" "$(join_as "$second")"
expect_count seats "SELECT count(*) FROM public.profiles WHERE account_id = '$account';" 2

activate() {
  echo "UPDATE public.automations SET is_active = true WHERE id = '$1'"
}
expect_refused automations plan_limit_automations \
  "$(activate 84000000-0000-4000-8000-0000000000a1)" "$(activate 84000000-0000-4000-8000-0000000000b2)"
expect_count automations "SELECT count(*) FROM public.automations WHERE account_id = '$account' AND is_active;" 1

# A refused reservation answers null instead of failing.
reserve="SELECT public.reserve_quota('$account', 1)"
returned=$(race quota "$reserve" "SELECT coalesce(($reserve)::text, 'refused')") \
  || fail "quota: the second reservation failed: $returned"
case $returned in
  *refused) ;;
  *) fail "quota: both sessions reserved the last recipient" ;;
esac
expect_count quota "SELECT sum(value) FROM public.usage_counters WHERE account_id = '$account';" 1

# Again with the counter row already there, and one place freed: the second
# session now waits on the row, not on its creation.
ask "UPDATE public.accounts SET limit_overrides = limit_overrides || '{\"max_broadcast_recipients\":2}'
     WHERE id = '$account';" >/dev/null
returned=$(race quota_again "$reserve" "SELECT coalesce(($reserve)::text, 'refused')") \
  || fail "quota_again: the second reservation failed: $returned"
case $returned in
  *refused) ;;
  *) fail "quota_again: both sessions reserved the last recipient" ;;
esac
expect_count quota_again "SELECT sum(value) FROM public.usage_counters WHERE account_id = '$account';" 2

echo "plan limit race check passed"
