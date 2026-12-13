-- Additive installation only. Enrollment is a separate, serialized migration.
begin;

set
  local lock_timeout = '5s';

set
  local statement_timeout = '30s';

create extension if not exists pgcrypto
with
  schema extensions;

create role indexer_window_writer nologin noinherit nobypassrls;

create schema indexer;

revoke all on schema indexer
from
  public,
  anon,
  authenticated,
  service_role;

revoke create on schema public
from
  public,
  anon,
  authenticated,
  service_role;

grant usage on schema public,
indexer,
extensions to indexer_window_writer;

alter default privileges in schema indexer
revoke
execute on functions
from
  public;

alter default privileges in schema indexer
revoke all on tables
from
  anon,
  authenticated,
  service_role;

create table
  indexer.chain_work_state (
    chain_id int primary key references public.chains (id),
    network_id text not null check (network_id = 'cosmoshub-4'),
    protocol_version int not null check (protocol_version = 1),
    owner_id uuid,
    generation bigint not null default 0 check (generation >= 0),
    lease_until timestamptz,
    pending_window_id uuid,
    enrolled_at timestamptz not null default clock_timestamp(),
    legacy_cursor int not null check (legacy_cursor > 0),
    legacy_coverage text not null default 'legacy_coverage_unknown' check (legacy_coverage = 'legacy_coverage_unknown'),
    check ((owner_id is null) = (lease_until is null))
  );

create table
  indexer.work_windows (
    id uuid primary key,
    chain_id int not null references indexer.chain_work_state (chain_id),
    network_id text not null check (network_id = 'cosmoshub-4'),
    base_height int not null check (base_height > 0),
    end_height int not null check (end_height > base_height),
    mode text not null,
    method_version text not null,
    coverage_class text not null,
    status text not null check (
      status in ('queued', 'pending', 'completed', 'superseded')
    ),
    root_window_id uuid not null,
    parent_window_id uuid,
    head_provenance jsonb not null,
    created_at timestamptz not null default clock_timestamp(),
    completed_at timestamptz,
    completion_generation bigint,
    subdivision_reason text,
    unique (chain_id, id),
    foreign key (chain_id, root_window_id) references indexer.work_windows (chain_id, id) deferrable initially deferred,
    foreign key (chain_id, parent_window_id) references indexer.work_windows (chain_id, id),
    check (
      (
        mode = 'heuristic'
        and method_version = 'cosmoshub-heuristic-v1'
        and coverage_class = 'heuristic_non_exhaustive'
      )
      or (
        mode = 'sequential'
        and method_version = 'cosmoshub-sequential-v1'
        and coverage_class = 'bounded_event_scan'
        and end_height::bigint - base_height + 1 <= 100
      )
    ),
    check (
      status <> 'queued'
      or parent_window_id is not null
    )
  );

create unique index one_pending_window on indexer.work_windows (chain_id)
where
  status = 'pending';

alter table indexer.chain_work_state
add foreign key (chain_id, pending_window_id) references indexer.work_windows (chain_id, id);

create table
  indexer.window_receipts (
    window_id uuid primary key,
    chain_id int not null,
    owner_id uuid not null,
    generation bigint not null,
    result_digest text not null,
    receipt jsonb not null,
    completed_at timestamptz not null default clock_timestamp(),
    foreign key (chain_id, window_id) references indexer.work_windows (chain_id, id)
  );

create table
  indexer.window_resolutions (
    window_id uuid not null,
    chain_id int not null,
    transition_key text not null,
    validator text not null,
    before_seconds bigint not null,
    before_nanos int not null check (before_nanos between 0 and 999999999),
    after_seconds bigint not null,
    after_nanos int not null check (after_nanos between 0 and 999999999),
    before_query_height int not null,
    q int not null check (q = before_query_height + 1),
    outcome text not null check (
      outcome in ('supported_slash', 'consumer_downtime_observed')
    ),
    resolution jsonb not null,
    primary key (window_id, transition_key),
    foreign key (chain_id, window_id) references indexer.work_windows (chain_id, id),
    check (
      (after_seconds, after_nanos) > (before_seconds, before_nanos)
    )
  );

create table
  indexer.transition_witnesses (
    chain_id int not null,
    root_window_id uuid not null,
    transition_key text not null,
    origin_window_id uuid not null,
    owner_id uuid not null,
    generation bigint not null,
    transition jsonb not null,
    primary key (chain_id, root_window_id, transition_key),
    foreign key (chain_id, root_window_id) references indexer.work_windows (chain_id, id),
    foreign key (chain_id, origin_window_id) references indexer.work_windows (chain_id, id)
  );

create table
  indexer.window_transition_obligations (
    chain_id int not null,
    window_id uuid not null,
    root_window_id uuid not null,
    transition_key text not null,
    primary key (window_id, transition_key),
    foreign key (chain_id, window_id) references indexer.work_windows (chain_id, id),
    foreign key (chain_id, root_window_id, transition_key) references indexer.transition_witnesses (chain_id, root_window_id, transition_key)
  );

create table
  indexer.event_evidence (
    chain_id int not null,
    evidence_key text not null,
    execution_height int not null,
    header jsonb not null,
    event jsonb not null,
    primary key (chain_id, evidence_key),
    foreign key (chain_id, execution_height) references public.blocks (chain_id, height)
  );

create table
  indexer.consumer_downtime_observations (
    chain_id int not null,
    observation_key text not null,
    evidence_key text not null,
    validator text not null,
    monetary_effect text not null check (monetary_effect = 'not_established'),
    observation jsonb not null,
    primary key (chain_id, observation_key),
    foreign key (chain_id, evidence_key) references indexer.event_evidence (chain_id, evidence_key)
  );

create table
  indexer.window_evidence (
    chain_id int not null,
    window_id uuid not null,
    evidence_key text not null,
    primary key (window_id, evidence_key),
    foreign key (chain_id, window_id) references indexer.work_windows (chain_id, id),
    foreign key (chain_id, evidence_key) references indexer.event_evidence (chain_id, evidence_key)
  );

create table
  indexer.window_observations (
    chain_id int not null,
    window_id uuid not null,
    observation_key text not null,
    primary key (window_id, observation_key),
    foreign key (chain_id, window_id) references indexer.work_windows (chain_id, id),
    foreign key (chain_id, observation_key) references indexer.consumer_downtime_observations (chain_id, observation_key)
  );

create table
  indexer.work_operations (
    operation_id uuid primary key,
    chain_id int not null references indexer.chain_work_state (chain_id),
    kind text not null,
    request_digest text not null,
    owner_id uuid not null,
    generation bigint not null,
    window_id uuid,
    result jsonb not null,
    recorded_at timestamptz not null default clock_timestamp(),
    foreign key (chain_id, window_id) references indexer.work_windows (chain_id, id)
  );

create table
  indexer.window_boundary_resolutions (
    chain_id int not null,
    window_id uuid not null,
    observation_key text not null,
    prior_window_id uuid not null,
    transition_key text not null,
    primary key (window_id, observation_key),
    foreign key (chain_id, window_id) references indexer.work_windows (chain_id, id),
    foreign key (chain_id, prior_window_id) references indexer.work_windows (chain_id, id),
    foreign key (window_id, observation_key) references indexer.window_observations (window_id, observation_key),
    foreign key (prior_window_id, transition_key) references indexer.window_resolutions (window_id, transition_key)
  );

create table
  indexer.api_configuration (
    singleton boolean primary key default true check (singleton),
    previous_hooks text[] not null
  );

