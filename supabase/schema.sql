-- ============================================================================
-- VETSCAN 360 — Supabase schema (primary store)
-- ============================================================================
-- Run once: Supabase dashboard → SQL Editor → New query → paste → Run.
-- Re-running is safe: every statement is idempotent.
--
-- Five tables:
--   readings      device feed, written by the collar with the publishable key.
--   pets          animals, written through /api/data.
--   reports       screening reports, written through /api/data.
--   applications  vet registrations, written through /api/data.
--   admins        site admins, written by hand (see the bottom of this file).
--
-- The four app tables hold the record in a `data` jsonb column, exactly as the
-- app built it, plus the few columns the database filters and sorts on. That
-- way nothing is lost in translation and adding a field to a report needs no
-- migration here. They are reachable only through /api/data: RLS is on, no
-- policy is defined for the public roles, and privileges are revoked, so the
-- publishable key — the one on the collar — cannot read or write them.
--
-- Who may do what
--   • The collar (ESP32) holds the public publishable key (`sb_publishable_…`,
--     the legacy `anon` JWT in older projects) and may INSERT a reading.
--     That is the whole of its power: it cannot read, change or delete a row.
--   • A signed-in owner reads through /api/readings, which checks the account's
--     Firebase token on the server and then queries with the service role.
--     The browser never holds a database key at all.
--
-- The 20–50 °C check is the same range firestore.rules enforced, so a sensor
-- fault (-127 °C) is refused by the database instead of being stored.
-- ============================================================================

create table if not exists public.readings (
  id         uuid primary key default gen_random_uuid(),
  temp       double precision not null,
  species    text not null default '',
  device_id  text not null,
  pet_id     text,
  ts         timestamptz not null default now(),

  constraint readings_temp_range check (temp >= 20 and temp <= 50),
  constraint readings_species    check (species in ('', 'cow', 'dog', 'cat')),
  constraint readings_device_len check (char_length(device_id) between 1 and 32),
  constraint readings_pet_len    check (pet_id is null or char_length(pet_id) between 1 and 64)
);

-- The keys a scoped read filters on, kept by the database so the query and the
-- app agree on what "the same device" means.
--
-- js/pets.js readingBelongsToPet compares device ids ignoring case and
-- surrounding space, and trims pet ids before comparing them. The collar sends
-- whatever DEVICE_ID the sketch holds, so a sketch reading "can360-01" stores
-- rows that an `device_id = 'CAN360-01'` filter would never find — the panel
-- would say "no reading from this animal" for ever. Normalising here (and
-- indexing the normalised value) makes the server filter a superset of what
-- the browser accepts, and still lets `eq` use an index.
--
-- Calculated columns, so nothing has to be back-filled: existing rows get their
-- keys on the next read.
alter table public.readings
  add column if not exists device_key text generated always as (upper(btrim(device_id))) stored,
  add column if not exists pet_key    text generated always as (btrim(pet_id)) stored;

-- The queries the app makes: newest first across the feed, and newest first for
-- one animal (pet key or device key, from /api/readings). The scoped indexes
-- matter once a collar has been offline for a while: without them the backward
-- scan of readings_ts_idx has to walk every other collar's rows before it finds
-- 25 of this one's.
create index if not exists readings_ts_idx            on public.readings (ts desc);
create index if not exists readings_device_key_ts_idx on public.readings (device_key, ts desc);
create index if not exists readings_pet_key_ts_idx    on public.readings (pet_key, ts desc);

-- Superseded: the filter compares the normalised keys now, so these would only
-- duplicate the two above on every insert.
drop index if exists public.readings_device_ts_idx;
drop index if exists public.readings_pet_ts_idx;

alter table public.readings enable row level security;

drop policy if exists "collar inserts a reading" on public.readings;
create policy "collar inserts a reading"
  on public.readings for insert
  to anon, authenticated
  with check (
    temp >= 20 and temp <= 50
    and char_length(device_id) between 1 and 32
  );

-- No select/update/delete policy exists, and the public roles are not granted
-- any privilege beyond INSERT, so even a leaked publishable key cannot read the
-- feed.
revoke all on public.readings from anon, authenticated;
grant insert on public.readings to anon, authenticated;

-- ============================================================================
-- Pets, reports and vet registrations
-- ============================================================================
-- Supabase is the primary store for these; Firestore keeps a copy as the
-- backup (js/store.js writes both). Nothing here is reachable by a browser
-- key: /api/data verifies the Firebase token, scopes every query to that uid
-- and connects with the secret key, which bypasses RLS.

create table if not exists public.pets (
  id         text primary key,
  owner_uid  text not null,
  data       jsonb not null,
  created_at timestamptz not null default now(),
  archived   boolean not null default false
);

create table if not exists public.reports (
  id         text primary key,
  owner_uid  text not null,
  pet_id     text,
  status     text not null default 'pending',
  data       jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists public.applications (
  id         text primary key,
  owner_uid  text not null,
  status     text not null default 'pending',
  data       jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists pets_owner_created_idx
  on public.pets (owner_uid, created_at);
create index if not exists reports_owner_created_idx
  on public.reports (owner_uid, created_at desc);
create index if not exists reports_created_idx
  on public.reports (created_at desc);
create index if not exists applications_status_idx
  on public.applications (status);

-- Locked to the server function. No policy means no policy: with RLS on and no
-- grant, anon and authenticated cannot select, insert, update or delete.
alter table public.pets         enable row level security;
alter table public.reports      enable row level security;
alter table public.applications enable row level security;

revoke all on public.pets         from anon, authenticated;
revoke all on public.reports      from anon, authenticated;
revoke all on public.applications from anon, authenticated;

-- Site admins. Firebase creates the first one in the console; /api/data reads
-- this table to decide who may see the vet queue and approve registrations.
-- Add your own uid once, from Authentication → Users in the Firebase console:
--
--   insert into public.admins (id, role) values ('<your-firebase-uid>', 'admin')
--     on conflict (id) do nothing;
create table if not exists public.admins (
  id   text primary key,
  role text not null default 'admin'
);

alter table public.admins enable row level security;
revoke all on public.admins from anon, authenticated;

-- Approved vets are read from `applications` (status = 'approved'), which is
-- the same record firestore.rules checks, so an approval made in the Vet panel
-- grants the queue on both backends.

-- Optional hygiene: drop readings older than 90 days so the free 500 MB lasts.
-- (Enable pg_cron in Database → Extensions first, then uncomment.)
-- select cron.schedule(
--   'vetscan360-prune-readings', '17 3 * * *',
--   $$delete from public.readings where ts < now() - interval '90 days'$$
-- );
