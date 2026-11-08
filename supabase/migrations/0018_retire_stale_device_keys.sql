-- Issue 44 (part 2): nothing ever retired an old device key. Every reinstall or
-- rebuild adds a row, so test accounts reached 30 and 45 active keys.
--
-- Rule: a key is retired (is_active = false) only when BOTH
--   * it is not among the user's 8 newest active keys by created_at, and
--   * it has not been seen for 30 days (last_seen_at, see migration 0017).
--
-- Why this is safe for builds that do not refresh last_seen_at (builds before
-- 10): they only ever look at a user's newest 8 keys when receiving and the
-- newest 4 when sending, both by created_at, so a key outside the newest 8 is
-- already unused by them. Retiring it changes nothing for them. A key that
-- build 10+ is really using is refreshed at least every 6 hours of app use, so
-- it is never retired; and if one is retired by mistake, build 10 turns it
-- back on the next time the app starts (publishPublicKey).
--
-- Rows are kept (is_active = false), not deleted, so this can be undone.
create or replace function public.retire_stale_device_keys(
  keep_newest integer default 8,
  unseen_for interval default interval '30 days'
)
returns integer
language plpgsql
set search_path = public
as $$
declare
  n integer;
begin
  if keep_newest < 4 then
    raise exception 'keep_newest must be at least 4';
  end if;
  if unseen_for < interval '7 days' then
    raise exception 'unseen_for must be at least 7 days';
  end if;

  update public.device_keys k
  set is_active = false
  from (
    select id,
           row_number() over (partition by user_id order by created_at desc, id) as rn
    from public.device_keys
    where is_active
  ) r
  where k.id = r.id
    and r.rn > keep_newest
    and k.last_seen_at < now() - unseen_for;
  get diagnostics n = row_count;
  return n;
end;
$$;

revoke all on function public.retire_stale_device_keys(integer, interval) from public, anon, authenticated;

-- Weekly, Sunday 03:30 UTC, using pg_cron (already enabled for issue 17). If
-- pg_cron is missing this prints a notice and the function still exists.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.unschedule(jobid) from cron.job where jobname = 'retire-stale-device-keys';
    perform cron.schedule(
      'retire-stale-device-keys',
      '30 3 * * 0',
      $cron$select public.retire_stale_device_keys(8, interval '30 days')$cron$
    );
  else
    raise notice 'pg_cron is not available: retire_stale_device_keys is installed but NOT scheduled.';
  end if;
end $$;
