-- 00_setup_all.sql
-- One-time setup for the Restaurant app. Run this whole file once in Supabase -> SQL Editor.
-- Safe to re-run (all statements use IF NOT EXISTS / ON CONFLICT / idempotent alters).

-- Table Rewards: database schema
-- Run this whole file once in Supabase -> SQL Editor.

create extension if not exists pgcrypto;

-- Customers: one row per phone number
create table if not exists customers (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  phone       text not null unique,
  birthday    date not null,
  points      integer not null default 0,
  created_at  timestamptz not null default now()
);

-- Reward codes: active for 7 days, reminder on day 7, expires on day 14
create table if not exists codes (
  id           uuid primary key default gen_random_uuid(),
  customer_id  uuid not null references customers(id) on delete cascade,
  code         text not null unique,
  status       text not null default 'active' check (status in ('active','used','expired')),
  reminder_at  timestamptz not null,
  expires_at   timestamptz not null,
  redeemed_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists codes_customer_idx on codes(customer_id);

-- Dishes: the menu
create table if not exists dishes (
  id           text primary key,
  name         text not null,
  price        integer not null check (price >= 0),
  note         text,
  emoji        text,
  tags         text[] not null default '{}',
  gluten_free  boolean not null default false,
  active       boolean not null default true,
  sort         integer not null default 0
);

-- Orders
create table if not exists orders (
  id           uuid primary key default gen_random_uuid(),
  customer_id  uuid references customers(id) on delete set null,
  code_id      uuid references codes(id) on delete set null,
  table_no     text not null default '1',
  status       text not null default 'placed' check (status in ('placed','paid','served','cancelled')),
  subtotal     integer not null,
  discount     integer not null default 0,
  total        integer not null,
  payment_method text,
  created_at   timestamptz not null default now(),
  paid_at      timestamptz
);
create index if not exists orders_created_idx on orders(created_at desc);

create table if not exists order_items (
  id          bigserial primary key,
  order_id    uuid not null references orders(id) on delete cascade,
  dish_id     text not null references dishes(id),
  name        text not null,
  unit_price  integer not null,
  qty         integer not null check (qty > 0)
);

-- Card payments (Flutterwave)
create table if not exists payments (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid not null references orders(id) on delete cascade,
  provider        text not null default 'flutterwave',
  tx_ref          text not null unique,
  provider_tx_id  text,
  amount          integer not null,
  currency        text not null default 'UGX',
  status          text not null default 'pending' check (status in ('pending','successful','failed')),
  raw             jsonb,
  created_at      timestamptz not null default now()
);

-- Outgoing messages (SMS / WhatsApp). A sender job will send 'queued' rows later.
create table if not exists messages (
  id            uuid primary key default gen_random_uuid(),
  customer_id   uuid references customers(id) on delete cascade,
  kind          text not null check (kind in ('welcome','reminder_day7','final_day14','review','birthday')),
  channel       text not null default 'sms' check (channel in ('sms','whatsapp')),
  body          text not null,
  status        text not null default 'queued' check (status in ('queued','sent','failed')),
  scheduled_for timestamptz not null default now(),
  sent_at       timestamptz,
  created_at    timestamptz not null default now()
);
create index if not exists messages_queue_idx on messages(status, scheduled_for);

-- Reviews (Google review happens on Google; we store the rating for the restaurant)
create table if not exists reviews (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null unique references orders(id) on delete cascade,
  stars       integer not null check (stars between 1 and 5),
  comment     text,
  created_at  timestamptz not null default now()
);

-- Row Level Security: on for every table, no public policies.
-- The website only talks to these tables through Netlify functions, which use the service role key.
alter table customers    enable row level security;
alter table codes        enable row level security;
alter table dishes       enable row level security;
alter table orders       enable row level security;
alter table order_items  enable row level security;
alter table payments     enable row level security;
alter table messages     enable row level security;
alter table reviews      enable row level security;

-- Seed menu (safe to re-run)
insert into dishes (id, name, price, note, emoji, tags, gluten_free, sort) values
  ('beans',   'Beans & posho',    8000,  'Slow-cooked beans',         '🫘', '{cheap,vegetarian}', true,  1),
  ('matooke', 'Matooke',         10000,  'Steamed green bananas',     '🍌', '{cheap,vegetarian}', true,  2),
  ('samosa',  'Vegetable samosa', 6000,  'Wheat pastry',              '🥟', '{appetizer,vegetarian,cheap}', false, 3),
  ('chips',   'Chips & salad',   12000,  'Fresh salad',               '🍟', '{cheap}',            true,  4),
  ('stew',    'Chicken stew',    18000,  'Contains wheat thickener',  '🍗', '{chicken}',          false, 5),
  ('grill',   'Grilled chicken', 22000,  'Greens, no bread',          '🍖', '{chicken}',          true,  6),
  ('fish',    'Fish fillet',     25000,  'Grilled tilapia',           '🐟', '{fish}',             true,  7)
on conflict (id) do nothing;

---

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

---

-- 003_dashboard_and_storage.sql
-- Admin dashboard: dish images/category/dietary tags, customer email, and the menu-images storage bucket.
-- Run in Supabase -> SQL Editor AFTER schema.sql and 002_openwa.sql. Safe to re-run.

-- ---------------------------------------------------------------------------
-- Dishes: image URL, category, dietary/allergy tags (keeps existing columns intact)
-- ---------------------------------------------------------------------------
alter table dishes
  add column if not exists image_url text;

alter table dishes
  add column if not exists category text;

alter table dishes
  add column if not exists dietary_tags text[] not null default '{}';

-- Helpful index for the dashboard menu list / category filters
create index if not exists dishes_category_idx on dishes(category);

-- ---------------------------------------------------------------------------
-- Customers: optional email (collected at signup, shown in CRM)
-- ---------------------------------------------------------------------------
alter table customers
  add column if not exists email text;

create index if not exists customers_email_idx on customers(email);

-- ---------------------------------------------------------------------------
-- Storage bucket `menu-images` for food photos (public read, server uploads)
-- NOTE: You can also create this bucket in Supabase -> Storage -> New bucket
--       (name: menu-images, public: yes). This statement is idempotent.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'menu-images',
  'menu-images',
  true,
  5242880, -- 5 MB
  array['image/jpeg','image/png','image/webp','image/gif']
)
on conflict (id) do update set
  public = true,
  file_size_limit = 5242880,
  allowed_mime_types = array['image/jpeg','image/png','image/webp','image/gif'];

-- The bucket being public makes uploaded images readable via their public URL.
-- If uploads are blocked by storage policies, add a policy in
-- Supabase -> Storage -> Policies for the menu-images bucket:
--   operation: SELECT, roles: public, with check: true
