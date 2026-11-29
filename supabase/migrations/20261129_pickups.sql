-- pickups: a step's finished reply, locked with a key only the phone holds, parked until the page collects it.
-- Deleted on collection, and swept after 30 minutes. Only the clinical_notes function (service role) touches it.
create table public.pickups (
  id uuid primary key,
  step text not null check (step in ('questions', 'note')),
  status text not null default 'working' check (status in ('working', 'ready', 'failed')),
  locked_result text,
  error text,
  created_at timestamptz not null default now()
);
alter table public.pickups enable row level security;
revoke all on public.pickups from anon, authenticated;
comment on table public.pickups is 'Clinical Notes: parked step results (encrypted with a phone-held key), deleted on collection or after 30 min.';
