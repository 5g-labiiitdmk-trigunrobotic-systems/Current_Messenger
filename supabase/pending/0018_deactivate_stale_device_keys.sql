-- HELD (issue 44, step 2). Do NOT run until nearly everyone is on build 10+.
--
-- Why held: only build 10+ refreshes device_keys.last_seen_at. A person on an
-- older build has a last_seen_at equal to the day the key was created, so this
-- script would deactivate a perfectly good key and their messages would stop
-- being readable. Run it only after build 10 has been the only build in use
-- for a few weeks (check: select count(*) from device_keys where last_seen_at <> created_at ...).
--
-- What it does: for every user, keeps the 2 most recently seen keys no matter
-- what, and deactivates every other key not seen for 90 days.
update public.device_keys k
set is_active = false
where k.is_active
  and k.last_seen_at < now() - interval '90 days'
  and k.id not in (
    select id from (
      select id, row_number() over (partition by user_id order by last_seen_at desc, created_at desc) as rn
      from public.device_keys
      where is_active
    ) r where r.rn <= 2
  );
