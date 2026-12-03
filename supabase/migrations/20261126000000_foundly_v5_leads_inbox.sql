-- ============================================================================
-- Foundly v5: the work that comes back at you.
--
-- v4 made the agent able to send things out. This adds the other direction:
-- people replying, and prospects to chase. Without this, "Milo closes your
-- deals and replies to your customers" is a document, not a job.
--
-- Two tables, deliberately separate:
--   leads           — people you might sell to. Owned by the user, internal.
--   inbox_messages  — mail that arrived. Contains a stranger's email address,
--                     so it is readable ONLY by the owner and written ONLY by
--                     the service role.
--
-- Both are idempotent (create ... if not exists) because this file has to be
-- applicable to the live database, which already has v4 applied.
-- ============================================================================

-- ---------- leads ----------
create table if not exists public.leads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  -- Free text rather than an FK to a contacts table: a small business has
  -- twenty prospects and one spreadsheet, not a CRM schema.
  email text,
  phone text,
  company text,
  -- where they came from: instagram, referral, leads.find, a reply…
  source text,
  -- Reused across statuses: why they are or are not worth chasing.
  notes text,
  -- new → contacted → replied → won | lost. Ordered in code, not by an enum,
  -- so adding "meeting booked" later does not need a migration.
  status text not null default 'new'
    check (status in ('new','contacted','replied','won','lost')),
  -- The next thing someone has to do, and when. A prospect list without this
  -- is a list of names that rots.
  next_action text,
  next_action_at timestamptz,
  last_contact_at timestamptz,
  value_cents int,
  currency text not null default 'usd',
  inbox_message_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists leads_user_status on public.leads (user_id, status);
create index if not exists leads_next_action on public.leads (user_id, next_action_at)
  where next_action_at is not null;
-- A person should not be added twice by accident.
create unique index if not exists leads_user_email
  on public.leads (user_id, lower(email)) where email is not null;

alter table public.leads enable row level security;

drop policy if exists "own leads" on public.leads;
create policy "own leads" on public.leads
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ---------- inbox ----------
create table if not exists public.inbox_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  -- where it came from: 'gmail' (read via API) or 'forward' (inbound webhook)
  source text not null default 'forward',
  -- provider message id, so a redelivered webhook or a re-sync is idempotent
  external_id text,
  from_email text,
  from_name text,
  subject text,
  body text,
  snippet text,
  -- unread → read → replied → archived. `replied` is set only when a send
  -- actually left, never when a draft was written.
  status text not null default 'unread'
    check (status in ('unread','read','replied','archived')),
  received_at timestamptz not null default now(),
  replied_at timestamptz,
  -- the outbound_queue row that answered it, if any
  reply_queue_id uuid,
  created_at timestamptz not null default now(),
  unique (user_id, external_id)
);

create index if not exists inbox_user_status on public.inbox_messages (user_id, status, received_at desc);

alter table public.inbox_messages enable row level security;

-- Owners read their own mail. Nobody else can read it at all. Writes come from
-- the inbound webhook and the Gmail sync through the service role, which
-- bypasses RLS — so there is no insert policy for normal users.
drop policy if exists "own inbox read" on public.inbox_messages;
create policy "own inbox read" on public.inbox_messages
  for select using (auth.uid() = user_id);

drop policy if exists "own inbox update" on public.inbox_messages;
create policy "own inbox update" on public.inbox_messages
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ---------- per-user forwarding address ----------
-- A random local part rather than the user id: the address ends up in mail
-- headers, forwards and screenshots, and a guessable one would let anyone
-- deliver mail into someone else's inbox.
alter table public.profiles
  add column if not exists inbox_address text unique,
  add column if not exists inbox_enabled boolean not null default true;

comment on column public.profiles.inbox_address is
  'Local part (before the @) of this account''s forwarding address. Random, not derived from the user id.';

-- Backfill any existing accounts so nobody has to click anything to get one.
update public.profiles
set inbox_address = 'inbox-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
where inbox_address is null;

-- ---------------------------------------------------------------------------
-- The forwarding address, two honest shapes
-- ---------------------------------------------------------------------------
-- profiles.inbox_address holds EITHER a bare local part (paired with
-- INBOUND_DOMAIN on the deployment to make `local@domain`) OR a complete
-- address the owner was given by a mail provider, e.g.
-- `inbound@inbox.example.com`. lib/milo/inbox.ts:inboxAddressFor() is the only
-- place that turns this into something to show, and it returns null rather than
-- invent a domain. If INBOUND_DOMAIN is unset, accounts with a bare local part
-- see an honest "no inbound domain configured" panel instead of a fake address.
