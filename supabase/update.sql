create table if not exists public.store_data (id int primary key, version int not null, value jsonb not null);
create table if not exists public.trx (
  order_id text primary key, idtrx text not null, product_id text not null, var_id text,
  qty int not null, amount int not null, title text not null,
  status text not null default 'PENDING', codes jsonb, created_at timestamptz not null default now());
-- RLS aktif tanpa policy: hanya server (secret key) yang bisa akses
alter table public.store_data enable row level security;
alter table public.trx enable row level security;
-- Tutup celah: user bisa menjadikan dirinya admin / membuat order "PAID" palsu
drop policy if exists "Users can update own display_name" on public.profiles;
drop policy if exists "Users insert own orders" on public.orders;
-- Profil member dibuat otomatis
create or replace function public.new_profile() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id, display_name, email) values (new.id, coalesce(new.raw_user_meta_data->>'display_name', split_part(new.email,'@',1), 'Member'), new.email) on conflict do nothing;
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.new_profile();
alter table public.trx add column if not exists panel jsonb;
