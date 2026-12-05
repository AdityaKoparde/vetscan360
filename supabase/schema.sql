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

alter table public.readings
  add column if not exists device_key text generated always as (upper(btrim(device_id))) stored,
  add column if not exists pet_key    text generated always as (btrim(pet_id)) stored;

create index if not exists readings_ts_idx            on public.readings (ts desc);
create index if not exists readings_device_key_ts_idx on public.readings (device_key, ts desc);
create index if not exists readings_pet_key_ts_idx    on public.readings (pet_key, ts desc);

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

revoke all on public.readings from anon, authenticated;
grant insert on public.readings to anon, authenticated;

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

alter table public.pets         enable row level security;
alter table public.reports      enable row level security;
alter table public.applications enable row level security;

revoke all on public.pets         from anon, authenticated;
revoke all on public.reports      from anon, authenticated;
revoke all on public.applications from anon, authenticated;

create table if not exists public.admins (
  id   text primary key,
  role text not null default 'admin'
);

alter table public.admins enable row level security;
revoke all on public.admins from anon, authenticated;
