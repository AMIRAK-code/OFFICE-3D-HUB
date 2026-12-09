-- Office Board on Supabase.
-- All board data lives in office.docs as JSON documents (one row per item), mirroring the
-- original data/db.json. Only the `office` edge function reads or writes it; browsers get
-- their data from that function and live updates over private Realtime channels.

create schema if not exists office;

create table office.docs (
  col text not null,
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);

-- Which signed-in browser (anonymous Supabase Auth user) is which person.
create table office.members (
  auth_uid uuid primary key references auth.users (id) on delete cascade,
  user_id text not null,
  created_at timestamptz not null default now()
);
create index members_user_id on office.members (user_id);

-- Stacking order of things on the wall.
create sequence office.wall_z;

-- Belt and braces: nothing here is reachable through the public API.
alter table office.docs enable row level security;
alter table office.members enable row level security;
revoke all on all tables in schema office from anon, authenticated;
revoke all on all sequences in schema office from anon, authenticated;

-- The person behind the current Realtime connection, or null for strangers.
create function office.member_id() returns text
language sql stable security definer set search_path = '' as $$
  select user_id from office.members where auth_uid = (select auth.uid())
$$;
revoke all on function office.member_id() from public;
grant usage on schema office to authenticated;
grant execute on function office.member_id() to authenticated;

-- Realtime channels (all private):
--   office       board updates, sent only by the edge function
--   office-live  cursors, clicks and who's online, sent by members' browsers
--   user:<id>    that person's sticker mail and notifications
create policy "office members receive" on realtime.messages
  for select to authenticated
  using (
    office.member_id() is not null
    and (
      realtime.topic() in ('office', 'office-live')
      or realtime.topic() = 'user:' || office.member_id()
    )
  );

create policy "office members share cursors and presence" on realtime.messages
  for insert to authenticated
  with check (
    office.member_id() is not null
    and realtime.topic() = 'office-live'
  );

-- Uploaded avatars, stickers and photos. Readable by link (names are random), written only
-- by the edge function.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('uploads', 'uploads', true, 2621440, array['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
on conflict (id) do nothing;
