-- 002_openwa.sql
-- OpenWA WhatsApp integration: opt-in fields, referral tracking, idempotent messages, campaigns.
-- Run this in Supabase -> SQL Editor (after schema.sql). Safe to re-run.

-- Customers: WhatsApp opt-in, opt-out timestamp, referral tracking
alter table customers
  add column if not exists whatsapp_opt_in boolean not null default true;

alter table customers
  add column if not exists opted_out_at timestamptz;

alter table customers
  add column if not exists referral_code text unique;

alter table customers
  add column if not exists referred_by uuid references customers(id);

-- Messages: idempotency key so the same send is never queued/delivered twice
alter table messages
  add column if not exists idempotency_key text unique;

-- Extend the kind check constraint for referral / blast message types
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_kind_check' and conrelid = 'messages'::regclass
  ) then
    alter table messages
      add constraint messages_kind_check check (kind in ('welcome','reminder_day7','final_day14','review','birthday','referral','blast'));
  else
    drop constraint if exists messages_kind_check;
    alter table messages
      add constraint messages_kind_check check (kind in ('welcome','reminder_day7','final_day14','review','birthday','referral','blast'));
  end if;
end $$;

-- Campaigns: slow-day blast records
create table if not exists campaigns (
  id           uuid primary key default gen_random_uuid(),
  body         text not null,
  audience     text not null default 'all' check (audience in ('all','unredeemed','loyal')),
  scheduled_at timestamptz not null default now(),
  created_by   text,
  created_at   timestamptz not null default now()
);

-- Webhook event dedup for incoming OpenWA messages
create table if not exists webhook_events (
  id          uuid primary key default gen_random_uuid(),
  idempotency_key text unique not null,
  received_at timestamptz not null default now()
);

-- Indexes
create index if not exists customers_opt_in_idx on customers(whatsapp_opt_in, opted_out_at);
create index if not exists customers_referral_idx on customers(referral_code);
create index if not exists messages_idempotency_idx on messages(idempotency_key);
create index if not exists messages_whatsapp_queue_idx on messages(status, scheduled_for) where channel = 'whatsapp';

-- Row Level Security for new tables
alter table campaigns enable row level security;
alter table webhook_events enable row level security;