-- Helpers are private, qualified and invoker by default. Errors carry safe codes.
create function indexer.require (ok boolean, code text default 'P1000') returns void language plpgsql
set
  search_path = pg_catalog as $$
begin
  if ok is distinct from true then raise exception using errcode = code, message = 'Catch-up protocol rejected request'; end if;
end $$;

create function indexer.object_keys (
  value jsonb,
  allowed text[],
  required text[] default '{}'
) returns void language plpgsql
set
  search_path = pg_catalog as $$
begin
  perform indexer.require(jsonb_typeof(value) = 'object');
  perform indexer.require(not exists(select 1 from jsonb_object_keys(value) k where not k = any(allowed)) and value ?& required);
end $$;

create function indexer.integer (
  value jsonb,
  minimum bigint default 1,
  maximum bigint default 2147483647
) returns bigint language plpgsql immutable
set
  search_path = pg_catalog as $$
begin
  perform indexer.require(jsonb_typeof(value) = 'number' and value::text ~ '^-?[0-9]+$');
  perform indexer.require(value::numeric between minimum and maximum);
  return value::text::bigint;
end $$;

create function indexer.text_value (value jsonb, maximum int default 256) returns text language plpgsql immutable
set
  search_path = pg_catalog as $$
begin
  perform indexer.require(jsonb_typeof(value) = 'string' and length(value #>> '{}') between 1 and maximum);
  return value #>> '{}';
end $$;

create function indexer.exact_time (value jsonb) returns numeric language plpgsql immutable
set
  search_path = pg_catalog as $$
declare s text;
begin
  perform indexer.object_keys(value,array['seconds','nanos'],array['seconds','nanos']);
  s := indexer.text_value(value->'seconds');
  perform indexer.require(s ~ '^(0|-?[1-9][0-9]{0,11})$');
  perform indexer.require(s::bigint between -62135596800 and 253402300799);
  return s::numeric * 1000000000 + indexer.integer(value->'nanos',0,999999999);
end $$;

create function indexer.timestamp_json (value timestamptz) returns jsonb language sql stable
set
  search_path = pg_catalog as $$
  select case when value is null then null else jsonb_build_object('seconds',floor(extract(epoch from value))::bigint::text,
    'nanos',((extract(epoch from value)-floor(extract(epoch from value)))*1000000000)::int) end;
$$;

create function indexer.address (value jsonb) returns text language plpgsql immutable
set
  search_path = pg_catalog as $$
declare a text; chk bigint := 1; top bigint; v int; i int; c int;
  generators bigint[] := array[996825010,642813549,513874426,1027748829,705979059];
  hrp text := 'cosmosvalcons'; data text; alphabet text := 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
begin
  a := indexer.text_value(value,128);
  perform indexer.require(a ~ '^cosmosvalcons1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{38}$');
  -- Bech32 checksum over HRP expansion and the 20-byte consensus address.
  data := substring(a from 15);
  for i in 1..(length(hrp)*2+1+length(data)) loop
    if i <= length(hrp) then v := ascii(substr(hrp,i,1)) >> 5;
    elsif i = length(hrp)+1 then v := 0;
    elsif i <= length(hrp)*2+1 then v := ascii(substr(hrp,i-length(hrp)-1,1)) & 31;
    else v := strpos(alphabet,substr(data,i-length(hrp)*2-1,1))-1; end if;
    top := chk >> 25; chk := ((chk & 33554431) << 5) # v;
    for c in 0..4 loop if ((top >> c) & 1) = 1 then chk := chk # generators[c+1]; end if; end loop;
  end loop;
  perform indexer.require(chk = 1);
  return a;
end $$;

create function indexer.validate_transition (t jsonb, b int, e int) returns void language plpgsql
set
  search_path = pg_catalog as $$
declare q int; a text; k text;
begin
  perform indexer.object_keys(t,array['key','validator','before','after','beforeQueryHeight','afterQueryHeight','q'],array['key','validator','before','after','beforeQueryHeight','afterQueryHeight','q']);
  a := indexer.address(t->'validator'); q := indexer.integer(t->'q');
  perform indexer.require(indexer.integer(t->'beforeQueryHeight') = q-1 and indexer.integer(t->'afterQueryHeight') = q and q > b and q <= e);
  perform indexer.require(indexer.exact_time(t->'after') > indexer.exact_time(t->'before'));
  k := 'cosmoshub-4:'||a||':'||q||':'||(t->'before'->>'seconds')||'.'||lpad(t->'before'->>'nanos',9,'0')||':'||(t->'after'->>'seconds')||'.'||lpad(t->'after'->>'nanos',9,'0');
  perform indexer.require(t->>'key' = k);
end $$;

create function indexer.unique_array (items jsonb, key_name text) returns void language plpgsql
set
  search_path = pg_catalog as $$
begin
  perform indexer.require(jsonb_typeof(items) = 'array');
  perform indexer.require(not exists(select 1 from jsonb_array_elements(items) x group by x->>key_name having count(*) > 1));
end $$;

create function indexer.canonical_payload (p jsonb) returns jsonb language plpgsql immutable
set
  search_path = pg_catalog as $$
declare k text; a jsonb; x jsonb; xs jsonb; n text;
begin
  foreach k in array array['transitions','resolutions','validators','headers','checkedBlocks','endpointSnapshots','evidence','slashes','observations','boundaryResolutionRefs'] loop
    a := p->k;
    if jsonb_typeof(a) = 'array' then
      xs := '[]';
      for x in select value from jsonb_array_elements(a) loop
        foreach n in array array['slashKeys','consumerObservationKeys','observationKeys','sources'] loop
          if x ? n then x := jsonb_set(x,array[n],(select coalesce(jsonb_agg(value order by value::text),'[]') from jsonb_array_elements(x->n))); end if;
        end loop;
        xs := xs || jsonb_build_array(x);
      end loop;
      p := jsonb_set(p,array[k],(select coalesce(jsonb_agg(value order by value::text),'[]') from jsonb_array_elements(xs)));
    end if;
  end loop;
  return p;
end $$;

create function indexer.digest (value jsonb) returns text language sql immutable
set
  search_path = pg_catalog as $$
  select encode(extensions.digest(value::text,'sha256'),'hex');
$$;

-- Invoker guards inspect the effective writer BEFORE calling a narrow lookup.
create function indexer.protected_chain (id int) returns boolean language sql stable security definer
set
  search_path = pg_catalog as $$
  select exists(select 1 from indexer.chain_work_state where chain_id = id);
$$;

create function indexer.guard_shared_rows () returns trigger language plpgsql security invoker
set
  search_path = pg_catalog as $$
declare old_chain int; new_chain int;
begin
  if tg_table_name = 'chains' then
    if tg_op <> 'INSERT' then old_chain := old.id; end if;
    if tg_op <> 'DELETE' then new_chain := new.id; end if;
  else
    if tg_op <> 'INSERT' then old_chain := old.chain_id; end if;
    if tg_op <> 'DELETE' then new_chain := new.chain_id; end if;
  end if;
  if current_user <> 'indexer_window_writer' and (indexer.protected_chain(old_chain) or indexer.protected_chain(new_chain)) then
    raise exception using errcode = '42501', message = 'Protected chain requires window protocol';
  end if;
  if tg_op = 'DELETE' then return old; else return new; end if;
end $$;

create trigger catchup_guard before insert
or
update
or delete on public.sync_statuses for each row
execute function indexer.guard_shared_rows ();

create trigger catchup_guard before insert
or
update
or delete on public.blocks for each row
execute function indexer.guard_shared_rows ();

create trigger catchup_guard before insert
or
update
or delete on public.slashing_events for each row
execute function indexer.guard_shared_rows ();

create trigger catchup_guard before insert
or
update
or delete on public.validators for each row
execute function indexer.guard_shared_rows ();

create trigger catchup_guard before
update
or delete on public.chains for each row
execute function indexer.guard_shared_rows ();

grant
select
,
  insert,
update on public.chains,
public.sync_statuses,
public.blocks,
public.validators,
public.slashing_events to indexer_window_writer;

grant usage on sequence public.chains_id_seq,
public.sync_statuses_id_seq,
public.blocks_id_seq,
public.validators_id_seq,
public.slashing_events_id_seq to indexer_window_writer;

grant
select
,
  insert,
update on all tables in schema indexer to indexer_window_writer;

revoke insert,
update,
delete,
truncate,
references,
trigger on public.chains,
public.sync_statuses,
public.blocks,
public.validators,
public.slashing_events
from
  public,
  anon,
  authenticated;

revoke
truncate,
references,
trigger on public.chains,
public.sync_statuses,
public.blocks,
public.validators,
public.slashing_events
from
  service_role;

do $$ declare t text; begin
  foreach t in array array['chains','sync_statuses','blocks','validators','slashing_events'] loop
    execute format('create policy catchup_writer on public.%I for all to indexer_window_writer using (true) with check (true)',t);
  end loop;
end $$;

create function indexer.window_json (w indexer.work_windows) returns jsonb language sql stable
set
  search_path = pg_catalog as $$
  select jsonb_build_object('id',w.id,'networkId',w.network_id,'baseHeight',w.base_height,'endHeight',w.end_height,
    'mode',w.mode,'methodVersion',w.method_version,'coverageClass',w.coverage_class,'status',w.status,
    'rootWindowId',w.root_window_id,'parentWindowId',w.parent_window_id,
    'obligations',coalesce((select jsonb_agg(t.transition order by t.transition_key) from indexer.window_transition_obligations o
      join indexer.transition_witnesses t using(chain_id,root_window_id,transition_key) where o.window_id = w.id),'[]'));
$$;

create function indexer.state_json (c int) returns jsonb language sql stable
set
  search_path = pg_catalog as $$
  select jsonb_build_object('chainId',s.chain_id,'networkId',s.network_id,'protocolVersion',s.protocol_version,
    'cursor',p.block_height,'generation',s.generation::text,'ownerId',s.owner_id,'leaseUntil',indexer.timestamp_json(s.lease_until),
    'pending', (select indexer.window_json(w) from indexer.work_windows w where w.id = s.pending_window_id),
    'queued',coalesce((select jsonb_agg(indexer.window_json(w) order by w.base_height,w.end_height) from indexer.work_windows w where w.chain_id = c and w.status = 'queued'),'[]'),
    'latestReceipt',(select r.receipt from indexer.window_receipts r where r.chain_id = c order by r.completed_at desc,r.window_id limit 1))
  from indexer.chain_work_state s join public.sync_statuses p using(chain_id) where s.chain_id = c;
$$;

create function indexer.envelope (
  c int,
  result jsonb,
  replayed boolean,
  owner uuid default null,
  gen bigint default null
) returns jsonb language sql volatile
set
  search_path = pg_catalog as $$
  select jsonb_build_object('version',1,'result',result,'replayed',replayed,'state',indexer.state_json(c),
    'serverNow',indexer.timestamp_json(clock_timestamp()),'actionable',coalesce((select s.owner_id = owner and s.generation = gen and s.lease_until > clock_timestamp() from indexer.chain_work_state s where chain_id = c),false));
$$;

-- Full graph validation is independent of TypeScript and runs before any writes.
create function indexer.validate_payload (p jsonb, w indexer.work_windows) returns void language plpgsql
set
  search_path = pg_catalog as $$
declare x jsonb; y jsonb; t jsonb; r jsonb; h jsonb; ev jsonb; a text; k text; n text; keys jsonb; src jsonb;
  ht int; ns numeric; ts timestamptz; expected_time text; event_key text; positions text; attr text;
begin
  perform indexer.object_keys(p,array['version','window','transitions','resolutions','validators','headers','checkedBlocks','endpointSnapshots','evidence','slashes','observations','metrics','boundaryResolutionRefs'],array['version','window','transitions','resolutions','validators','headers','checkedBlocks','endpointSnapshots','evidence','slashes','observations','metrics']);
  perform indexer.require(p->'version' = '1' and octet_length(p::text) <= 2097152);
  perform indexer.object_keys(p->'window',array['id','networkId','baseHeight','endHeight','mode','methodVersion','coverageClass']);
  perform indexer.require(p->'window' = indexer.window_json(w)-'status'-'rootWindowId'-'parentWindowId'-'obligations','P1007');
  foreach k in array array['transitions','resolutions','validators','headers','checkedBlocks','endpointSnapshots','evidence','slashes','observations'] loop
    n := case when k = 'validators' then 'valcons' when k in ('headers','checkedBlocks','endpointSnapshots') then 'height' when k = 'resolutions' then 'transition' else 'key' end;
    perform indexer.unique_array(p->k,n);
    perform indexer.require(jsonb_array_length(p->k) <= 1000);
  end loop;
  perform indexer.require(jsonb_array_length(p->'slashes')+jsonb_array_length(p->'observations') <= 1000);
  perform indexer.object_keys(p->'metrics',array['elapsedMs','queryCount'],array['elapsedMs','queryCount']);
  perform indexer.integer(p->'metrics'->'elapsedMs',0); perform indexer.integer(p->'metrics'->'queryCount',0);
  for t in select value from jsonb_array_elements(p->'transitions') loop perform indexer.validate_transition(t,w.base_height,w.end_height); end loop;
  perform indexer.require(jsonb_array_length(p->'transitions') = jsonb_array_length(p->'resolutions'));
  perform indexer.require(not exists(select 1 from jsonb_array_elements(p->'transitions') candidate where (select count(*) from jsonb_array_elements(p->'resolutions') resolution where resolution->'transition' = candidate) <> 1));
  perform indexer.require(not exists(select 1 from indexer.window_transition_obligations o join indexer.transition_witnesses t using(chain_id,root_window_id,transition_key)
    where o.window_id = w.id and not (p->'transitions' @> jsonb_build_array(t.transition))));
  for x in select value from jsonb_array_elements(p->'validators') loop
    perform indexer.object_keys(x,array['valcons','moniker','account','valoper','consensusPubkey'],array['valcons']);
    perform indexer.address(x->'valcons');
    foreach n in array array['moniker','account','valoper','consensusPubkey'] loop
      if x ? n then perform indexer.require(jsonb_typeof(x->n) = 'string' and length(x->>n) <= 128); end if;
    end loop;
  end loop;
  for h in select value from jsonb_array_elements(p->'headers') loop
    perform indexer.object_keys(h,array['height','networkId','time','rfc3339','normalizedTime','hash'],array['height','networkId','time','rfc3339','normalizedTime','hash']);
    ht := indexer.integer(h->'height'); ns := indexer.exact_time(h->'time');
    perform indexer.require(ht between w.base_height and w.end_height and h->>'networkId' = w.network_id);
    -- Public blocks.time is floor-to-millisecond UTC; exact nanos remain in audit.
    ts := to_timestamp((h->'time'->>'seconds')::bigint) + ((h->'time'->>'nanos')::int/1000000)*interval '1 millisecond';
    expected_time := to_char(ts at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    perform indexer.require(h->>'normalizedTime' = expected_time);
    attr := indexer.text_value(h->'rfc3339',40);
    perform indexer.require(attr ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$');
    -- Compare the second and fractional components without timestamptz rounding.
    perform indexer.require(to_char(to_timestamp((h->'time'->>'seconds')::bigint) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS') = left(attr,19));
    perform indexer.require(coalesce(nullif(rpad(substring(attr from '\.([0-9]+)Z$'),9,'0'),''),'0')::int = (h->'time'->>'nanos')::int);
    perform indexer.require(h->'hash' = 'null' or (jsonb_typeof(h->'hash') = 'string' and h->>'hash' ~ '^[A-Fa-f0-9]{64}$'));
  end loop;
  for x in select value from jsonb_array_elements(p->'checkedBlocks') loop
    perform indexer.object_keys(x,array['height','sources'],array['height','sources']); ht := indexer.integer(x->'height'); src := x->'sources';
    perform indexer.require(ht between w.base_height and w.end_height and jsonb_typeof(src) = 'array');
    perform indexer.require(src @> '["transaction"]' and (src @> '["begin_block","end_block"]' or src @> '["finalize_block"]'));
    perform indexer.require(not exists(select 1 from jsonb_array_elements(src) s where s not in ('"begin_block"','"end_block"','"finalize_block"','"transaction"')) and (select count(distinct value) = count(*) from jsonb_array_elements(src)));
    perform indexer.require(exists(select 1 from jsonb_array_elements(p->'headers') header_row where header_row->'height' = x->'height'));
  end loop;
  perform indexer.require(p->'checkedBlocks' @> jsonb_build_array(jsonb_build_object('height',w.base_height),jsonb_build_object('height',w.end_height)));
  if w.mode = 'sequential' then perform indexer.require(jsonb_array_length(p->'checkedBlocks') = w.end_height-w.base_height+1); end if;
  perform indexer.require(jsonb_array_length(p->'endpointSnapshots') = 2 and p->'endpointSnapshots' @> jsonb_build_array(jsonb_build_object('height',w.base_height),jsonb_build_object('height',w.end_height)));
  for x in select value from jsonb_array_elements(p->'endpointSnapshots') loop
    perform indexer.object_keys(x,array['height','total','pages','digest'],array['height','total','pages','digest']);
    perform indexer.integer(x->'total',1,1900); perform indexer.integer(x->'pages',2,20);
    perform indexer.require(x->>'digest' ~ '^[a-f0-9]{64}$');
  end loop;
  for t in select value from jsonb_array_elements(p->'transitions') loop
    perform indexer.require(not exists(select 1 from generate_series(greatest(w.base_height,(t->>'q')::int-2),least(w.end_height,(t->>'q')::int+2)) checked_height
      where not exists(select 1 from jsonb_array_elements(p->'checkedBlocks') b where (b->>'height')::int = checked_height)));
  end loop;
  for x in select value from jsonb_array_elements(p->'slashes') loop
    perform indexer.object_keys(x,array['key','height','address','power','reason'],array['key','height','address','power','reason']);
    a := indexer.address(x->'address'); ht := indexer.integer(x->'height'); perform indexer.integer(x->'power',-2147483648); perform indexer.text_value(x->'reason',64);
    perform indexer.require(x->>'key' = 'cosmoshub-4:'||ht||':'||a);
    perform indexer.require(exists(select 1 from jsonb_array_elements(p->'validators') v where v->>'valcons' = a));
    perform indexer.require(exists(select 1 from jsonb_array_elements(p->'evidence') e where e->>'canonicalSlashKey' = x->>'key'));
  end loop;
  for ev in select value from jsonb_array_elements(p->'evidence') loop
    perform indexer.object_keys(ev,array['key','height','position','type','attributes','canonicalSlashKey'],array['key','height','position','type','attributes','canonicalSlashKey']);
    ht := indexer.integer(ev->'height'); x := ev->'position'; perform indexer.text_value(ev->'type');
    perform indexer.require(exists(select 1 from jsonb_array_elements(p->'checkedBlocks') b where b->'height' = ev->'height' and b->'sources' @> jsonb_build_array(x->'section')));
    perform indexer.integer(x->'eventIndex',0);
    if x->>'section' = 'transaction' then
      perform indexer.object_keys(x,array['section','eventIndex','transactionIndex','transactionCode','messageIndex'],array['section','eventIndex','transactionIndex','transactionCode','messageIndex']);
      perform indexer.integer(x->'transactionIndex',0); perform indexer.integer(x->'transactionCode',0);
      perform indexer.require(x->'messageIndex' = 'null' or (jsonb_typeof(x->'messageIndex') = 'string' and x->>'messageIndex' ~ '^(0|[1-9][0-9]{0,19})$'));
      positions := 'transaction:'||(x->>'transactionIndex')||':'||(x->>'eventIndex');
    else
      perform indexer.object_keys(x,array['section','eventIndex'],array['section','eventIndex']);
      perform indexer.require(x->>'section' in ('begin_block','end_block','finalize_block')); positions := (x->>'section')||':'||(x->>'eventIndex');
    end if;
    event_key := 'cosmoshub-4:'||ht||':'||positions; perform indexer.require(ev->>'key' = event_key);
    perform indexer.require(jsonb_typeof(ev->'attributes') = 'array' and jsonb_array_length(ev->'attributes') <= 1000);
    for y in select value from jsonb_array_elements(ev->'attributes') loop
      perform indexer.object_keys(y,array['key','value'],array['key','value']); perform indexer.text_value(y->'key');
      perform indexer.require(jsonb_typeof(y->'value') = 'string' and length(y->>'value') <= 4096);
    end loop;
    if ev->'canonicalSlashKey' <> 'null' then
      perform indexer.require(ev->>'type' = 'slash' and (x->>'section' <> 'transaction' or x->'transactionCode' = '0'));
      select value into y from jsonb_array_elements(p->'slashes') s where s->>'key' = ev->>'canonicalSlashKey'; perform indexer.require(y is not null and y->'height' = ev->'height');
      foreach n in array array['address','power','reason'] loop
        select count(*)::text into attr from jsonb_array_elements(ev->'attributes') attribute where attribute->>'key' = n;
        perform indexer.require(attr = '1');
        perform indexer.require(exists(select 1 from jsonb_array_elements(ev->'attributes') attribute where attribute->>'key' = n and attribute->>'value' = y->>n));
      end loop;
    elsif ev->>'type' = 'slash' then
      -- Relevant malformed/unmatched canonical events may not be credited as empty.
      perform indexer.require(false);
    end if;
  end loop;
  for x in select value from jsonb_array_elements(p->'observations') loop
    perform indexer.object_keys(x,array['key','evidenceKey','validator','monetaryEffect'],array['key','evidenceKey','validator','monetaryEffect']);
    a := indexer.address(x->'validator'); perform indexer.require(x->>'monetaryEffect' = 'not_established' and x->>'key' = x->>'evidenceKey');
    select value into ev from jsonb_array_elements(p->'evidence') e where e->>'key' = x->>'evidenceKey';
    perform indexer.require(ev is not null and ev->>'type' = 'execute_consumer_chain_slash' and ev->'canonicalSlashKey' = 'null' and ev->'position'->>'section' = 'transaction' and ev->'position'->'transactionCode' = '0');
    foreach n in array array['module','validator_address','infraction_type','infraction_height','valset_update_id','msg_index'] loop
      perform indexer.require((select count(*) = 1 from jsonb_array_elements(ev->'attributes') attribute where attribute->>'key' = n));
      select attribute->>'value' into attr from jsonb_array_elements(ev->'attributes') attribute where attribute->>'key' = n;
      perform indexer.require(case n when 'module' then attr = 'provider' when 'validator_address' then attr = a when 'infraction_type' then attr = 'INFRACTION_DOWNTIME'
        when 'msg_index' then attr = ev->'position'->>'messageIndex' and attr ~ '^(0|[1-9][0-9]{0,19})$' else attr ~ '^[1-9][0-9]{0,19}$' end);
    end loop;
    perform indexer.require(exists(select 1 from jsonb_array_elements(p->'validators') v where v->>'valcons' = a));
  end loop;
  for r in select value from jsonb_array_elements(p->'resolutions') loop
    t := r->'transition'; perform indexer.validate_transition(t,w.base_height,w.end_height);
    if r->>'kind' = 'supported_slash' then
      perform indexer.object_keys(r,array['kind','transition','slashKeys','consumerObservationKeys'],array['kind','transition','slashKeys','consumerObservationKeys']);
      perform indexer.require(jsonb_typeof(r->'slashKeys') = 'array' and jsonb_array_length(r->'slashKeys') > 0);
      for x in select value from jsonb_array_elements(r->'slashKeys') loop
        perform indexer.require(exists(select 1 from jsonb_array_elements(p->'slashes') s where s->'key' = x and s->>'address' = t->>'validator' and abs((s->>'height')::int-(t->>'q')::int) <= 2));
      end loop;
      keys := r->'consumerObservationKeys';
    else
      perform indexer.object_keys(r,array['kind','transition','observationKeys','monetaryEffect'],array['kind','transition','observationKeys','monetaryEffect']);
      perform indexer.require(r->>'kind' = 'consumer_downtime_observed' and r->>'monetaryEffect' = 'not_established');
      keys := r->'observationKeys'; perform indexer.require(jsonb_typeof(keys) = 'array' and jsonb_array_length(keys) > 0);
      perform indexer.require(not exists(select 1 from jsonb_array_elements(p->'slashes') s where s->>'address' = t->>'validator' and abs((s->>'height')::int-(t->>'q')::int) <= 2));
    end if;
    perform indexer.require(jsonb_typeof(keys) = 'array' and (select count(*) = count(distinct value) from jsonb_array_elements(keys)));
    for x in select value from jsonb_array_elements(keys) loop
      perform indexer.require(exists(select 1 from jsonb_array_elements(p->'observations') o join jsonb_array_elements(p->'evidence') e on e->>'key' = o->>'evidenceKey'
        where o->'key' = x and o->>'validator' = t->>'validator' and abs((e->>'height')::int-(t->>'q')::int) <= 2));
    end loop;
  end loop;
  -- A provider event cannot discharge two distinct brackets or remain unbracketed.
  perform indexer.unique_array(coalesce(p->'boundaryResolutionRefs','[]'),'observationKey');
  perform indexer.require(jsonb_array_length(coalesce(p->'boundaryResolutionRefs','[]')) <= 1000);
  for x in select value from jsonb_array_elements(coalesce(p->'boundaryResolutionRefs','[]')) loop
    perform indexer.object_keys(x,array['observationKey','windowId','transitionKey'],array['observationKey','windowId','transitionKey']);
    perform indexer.require(exists(select 1 from indexer.window_resolutions previous_resolution
      join indexer.work_windows previous_window on previous_window.id = previous_resolution.window_id
      join indexer.window_receipts previous_receipt on previous_receipt.window_id = previous_window.id
      join indexer.window_observations previous_observation on previous_observation.window_id = previous_window.id
      join indexer.event_evidence previous_event on previous_event.chain_id = previous_observation.chain_id and previous_event.evidence_key = previous_observation.observation_key
      where previous_resolution.chain_id = w.chain_id and previous_window.end_height = w.base_height
        and previous_window.id = (x->>'windowId')::uuid and previous_resolution.transition_key = x->>'transitionKey'
        and previous_event.execution_height = w.base_height and previous_observation.observation_key = x->>'observationKey'
        and coalesce(previous_resolution.resolution->'observationKeys',previous_resolution.resolution->'consumerObservationKeys') @> jsonb_build_array(x->'observationKey')));
    perform indexer.require(exists(select 1 from jsonb_array_elements(p->'observations') observation where observation->>'key' = x->>'observationKey'));
  end loop;
  for x in select value from jsonb_array_elements(p->'observations') loop
    perform indexer.require((select count(*) from jsonb_array_elements(p->'resolutions') resolution where coalesce(resolution->'observationKeys',resolution->'consumerObservationKeys') @> jsonb_build_array(x->'key')) +
      (select count(*) from jsonb_array_elements(coalesce(p->'boundaryResolutionRefs','[]')) reference where reference->'observationKey' = x->'key') = 1);
  end loop;
end $$;

create function indexer.check_deadline (req jsonb) returns void language plpgsql
set
  search_path = pg_catalog as $$
declare deadline numeric;
begin
  deadline := indexer.exact_time(req->'notAfter');
  perform indexer.require(deadline > extract(epoch from clock_timestamp())*1000000000,'P1005');
  perform indexer.require(deadline <= (extract(epoch from clock_timestamp())+30)*1000000000,'P1000');
  perform indexer.integer(req->'budgetMs',1,30000);
end $$;

create function indexer.check_fence (req jsonb, s indexer.chain_work_state) returns void language plpgsql
set
  search_path = pg_catalog as $$
begin
  perform indexer.require(s.owner_id = (req->>'ownerId')::uuid and s.generation = (req->>'generation')::bigint and s.lease_until > clock_timestamp(),'P1001');
  perform indexer.check_deadline(req);
end $$;

create function indexer.commit_payload (
  req jsonb,
  s indexer.chain_work_state,
  w indexer.work_windows,
  p jsonb,
  dg text
) returns jsonb language plpgsql
set
  search_path = pg_catalog as $$
declare x jsonb; y jsonb; t jsonb; old_row record; old_json jsonb; next_id uuid; inserted int := 0; reused int := 0; obs_inserted int := 0; result jsonb;
begin
  perform indexer.validate_payload(p,w);
  -- All shared result locks are acquired deterministically, after state/cursor/window.
  for x in select value from jsonb_array_elements(p->'validators') order by value->>'valcons' loop
    select * into old_row from public.validators where valcons_address = x->>'valcons' for update;
    if found then
      perform indexer.require(old_row.chain_id = s.chain_id,'P1003');
      update public.validators set moniker = coalesce(nullif(x->>'moniker',''),moniker), account_address = coalesce(nullif(x->>'account',''),account_address),
        valoper_address = coalesce(nullif(x->>'valoper',''),valoper_address), consensus_pubkey = coalesce(nullif(x->>'consensusPubkey',''),consensus_pubkey) where id = old_row.id;
    else
      insert into public.validators(chain_id,valcons_address,moniker,account_address,valoper_address,consensus_pubkey)
      values(s.chain_id,x->>'valcons',coalesce(x->>'moniker',''),coalesce(x->>'account',''),coalesce(x->>'valoper',''),coalesce(x->>'consensusPubkey',''));
    end if;
  end loop;
  for x in select value from jsonb_array_elements(p->'headers') order by (value->>'height')::int loop
    select * into old_row from public.blocks where chain_id = s.chain_id and height = (x->>'height')::int for update;
    if found then
      perform indexer.require(old_row.time is null or old_row.time = (x->>'normalizedTime')::timestamptz,'P1003');
      if old_row.time is null then update public.blocks set time = (x->>'normalizedTime')::timestamptz where id = old_row.id; end if;
    else insert into public.blocks(chain_id,height,time) values(s.chain_id,(x->>'height')::int,(x->>'normalizedTime')::timestamptz); end if;
  end loop;
  for x in select value from jsonb_array_elements(p->'slashes') order by (value->>'height')::int,value->>'address' loop
    select * into old_row from public.slashing_events where chain_id = s.chain_id and block_height = (x->>'height')::int and address = x->>'address' for update;
    if found then perform indexer.require(old_row.power = (x->>'power')::int and old_row.reason = x->>'reason','P1003'); reused := reused+1;
    else insert into public.slashing_events(chain_id,block_height,address,power,reason) values(s.chain_id,(x->>'height')::int,x->>'address',(x->>'power')::int,x->>'reason'); inserted := inserted+1; end if;
  end loop;
  for x in select value from jsonb_array_elements(p->'evidence') order by value->>'key' loop
    select value into y from jsonb_array_elements(p->'headers') h where h->'height' = x->'height';
    select event || jsonb_build_object('header',header) into old_json from indexer.event_evidence where chain_id = s.chain_id and evidence_key = x->>'key';
    if found then perform indexer.require(old_json = x || jsonb_build_object('header',y),'P1003');
    else insert into indexer.event_evidence values(s.chain_id,x->>'key',(x->>'height')::int,y,x); end if;
    insert into indexer.window_evidence values(s.chain_id,w.id,x->>'key');
  end loop;
  for x in select value from jsonb_array_elements(p->'observations') order by value->>'key' loop
    select observation into old_json from indexer.consumer_downtime_observations where chain_id = s.chain_id and observation_key = x->>'key';
    if found then perform indexer.require(old_json = x,'P1003');
    else insert into indexer.consumer_downtime_observations values(s.chain_id,x->>'key',x->>'evidenceKey',x->>'validator','not_established',x); obs_inserted := obs_inserted+1; end if;
    insert into indexer.window_observations values(s.chain_id,w.id,x->>'key');
  end loop;
  for x in select value from jsonb_array_elements(p->'resolutions') order by value->'transition'->>'key' loop
    t := x->'transition';
    insert into indexer.window_resolutions values(w.id,s.chain_id,t->>'key',t->>'validator',(t->'before'->>'seconds')::bigint,(t->'before'->>'nanos')::int,
      (t->'after'->>'seconds')::bigint,(t->'after'->>'nanos')::int,(t->>'beforeQueryHeight')::int,(t->>'q')::int,x->>'kind',x);
  end loop;
  for x in select value from jsonb_array_elements(coalesce(p->'boundaryResolutionRefs','[]')) loop
    insert into indexer.window_boundary_resolutions values(s.chain_id,w.id,x->>'observationKey',(x->>'windowId')::uuid,x->>'transitionKey');
  end loop;
  result := jsonb_build_object('window',p->'window','ownerId',s.owner_id,'generation',s.generation::text,'resultDigest',dg,
    'baseCursor',w.base_height,'endCursor',w.end_height,'discoveredCount',jsonb_array_length(p->'transitions'),'resolvedCount',jsonb_array_length(p->'resolutions'),
    'supportedSlashCount',(select count(*) from jsonb_array_elements(p->'resolutions') r where r->>'kind' = 'supported_slash'),
    'consumerDowntimeCount',(select count(*) from jsonb_array_elements(p->'resolutions') r where r->>'kind' = 'consumer_downtime_observed'),
    'canonicalCount',inserted+reused,'canonicalInserted',inserted,'canonicalExisting',reused,'observationCount',jsonb_array_length(p->'observations'),'observationsInserted',obs_inserted,
    'boundaryResolutionRefs',coalesce(p->'boundaryResolutionRefs','[]'),
    'endpointSnapshots',p->'endpointSnapshots','checkedBlocks',p->'checkedBlocks','headers',p->'headers','metrics',p->'metrics','completedAt',indexer.timestamp_json(clock_timestamp()));
  insert into indexer.window_receipts values(w.id,s.chain_id,s.owner_id,s.generation,dg,result,clock_timestamp());
  perform indexer.check_fence(req,s);
  update indexer.work_windows set status = 'completed',completed_at = clock_timestamp(),completion_generation = s.generation where id = w.id;
  select id into next_id from indexer.work_windows where chain_id = s.chain_id and status = 'queued' order by base_height,end_height limit 1 for update;
  if next_id is not null then
    perform indexer.require((select base_height = w.end_height from indexer.work_windows where id = next_id),'P1002');
    update indexer.work_windows set status = 'pending' where id = next_id;
  end if;
  update public.sync_statuses set block_height = w.end_height where chain_id = s.chain_id;
  update indexer.chain_work_state set pending_window_id = next_id where chain_id = s.chain_id;
  perform indexer.check_fence(req,s);
  return result;
end $$;

create function indexer.mutate (req jsonb, kind text) returns jsonb language plpgsql
set
  search_path = pg_catalog as $$
declare s indexer.chain_work_state; w indexer.work_windows; op indexer.work_operations; receipt indexer.window_receipts;
  c int; cursor_height int; owner uuid; gen bigint; op_id uuid; win_id uuid; dg text; payload_dg text; p jsonb; result jsonb; transport_free jsonb;
  b int; e int; n int; h int; cap int; mid int; left_id uuid; right_id uuid; child_id uuid; child_mode text; x jsonb; old_t jsonb;
begin
  perform set_config('lock_timeout','5s',true);
  perform indexer.object_keys(req,array['chainId','ownerId','generation','operationId','expectedCursor','expectedPendingId','notAfter','budgetMs'] ||
    case kind when 'claim' then array['leaseMs'] when 'renew' then array['leaseMs'] when 'open' then array['window','windowHeights','head','targetHeight'] when 'subdivide' then array['leftId','rightId','reason','witnesses'] when 'commit' then array['payload'] else array[]::text[] end,
    array['chainId','ownerId','generation','operationId','expectedCursor','expectedPendingId','notAfter','budgetMs']);
  c := indexer.integer(req->'chainId'); owner := (req->>'ownerId')::uuid; op_id := (req->>'operationId')::uuid;
  perform indexer.require(owner is not null and op_id is not null and jsonb_typeof(req->'generation') = 'string' and req->>'generation' ~ '^(0|[1-9][0-9]{0,18})$'); gen := (req->>'generation')::bigint;
  perform indexer.integer(req->'expectedCursor');
  perform indexer.require(req->'expectedPendingId' = 'null' or jsonb_typeof(req->'expectedPendingId') = 'string');
  transport_free := req-'notAfter'-'budgetMs';
  if kind = 'subdivide' then transport_free := jsonb_set(transport_free,'{witnesses}',(select coalesce(jsonb_agg(value order by value::text),'[]') from jsonb_array_elements(req->'witnesses'))); end if;
  if kind = 'commit' then p := indexer.canonical_payload(req->'payload'); transport_free := jsonb_set(transport_free,'{payload}',p); payload_dg := indexer.digest(p); end if;
  dg := indexer.digest(transport_free);
  -- One lock order, and the receipt lookup is deliberately AFTER acquiring it.
  select * into s from indexer.chain_work_state where chain_id = c for update;
  perform indexer.require(found,'P1006');
  select * into op from indexer.work_operations where operation_id = op_id;
  if found then
    perform indexer.require(op.chain_id = c and op.kind = kind and op.request_digest = dg,'P1003');
    return indexer.envelope(c,op.result,true,owner,op.generation);
  end if;
  if kind = 'commit' then
    win_id := (p->'window'->>'id')::uuid;
    select * into receipt from indexer.window_receipts where window_id = win_id;
    if found then
      perform indexer.require(receipt.chain_id = c and receipt.result_digest = payload_dg,'P1003');
      return indexer.envelope(c,receipt.receipt,true,owner,gen);
    end if;
  end if;
  perform indexer.check_deadline(req);
  select block_height into cursor_height from public.sync_statuses where chain_id = c for update;
  perform indexer.require(found,'P1006');
  perform indexer.require(cursor_height = (req->>'expectedCursor')::int and s.pending_window_id is not distinct from (req->>'expectedPendingId')::uuid,'P1002');
  if kind = 'claim' then
    perform indexer.require(s.generation = gen,'P1002');
    perform indexer.require(s.owner_id is null or s.lease_until <= clock_timestamp(),'P1004');
    n := indexer.integer(req->'leaseMs',1,300000);
    update indexer.chain_work_state set owner_id = owner,generation = generation+1,lease_until = clock_timestamp()+n*interval '1 millisecond' where chain_id = c returning * into s;
    gen := s.generation;
    result := jsonb_build_object('kind',kind,'ownerId',owner,'generation',gen::text,'leaseUntil',indexer.timestamp_json(s.lease_until));
  else
    perform indexer.check_fence(req,s);
    if s.pending_window_id is not null then select * into w from indexer.work_windows where id = s.pending_window_id for update; end if;
    if kind = 'renew' then
      n := indexer.integer(req->'leaseMs',1,300000);
      update indexer.chain_work_state set lease_until = clock_timestamp()+n*interval '1 millisecond' where chain_id = c returning * into s;
      result := jsonb_build_object('kind',kind,'ownerId',owner,'generation',gen::text,'leaseUntil',indexer.timestamp_json(s.lease_until));
    elsif kind = 'release' then
      update indexer.chain_work_state set owner_id = null,lease_until = null where chain_id = c;
      result := jsonb_build_object('kind',kind,'ownerId',owner,'generation',gen::text);
    elsif kind = 'open' then
      perform indexer.require(s.pending_window_id is null and not exists(select 1 from indexer.work_windows where chain_id = c and status = 'queued'),'P1002');
      x := req->'window'; perform indexer.object_keys(x,array['id','networkId','baseHeight','endHeight','mode','methodVersion','coverageClass'],array['id','networkId','baseHeight','endHeight','mode','methodVersion','coverageClass']);
      win_id := (x->>'id')::uuid; b := indexer.integer(x->'baseHeight'); e := indexer.integer(x->'endHeight');
      n := indexer.integer(req->'windowHeights',2); h := indexer.integer(req->'head'->'height');
      perform indexer.object_keys(req->'head',array['height','networkId','hash','catchingUp'],array['height','networkId','hash','catchingUp']);
      perform indexer.require(req->'head'->>'networkId' = s.network_id and req->'head'->'catchingUp' = 'false' and (req->'head'->>'hash') ~ '^[A-Fa-f0-9]{64}$','P1007');
      cap := case when req ? 'targetHeight' then indexer.integer(req->'targetHeight') else h end;
      perform indexer.require(b = cursor_height and e::bigint = least(b::bigint+n-1,h,cap) and e > b,'P1002');
      perform indexer.require(x->>'networkId' = s.network_id and ((x->>'mode' = 'heuristic' and x->>'methodVersion' = 'cosmoshub-heuristic-v1' and x->>'coverageClass' = 'heuristic_non_exhaustive') or
        (x->>'mode' = 'sequential' and x->>'methodVersion' = 'cosmoshub-sequential-v1' and x->>'coverageClass' = 'bounded_event_scan' and n <= 100)),'P1007');
      insert into indexer.work_windows(id,chain_id,network_id,base_height,end_height,mode,method_version,coverage_class,status,root_window_id,head_provenance)
      values(win_id,c,s.network_id,b,e,x->>'mode',x->>'methodVersion',x->>'coverageClass','pending',win_id,req->'head');
      update indexer.chain_work_state set pending_window_id = win_id where chain_id = c;
      result := jsonb_build_object('kind',kind,'windowId',win_id);
    elsif kind = 'subdivide' then
      perform indexer.require(w.id is not null and w.status = 'pending' and w.base_height = cursor_height and w.end_height::bigint-w.base_height+1 > 100,'P1002');
      perform indexer.require(req->>'reason' in ('heuristic_density','unsupported_history','work_size','window_budget'));
      perform indexer.unique_array(req->'witnesses','key'); perform indexer.require(jsonb_array_length(req->'witnesses') <= 1000);
      if req->>'reason' = 'heuristic_density' then perform indexer.require(jsonb_array_length(req->'witnesses') > 8); end if;
      perform indexer.require(not exists(select 1 from indexer.window_transition_obligations o join indexer.transition_witnesses t using(chain_id,root_window_id,transition_key) where o.window_id = w.id and not (req->'witnesses' @> jsonb_build_array(t.transition))));
      mid := floor((w.base_height::bigint+w.end_height)/2.0); left_id := (req->>'leftId')::uuid; right_id := (req->>'rightId')::uuid;
      perform indexer.require(left_id is not null and right_id is not null and left_id <> right_id);
      update indexer.work_windows set status = 'superseded',subdivision_reason = req->>'reason' where id = w.id;
      foreach child_id in array array[left_id,right_id] loop
        b := case when child_id = left_id then w.base_height else mid end; e := case when child_id = left_id then mid else w.end_height end;
        child_mode := case when e-b+1 <= 100 then 'sequential' else 'heuristic' end;
        insert into indexer.work_windows(id,chain_id,network_id,base_height,end_height,mode,method_version,coverage_class,status,root_window_id,parent_window_id,head_provenance)
        values(child_id,c,s.network_id,b,e,child_mode,'cosmoshub-'||child_mode||'-v1',case when child_mode = 'sequential' then 'bounded_event_scan' else 'heuristic_non_exhaustive' end,
          case when child_id = left_id then 'pending' else 'queued' end,w.root_window_id,w.id,w.head_provenance);
      end loop;
      for x in select value from jsonb_array_elements(req->'witnesses') order by value->>'key' loop
        perform indexer.validate_transition(x,w.base_height,w.end_height);
        select transition into old_t from indexer.transition_witnesses where chain_id = c and root_window_id = w.root_window_id and transition_key = x->>'key';
        if found then perform indexer.require(old_t = x,'P1003');
        else insert into indexer.transition_witnesses values(c,w.root_window_id,x->>'key',w.id,owner,gen,x); end if;
        insert into indexer.window_transition_obligations values(c,case when (x->>'q')::int <= mid then left_id else right_id end,w.root_window_id,x->>'key');
      end loop;
      perform indexer.require((select count(*) <= 1000 from indexer.transition_witnesses where chain_id = c and root_window_id = w.root_window_id));
      update indexer.chain_work_state set pending_window_id = left_id where chain_id = c;
      result := jsonb_build_object('kind',kind,'parentId',w.id,'leftId',left_id,'rightId',right_id,'witnessCount',jsonb_array_length(req->'witnesses'));
      win_id := w.id;
    elsif kind = 'commit' then
      perform indexer.require(w.id = win_id and w.status = 'pending' and w.base_height = cursor_height,'P1002');
      result := indexer.commit_payload(req,s,w,p,payload_dg);
    else perform indexer.require(false); end if;
    if kind <> 'release' then perform indexer.check_fence(req,s); end if;
  end if;
  perform indexer.check_deadline(req);
  perform indexer.require(s.lease_until > clock_timestamp(),'P1001');
  insert into indexer.work_operations(operation_id,chain_id,kind,request_digest,owner_id,generation,window_id,result) values(op_id,c,kind,dg,owner,gen,win_id,result);
  perform indexer.check_deadline(req);
  perform indexer.require(s.lease_until > clock_timestamp(),'P1001');
  return indexer.envelope(c,result,false,owner,gen);
end $$;

-- Deliberately small public surface. No function is owned by an API role.
create function public.read_chain_work (p_chain_id int) returns jsonb language plpgsql volatile security definer
set
  search_path = pg_catalog as $$
begin
  perform indexer.require(indexer.state_json(p_chain_id) is not null,'P1006');
  return indexer.envelope(p_chain_id,null,false);
end $$;

create function public.claim_chain_work (p_request jsonb) returns jsonb language sql volatile security definer
set
  search_path = pg_catalog as $$ select indexer.mutate(p_request,'claim'); $$;

create function public.open_work_window (p_request jsonb) returns jsonb language sql volatile security definer
set
  search_path = pg_catalog as $$ select indexer.mutate(p_request,'open'); $$;

create function public.renew_chain_work (p_request jsonb) returns jsonb language sql volatile security definer
set
  search_path = pg_catalog as $$ select indexer.mutate(p_request,'renew'); $$;

create function public.subdivide_work_window (p_request jsonb) returns jsonb language sql volatile security definer
set
  search_path = pg_catalog as $$ select indexer.mutate(p_request,'subdivide'); $$;

create function public.commit_work_window (p_request jsonb) returns jsonb language sql volatile security definer
set
  search_path = pg_catalog as $$ select indexer.mutate(p_request,'commit'); $$;

create function public.release_chain_work (p_request jsonb) returns jsonb language sql volatile security definer
set
  search_path = pg_catalog as $$ select indexer.mutate(p_request,'release'); $$;

create function public.read_window_receipt (p_window_id uuid) returns jsonb language sql volatile security definer
set
  search_path = pg_catalog as $$
  select jsonb_build_object('version',1,'receipt',(select receipt from indexer.window_receipts where window_id = p_window_id),'serverNow',indexer.timestamp_json(clock_timestamp()));
$$;

create function public.read_window_evidence (
  p_window_id uuid,
  p_after_key text default '',
  p_limit int default 100
) returns jsonb language plpgsql volatile security definer
set
  search_path = pg_catalog as $$
declare items jsonb; last_key text; has_more boolean;
begin
  perform indexer.require(p_limit between 1 and 100 and p_after_key is not null and length(p_after_key) <= 512);
  with all_items as (
    select 'event:'||e.evidence_key as key, jsonb_build_object('kind','event','event',e.event,'header',e.header) as value from indexer.window_evidence we join indexer.event_evidence e using(chain_id,evidence_key) where we.window_id = p_window_id
    union all select 'observation:'||o.observation_key,jsonb_build_object('kind','observation','observation',o.observation) from indexer.window_observations wo join indexer.consumer_downtime_observations o using(chain_id,observation_key) where wo.window_id = p_window_id
    union all select 'resolution:'||r.transition_key,jsonb_build_object('kind','resolution','resolution',r.resolution) from indexer.window_resolutions r where r.window_id = p_window_id
    union all select 'boundary:'||b.observation_key,jsonb_build_object('kind','boundary_resolution','observationKey',b.observation_key,'windowId',b.prior_window_id,'transitionKey',b.transition_key) from indexer.window_boundary_resolutions b where b.window_id = p_window_id
  ), page as (select * from all_items where key > p_after_key order by key limit p_limit)
  select coalesce(jsonb_agg(jsonb_build_object('key',key,'value',value) order by key),'[]'),max(key),exists(select 1 from all_items where key > (select max(key) from page)) into items,last_key,has_more from page;
  return jsonb_build_object('version',1,'items',items,'nextKey',case when has_more then last_key else null end,'end',not has_more,'serverNow',indexer.timestamp_json(clock_timestamp()));
end $$;

-- Compose the existing hook, retaining invoker semantics on legacy routes.
do $$ declare hooks text; entry text; begin
  select substring(setting from length('pgrst.db_pre_request=')+1) into hooks from pg_db_role_setting s,unnest(s.setconfig) setting
    where s.setrole in (0,'authenticator'::regrole) and s.setdatabase in (0,(select oid from pg_database where datname = current_database())) and setting like 'pgrst.db_pre_request=%' order by (s.setrole <> 0) desc,s.setdatabase desc limit 1;
  foreach entry in array string_to_array(coalesce(nullif(hooks,''),''),',') loop
    perform indexer.require(to_regprocedure(trim(entry)||'()') is not null);
  end loop;
  insert into indexer.api_configuration values(true,string_to_array(coalesce(nullif(hooks,''),''),','));
end $$;

create function indexer.previous_hooks () returns text[] language sql stable security definer
set
  search_path = pg_catalog as $$ select previous_hooks from indexer.api_configuration; $$;

create function indexer.catchup_pre_request () returns void language plpgsql security invoker
set
  search_path = pg_catalog as $$
declare hook text; route text; raw text; ms int;
begin
  foreach hook in array indexer.previous_hooks() loop execute format('select %s()',to_regproc(trim(hook))); end loop;
  route := current_setting('request.path',true);
  if route = any(array['/rpc/read_chain_work','/rpc/claim_chain_work','/rpc/open_work_window','/rpc/renew_chain_work','/rpc/subdivide_work_window','/rpc/commit_work_window','/rpc/release_chain_work','/rpc/read_window_receipt','/rpc/read_window_evidence']) then
    raw := current_setting('request.headers',true)::jsonb->>'x-catchup-budget-ms';
    if raw is null then ms := 30000;
    elsif raw ~ '^[0-9]{1,9}$' and raw::int > 0 then ms := least(raw::int,30000);
    else raise exception using errcode = 'P1000', message = 'Invalid catch-up database budget'; end if;
    perform set_config('statement_timeout',ms::text,true);
    perform set_config('lock_timeout',least(ms,5000)::text,true);
  end if;
end $$;

alter role authenticator
set
  pgrst.db_pre_request = 'indexer.catchup_pre_request';

-- Explicit ACLs override Supabase's permissive function default grants.
grant create on schema public to indexer_window_writer;

-- Non-superuser migration administrators need membership to transfer ownership.
-- Keep it local to this transaction's ownership/ACL work, not an API role grant.
do $$ declare f record; begin
  execute format('grant indexer_window_writer to %I',current_user);
  for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = any(array['read_chain_work','claim_chain_work','open_work_window','renew_chain_work','subdivide_work_window','commit_work_window','release_chain_work','read_window_receipt','read_window_evidence']) loop
    execute format('alter function %s owner to indexer_window_writer',f.signature);
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f.signature);
    execute format('grant execute on function %s to service_role',f.signature);
  end loop;
  execute format('revoke indexer_window_writer from %I',current_user);
end $$;

revoke create on schema public
from
  indexer_window_writer;

revoke all on all functions in schema indexer
from
  public,
  anon,
  authenticated,
  service_role;

grant
execute on all functions in schema indexer to indexer_window_writer;

-- Triggers and hook lookups expose no state-changing helper.
grant usage on schema indexer to anon,
authenticated,
service_role;

grant
execute on function indexer.protected_chain (int),
indexer.previous_hooks () to anon,
authenticated,
service_role;

revoke all on function indexer.catchup_pre_request ()
from
  public,
  anon,
  authenticated,
  service_role;

grant
execute on function indexer.catchup_pre_request () to anon,
authenticated,
service_role;

revoke all on all tables in schema indexer
from
  public,
  anon,
  authenticated,
  service_role;

notify pgrst,
'reload config';

notify pgrst,
'reload schema';

commit;
