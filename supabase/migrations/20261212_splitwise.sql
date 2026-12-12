-- 20261212_splitwise.sql
-- Shared Splitwise section: splits visible to every participant who has an
-- account, invite links for people who are not connected yet, and a friends
-- list that forms when an invite is accepted.
-- Run once in Supabase SQL Editor (after the earlier migrations). Idempotent.
begin;

-- ------------------------------------------------------------
-- 1. Tables
-- ------------------------------------------------------------

-- One row per invite link. The token is the secret part of the link.
create table if not exists public.split_invites (
  token        uuid primary key default gen_random_uuid(), -- secret: only the inviter can read it
  id           uuid not null unique default gen_random_uuid(), -- public reference used on split rows
  inviter_id   uuid not null default auth.uid() references auth.users (id) on delete cascade,
  inviter_name text not null check (char_length(trim(inviter_name)) between 1 and 60),
  name         text not null check (char_length(trim(name)) between 1 and 60), -- invitee, as the inviter named them
  accepted_by  uuid references auth.users (id) on delete set null,
  accepted_at  timestamptz,
  created_at   timestamptz not null default now()
);

-- Connections between two accounts (stored both ways, each with the name that user sees).
create table if not exists public.split_friends (
  user_id     uuid not null references auth.users (id) on delete cascade,
  friend_id   uuid not null references auth.users (id) on delete cascade,
  friend_name text not null,
  created_at  timestamptz not null default now(),
  primary key (user_id, friend_id),
  check (user_id <> friend_id)
);

create table if not exists public.shared_splits (
  id          uuid primary key default gen_random_uuid(),
  created_by  uuid not null default auth.uid() references auth.users (id) on delete cascade,
  description text not null check (char_length(trim(description)) between 1 and 200),
  amount      numeric(12,2) not null check (amount > 0),
  spent_on    date not null default current_date,
  created_at  timestamptz not null default now()
);

create table if not exists public.shared_split_members (
  id           uuid primary key default gen_random_uuid(),
  split_id     uuid not null references public.shared_splits (id) on delete cascade,
  user_id      uuid references auth.users (id) on delete set null,     -- null until the person joins
  invite_id    uuid references public.split_invites (id) on delete set null,   -- pending invite (never the secret token)
  name         text not null,
  share        numeric(12,2) not null check (share >= 0),
  is_payer     boolean not null default false,
  settled_at   timestamptz
);

create index if not exists shared_split_members_split_idx  on public.shared_split_members (split_id);
create index if not exists shared_split_members_user_idx   on public.shared_split_members (user_id);
create index if not exists shared_split_members_invite_idx on public.shared_split_members (invite_id);
create index if not exists split_invites_inviter_idx       on public.split_invites (inviter_id);

-- ------------------------------------------------------------
-- 2. Row Level Security. Reads are limited to participants; every write
--    except deleting your own split goes through the functions below.
-- ------------------------------------------------------------

alter table public.split_invites        enable row level security;
alter table public.split_friends        enable row level security;
alter table public.shared_splits        enable row level security;
alter table public.shared_split_members enable row level security;

create or replace function public.is_split_member(p_split uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.shared_splits s where s.id = p_split and s.created_by = auth.uid())
      or exists (select 1 from public.shared_split_members m where m.split_id = p_split and m.user_id = auth.uid());
$$;
revoke all on function public.is_split_member(uuid) from public;
grant execute on function public.is_split_member(uuid) to authenticated;

drop policy if exists "own invites" on public.split_invites;
create policy "own invites" on public.split_invites for select using (inviter_id = auth.uid() or accepted_by = auth.uid());

drop policy if exists "own friends" on public.split_friends;
create policy "own friends" on public.split_friends for select using (user_id = auth.uid());

drop policy if exists "participants read" on public.shared_splits;
create policy "participants read" on public.shared_splits for select using (public.is_split_member(id));
drop policy if exists "creator deletes" on public.shared_splits;
create policy "creator deletes" on public.shared_splits for delete using (created_by = auth.uid());

