-- Apply only after draining legacy Cosmoshub writers. Permanent enrollment.
begin;

set
  local lock_timeout = '5s';

set
  local statement_timeout = '30s';

-- SHARE ROW EXCLUSIVE conflicts with concurrent direct DML, including inserts.
lock table public.chains,
public.sync_statuses,
public.blocks,
public.validators,
public.slashing_events in share row exclusive mode;

insert into
  public.chains (name)
values
  ('cosmoshub')
on conflict (name) do nothing;

insert into
  public.sync_statuses (chain_id, block_height)
select
  id,
  1
from
  public.chains
where
  name = 'cosmoshub'
on conflict (chain_id) do nothing;

insert into
  indexer.chain_work_state (
    chain_id,
    network_id,
    protocol_version,
    legacy_cursor
  )
select
  c.id,
  'cosmoshub-4',
  1,
  s.block_height
from
  public.chains c
  join public.sync_statuses s on s.chain_id = c.id
where
  c.name = 'cosmoshub';

commit;
