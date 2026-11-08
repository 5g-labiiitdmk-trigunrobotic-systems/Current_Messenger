-- Issue 44: device_keys piled up (30-45 active rows per test account) and
-- nothing says which key a device is actually using. Receivers/senders only
-- look at the newest few rows by created_at, so a real device whose key is
-- older than a few reinstalls became unreadable ("[unable to decrypt]").
--
-- last_seen_at is refreshed by the app (build 10+) whenever the device signs
-- in or comes to the foreground. Existing rows are back-filled with
-- created_at, so the order for old-build devices is exactly what it was.
-- Old app builds ignore the column; no behaviour change until build 10.
alter table public.device_keys
  add column if not exists last_seen_at timestamptz not null default now();

update public.device_keys set last_seen_at = created_at;

create index if not exists device_keys_user_seen_idx
  on public.device_keys (user_id, is_active, last_seen_at desc);
