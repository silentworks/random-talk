-- TwoStrangers clone schema: anonymous matchmaking without message persistence.
create extension if not exists pgcrypto;

create table if not exists public.participants (
  id uuid primary key,
  status text not null default 'waiting' check (status in ('waiting', 'matched', 'offline')),
  room_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  user_a uuid not null references public.participants(id) on delete cascade,
  user_b uuid not null references public.participants(id) on delete cascade,
  created_at timestamptz not null default now(),
  ended_at timestamptz
);

create index if not exists participants_waiting_idx
  on public.participants (created_at)
  where status = 'waiting';

create index if not exists rooms_active_user_a_idx on public.rooms (user_a) where ended_at is null;
create index if not exists rooms_active_user_b_idx on public.rooms (user_b) where ended_at is null;

alter table public.participants enable row level security;
alter table public.rooms enable row level security;

drop policy if exists "participants read own row" on public.participants;
create policy "participants read own row"
  on public.participants for select
  to authenticated
  using (auth.uid() = id);

drop policy if exists "members read rooms" on public.rooms;
create policy "members read rooms"
  on public.rooms for select
  to authenticated
  using (auth.uid() = user_a or auth.uid() = user_b);

revoke all on public.participants from anon, authenticated;
revoke all on public.rooms from anon, authenticated;
grant select on public.participants to authenticated;
grant select on public.rooms to authenticated;

create or replace function public.matchmake()
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_partner uuid;
  v_room uuid;
begin
  if v_user is null then
    raise exception 'Not authenticated';
  end if;

  -- Matchmaking is a short critical section. Serializing it prevents two
  -- simultaneous callers from creating crossing or duplicate rooms.
  perform pg_advisory_xact_lock(727272);

  insert into public.participants (id, status, last_seen)
  values (v_user, 'waiting', now())
  on conflict (id) do update set
    last_seen = now(),
    updated_at = now(),
    created_at = case
      when public.participants.status = 'offline' then now()
      else public.participants.created_at
    end;

  select
    r.id,
    case when r.user_a = v_user then r.user_b else r.user_a end
  into v_room, v_partner
  from public.rooms r
  where r.ended_at is null
    and (r.user_a = v_user or r.user_b = v_user)
  order by r.created_at desc
  limit 1;

  if v_room is not null then
    update public.participants
    set status = 'matched', room_id = v_room, updated_at = now(), last_seen = now()
    where id = v_user;

    return jsonb_build_object(
      'state', 'matched',
      'room_id', v_room,
      'partner_id', v_partner
    );
  end if;

  update public.participants
  set status = 'waiting', room_id = null, updated_at = now(), last_seen = now()
  where id = v_user;

  select p.id into v_partner
  from public.participants p
  where p.status = 'waiting'
    and p.id <> v_user
    and p.last_seen > now() - interval '90 seconds'
  order by p.created_at asc
  limit 1
  for update skip locked;

  if v_partner is null then
    return jsonb_build_object('state', 'waiting');
  end if;

  insert into public.rooms (user_a, user_b)
  values (v_user, v_partner)
  returning id into v_room;

  update public.participants
  set status = 'matched', room_id = v_room, updated_at = now(), last_seen = now()
  where id in (v_user, v_partner);

  return jsonb_build_object(
    'state', 'matched',
    'room_id', v_room,
    'partner_id', v_partner
  );
end;
$$;

create or replace function public.end_room(p_room_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_a uuid;
  v_user_b uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated';
  end if;

  update public.rooms
  set ended_at = now()
  where id = p_room_id
    and ended_at is null
    and (auth.uid() = user_a or auth.uid() = user_b)
  returning user_a, user_b into v_user_a, v_user_b;

  if not found then
    return false;
  end if;

  -- Only clear rows that have not already entered another matchmaking flow.
  update public.participants
  set status = 'offline', room_id = null, updated_at = now()
  where id in (v_user_a, v_user_b)
    and room_id = p_room_id;

  return true;
end;
$$;

create or replace function public.leave_queue()
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    return false;
  end if;

  update public.participants
  set status = 'offline', room_id = null, updated_at = now()
  where id = auth.uid()
    and status = 'waiting';

  return true;
end;
$$;

revoke all on function public.matchmake() from public, anon, authenticated;
revoke all on function public.end_room(uuid) from public, anon, authenticated;
revoke all on function public.leave_queue() from public, anon, authenticated;
grant execute on function public.matchmake() to authenticated;
grant execute on function public.end_room(uuid) to authenticated;
grant execute on function public.leave_queue() to authenticated;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'participants'
  ) then
    alter publication supabase_realtime add table public.participants;
  end if;
end;
$$;
