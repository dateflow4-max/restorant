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