drop policy if exists "participants read" on public.shared_split_members;
create policy "participants read" on public.shared_split_members for select using (public.is_split_member(split_id));

-- ------------------------------------------------------------
-- 3. Create a split. p = {description, amount, spent_on, my_name, members:[
--      {name, share, is_payer, is_me?, friend_id?, invite_id?}]}
--    Members that are neither me, a friend nor an existing invite get a new
--    invite. Returns {id, invites:[{name, id, token}]}.
-- ------------------------------------------------------------

create or replace function public.create_shared_split(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  new_split_id uuid;
  m jsonb;
  total numeric := 0;
  me_count int := 0;
  payer_count int := 0;
  share_amount numeric;
  member_name text;
  member_user uuid;
  member_invite uuid;
  inv public.split_invites%rowtype;
  names text[] := '{}';
  users uuid[] := '{}';
  created jsonb := '[]';
  my_name text := left(trim(coalesce(p->>'my_name', '')), 60);
begin
  if uid is null then raise exception 'Sign in to split bills'; end if;
  if my_name = '' then my_name := 'Friend'; end if;
  if jsonb_typeof(p->'members') is distinct from 'array' or jsonb_array_length(p->'members') < 2 then
    raise exception 'Add at least one friend';
  end if;
  if jsonb_array_length(p->'members') > 50 then raise exception 'Too many people in one split'; end if;
  if coalesce(trim(p->>'description'), '') = '' then raise exception 'Add a description'; end if;
  if (p->>'amount')::numeric <= 0 or (p->>'amount')::numeric <> round((p->>'amount')::numeric, 2) then
    raise exception 'Enter a valid amount';
  end if;

  insert into public.shared_splits (created_by, description, amount, spent_on)
  values (uid, left(trim(p->>'description'), 200), (p->>'amount')::numeric, coalesce((p->>'spent_on')::date, current_date))
  returning id into new_split_id;

  for m in select value from jsonb_array_elements(p->'members') loop
    share_amount := (m->>'share')::numeric;
    if share_amount is null or share_amount < 0 or share_amount <> round(share_amount, 2) then
      raise exception 'Invalid share amount';
    end if;
    member_user := null;
    member_invite := null;
    if coalesce((m->>'is_me')::boolean, false) then
      me_count := me_count + 1;
      member_user := uid;
      member_name := my_name;
    else
      member_name := left(trim(coalesce(m->>'name', '')), 60);
      if member_name = '' then raise exception 'Every person needs a name'; end if;
      if m->>'friend_id' is not null then
        select f.friend_id into member_user from public.split_friends f
          where f.user_id = uid and f.friend_id = (m->>'friend_id')::uuid;
        if member_user is null then raise exception '% is not in your friends', member_name; end if;
      elsif m->>'invite_id' is not null then
        select * into inv from public.split_invites i where i.id = (m->>'invite_id')::uuid and i.inviter_id = uid;
        if not found then raise exception 'Invite for % not found', member_name; end if;
        if inv.accepted_by is not null then member_user := inv.accepted_by; else member_invite := inv.id; end if;
      else
        insert into public.split_invites (inviter_id, inviter_name, name) values (uid, my_name, member_name)
          returning * into inv;
        member_invite := inv.id;
        created := created || jsonb_build_object('name', member_name, 'id', inv.id, 'token', inv.token);
      end if;
    end if;
    if lower(member_name) = any(names) then raise exception 'Duplicate person: %', member_name; end if;
    if member_user is not null and member_user = any(users) then raise exception 'Duplicate person: %', member_name; end if;
    names := array_append(names, lower(member_name));
    if member_user is not null then users := array_append(users, member_user); end if;
    if coalesce((m->>'is_payer')::boolean, false) then payer_count := payer_count + 1; end if;
    total := total + share_amount;
    insert into public.shared_split_members (split_id, user_id, invite_id, name, share, is_payer)
    values (new_split_id, member_user, member_invite, member_name, share_amount, coalesce((m->>'is_payer')::boolean, false));
  end loop;

  if me_count <> 1 then raise exception 'Include yourself once'; end if;
  if payer_count <> 1 then raise exception 'Choose who paid'; end if;
  if total <> (p->>'amount')::numeric then raise exception 'Shares must add up to the bill'; end if;
  -- The payer's own share is never "owed"; mark it settled from the start.
  update public.shared_split_members set settled_at = now() where shared_split_members.split_id = new_split_id and is_payer;

  return jsonb_build_object('id', new_split_id, 'invites', created);
end;
$$;
revoke all on function public.create_shared_split(jsonb) from public;
grant execute on function public.create_shared_split(jsonb) to authenticated;

-- ------------------------------------------------------------
-- 4. Settle (or reopen) one person's share. Allowed for the payer, the
--    person themself, or the split's creator.
-- ------------------------------------------------------------

create or replace function public.set_split_member_settled(p_member uuid, p_settled boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  mem public.shared_split_members%rowtype;
  allowed boolean;
begin
  if uid is null then raise exception 'Sign in to settle'; end if;
  select * into mem from public.shared_split_members where id = p_member for update;
  if not found then raise exception 'Share not found'; end if;
  if mem.is_payer then raise exception 'The payer has nothing to settle'; end if;
  select mem.user_id = uid
      or exists (select 1 from public.shared_splits s where s.id = mem.split_id and s.created_by = uid)
      or exists (select 1 from public.shared_split_members p where p.split_id = mem.split_id and p.is_payer and p.user_id = uid)
    into allowed;
  if not coalesce(allowed, false) then raise exception 'Only the payer or this person can settle this share'; end if;
  update public.shared_split_members set settled_at = case when p_settled then now() else null end where id = p_member;
end;
$$;
revoke all on function public.set_split_member_settled(uuid, boolean) from public;
grant execute on function public.set_split_member_settled(uuid, boolean) to authenticated;

-- ------------------------------------------------------------
-- 5. Invites: a public preview for the landing page (the token is the
--    secret), and acceptance that links the person's pending shares.
-- ------------------------------------------------------------

create or replace function public.get_split_invite(p_token uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('inviter_name', i.inviter_name, 'name', i.name, 'accepted', i.accepted_by is not null)
  from public.split_invites i where i.token = p_token;
$$;
revoke all on function public.get_split_invite(uuid) from public;
grant execute on function public.get_split_invite(uuid) to anon, authenticated;

create or replace function public.accept_split_invite(p_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  inv public.split_invites%rowtype;
  linked int;
begin
  if uid is null then raise exception 'Sign in to accept this invite'; end if;
  select * into inv from public.split_invites where token = p_token for update;
  if not found then raise exception 'This invite link is not valid'; end if;
  if inv.inviter_id = uid then raise exception 'This is your own invite link. Share it with your friend.'; end if;
  if inv.accepted_by is not null and inv.accepted_by <> uid then raise exception 'This invite was already used by someone else'; end if;

  update public.split_invites set accepted_by = uid, accepted_at = coalesce(accepted_at, now()) where token = p_token;

  -- Link pending shares, except in splits this account is already part of.
  update public.shared_split_members m set user_id = uid
   where m.invite_id = inv.id and m.user_id is null
     and not exists (select 1 from public.shared_split_members o where o.split_id = m.split_id and o.user_id = uid);
  get diagnostics linked = row_count;

  insert into public.split_friends (user_id, friend_id, friend_name) values (inv.inviter_id, uid, inv.name)
    on conflict (user_id, friend_id) do nothing;
  insert into public.split_friends (user_id, friend_id, friend_name) values (uid, inv.inviter_id, inv.inviter_name)
    on conflict (user_id, friend_id) do nothing;

  return jsonb_build_object('inviter_name', inv.inviter_name, 'linked', linked);
end;
$$;
revoke all on function public.accept_split_invite(uuid) from public;
grant execute on function public.accept_split_invite(uuid) to authenticated;

-- ------------------------------------------------------------
-- 6. Realtime so every participant sees new splits and settlements live.
-- ------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'shared_split_members') then
    alter publication supabase_realtime add table public.shared_split_members;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'shared_splits') then
    alter publication supabase_realtime add table public.shared_splits;
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
