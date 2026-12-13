# Disposable catch-up database tests

Run from this checkout with Node 22, installed npm dependencies and Docker Compose:

```sh
npm run test:integration
npm run test:integration -- --write-types # regenerate public database types locally
npm run test:integration -- --review     # keep the passed stack for inspection
```

The runner uses a unique `slashed-catchup-*` Compose project, tmpfs Postgres
**15.10**, PostgREST **12.2.3**, and loopback ports **55421/55422**. Supabase's
anon/authenticated/service-role and authenticator grants are installed by the
test-only `bootstrap.sql`; requests use actual signed service-role JWTs and
PostgREST role switching. Auth, storage and other unrelated Supabase services are
unnecessary for this gate. Port collisions fail startup. Cleanup removes only
this invocation's project. The ordinary `src` Supabase project is untouched.

Migrations and ts-node tests run directly from the same host checkout, including
uncommitted/untracked files. There is no image build, checkout copy, dotenv load,
hosted API or chain RPC. API/DB addresses, database name, PostgreSQL version and a
server-side disposable marker are checked before administration. Local JWTs are
generated in memory. All test DDL/fault triggers live outside production migrations.
The existing RLS migration is applied unchanged.

## Whole-runner and restart tests

`catchup-resume.test.ts` uses the real database RPC client and strict Cosmos
collectors against `fake-cosmos.ts`, a synthetic loopback HTTP endpoint. It checks
contiguous receipts, separately audited consumer observations, lost mutation ACKs,
renewal during stalled RPC, fence loss, window/invocation stops, preserved subdivision
witnesses and queued suffixes, and rollback after HTTP disconnect.

`runner-child.ts` runs in a separate Node process with the same allowlisted local
credentials. Tests send actual SIGTERM/SIGKILL during discovery/header preparation
and between split leaves, expire only the disposable grant through the checked
admin connection, then verify a fresh owner's increased generation and unchanged
window UUID/bounds using independent SQL reads. The test-only receipt pause exists
solely in this child fixture. No fault/pause switch is added to the application.

The separate 15-minute integration CI job runs this command on Node 22 with Docker.
It supplies a job-unique `TEST_COMPOSE_PROJECT` and repeats scoped Compose cleanup
in an `always()` step, including after cancellation. Ordinary local runs choose a
fresh random project name.

Type generation uses the installed Supabase CLI against this allowlisted local
database (`--db-url`, `--schema public`). The normal suite compares its formatted
output with `src/supabase/database.types.ts`; `--write-types` updates that generated
file. Docker may download the CLI's PostgreSQL metadata image on first use.

## Phase 2 manual review

`--review` prints the disposable project name, SQL command, API URL and **local
test** service JWT after checks pass. Inspect the migration and RPC implementation
alongside these queries in that stack; Ctrl-C cleans it up:

```sql
select rolname, rolcanlogin, rolsuper, rolbypassrls
from pg_roles where rolname = 'indexer_window_writer';
select pg_has_role('service_role', 'indexer_window_writer', 'MEMBER');
select p.oid::regprocedure, pg_get_userbyid(p.proowner), p.prosecdef, p.proacl
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname in ('public', 'indexer') order by 1;
select schemaname, tablename, policyname, roles from pg_policies;
select tgrelid::regclass, tgname, pg_get_triggerdef(oid)
from pg_trigger where not tgisinternal;
select * from indexer.chain_work_state;
select id, base_height, end_height, status from indexer.work_windows;
select receipt from indexer.window_receipts;
```

Use the printed API URL/JWT for a POST to `rpc/read_chain_work` with
`{"p_chain_id":1}`. A direct PATCH to `sync_statuses?chain_id=eq.1` with
`{"block_height":1}` must return SQLSTATE `42501`, including after release/expiry.
The automated suite exercises each protected table's insert/upsert/update/delete,
both chain-reassignment directions, unchanged other-chain writes, and forbidden
role/DDL/helper access. It observes overlapping requests waiting inside real SQL
transactions and checks state independently after retries/rollback.

## RPC contract notes

- `catchup-database.ts` takes an injected typed Supabase client and monotonic
  budget. `prepareWorkRequest` freezes semantic inputs, including the operation
  UUID. Retries reuse it; only `notAfter` and the bounded timeout header vary.
- Mutations lock chain state, recheck operation/window receipts, then validate
  exact cursor/pending/fence. Receipt replay returns immutable results separately
  from fresh `serverNow`, current state and `actionable`. It never renews a grant.
- `P1000`: invalid payload; `P1001`: lost/expired fence; `P1002`: CAS mismatch;
  `P1003`: immutable identity/data conflict; `P1004`: live owner busy; `P1005`:
  deadline; `P1006`: missing enrollment/cursor; `P1007`: unsupported identity.
  SQLSTATE/PostgREST code and HTTP status survive sanitized client errors.
  Transport loss on a mutation is an unknown outcome, reconciled by the same
  operation or a window receipt. Only classified transient failures retry.
- SQL caps statements at 30 seconds in the **pre-request** hook, clips the
  caller's remaining-budget header and limits locks to five seconds. The hook
  composes existing DB/role-configured pre-request hooks and retains legacy
  route settings. Effective API configuration is also a rollout preflight.
- Completion JSON is at most 2 MiB with at most 1,000 retained canonical and
  observation items; lineage witnesses are bounded at 1,000. Exceeding any bound
  rejects the transaction. Snapshot limits are 1,900 entries/20 pages including
  termination. Sequential manifests enumerate all heights, at most 100.
- Canonical keys are `cosmoshub-4:height:address`; evidence/observation keys are
  `cosmoshub-4:height:section[:transactionIndex]:originalEventIndex`. Raw ordered
  attributes and exact seconds/nanos remain in private evidence. Public block
  times use **floor-to-millisecond UTC**; existing different non-null times fail.
- Shared-boundary consumer appearances can reference an identical bracket from
  the preceding completed window via `boundaryResolutionRefs`. This adds an
  audited appearance, never another canonical slash or newly discovered
  transition. A bracketless consumer appearance fails completion.

Enrollment is permanent and preserves legacy progress as coverage unknown.
The activation migration is separately serialized under table locks and does
not create legacy completion receipts. Both migrations here are local test
applications; deployment and production acceptance belong to the later plan gate.
