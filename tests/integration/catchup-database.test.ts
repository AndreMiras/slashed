import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { Client } from "pg";

import {
  CatchupDatabaseError,
  ChainWorkState,
  createCatchupDatabase,
  MutationRequests,
  OperationBase,
  prepareWorkRequest,
} from "../../src/catchup-database";
import { CompletionPayload, WindowIdentity } from "../../src/catchup-types";
import { createWorkBudget, WorkBudget } from "../../src/work-budget";
import {
  consumerRegression,
  emptyPayload,
  makeTransition,
  makeWindow,
  resolvedPayload,
  validator,
} from "./fixtures";
import {
  activationMigration,
  connectAdmin,
  installLegacySchema,
  localEnvironment,
  migrationSql,
  protocolMigration,
  rawRpc,
  serviceClient,
  waitForApi,
} from "./helpers";

describe("disposable Postgres 15 / service-role PostgREST catch-up protocol", () => {
  let admin: Client;
  let chainId: number;
  before(async () => {
    admin = await connectAdmin();
    // Supabase's migration administrator can create roles, but is not a
    // superuser. Own the legacy schema through that role too, so installation
    // cannot accidentally depend on the disposable postgres superuser.
    await admin.query(`create role test_migration_admin nologin inherit createrole nosuperuser nobypassrls;
      grant create on database slashed_catchup_test to test_migration_admin;
      alter schema public owner to test_migration_admin;
      alter schema extensions owner to test_migration_admin;
      grant usage on schema test_support to test_migration_admin;
      grant set on parameter "pgrst.db_pre_request" to test_migration_admin;
      alter default privileges for role test_migration_admin in schema public grant all on tables to anon,authenticated,service_role;
      alter default privileges for role test_migration_admin in schema public grant all on sequences to anon,authenticated,service_role;
      alter default privileges for role test_migration_admin in schema public grant all on functions to anon,authenticated,service_role;
      set role test_migration_admin`);
    try {
      await installLegacySchema(admin);
      await admin.query(migrationSql(protocolMigration));
    } finally {
      await admin.query("rollback; reset role");
    }
    await admin.query(
      "insert into public.chains(name) values('cosmoshub'),('kujira')",
    );
    chainId = (
      await admin.query("select id from public.chains where name = 'cosmoshub'")
    ).rows[0].id;
    await admin.query(
      "insert into public.sync_statuses(chain_id,block_height) values($1,29810420)",
      [chainId],
    );
  });
  after(async () => {
    await admin?.end();
  });

  it("installs with a non-superuser administrator and revokes temporary writer membership", async () => {
    const installer = (
      await admin.query(
        "select rolsuper,rolcreaterole from pg_roles where rolname='test_migration_admin'",
      )
    ).rows[0];
    assert.deepEqual(installer, { rolsuper: false, rolcreaterole: true });
    assert.equal(
      (
        await admin.query(
          "select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname='indexer'",
        )
      ).rows[0].owner,
      "test_migration_admin",
    );
    assert.deepEqual(
      (
        await admin.query(
          "select pg_get_userbyid(proowner) as owner,prosecdef from pg_proc where oid='public.claim_chain_work(jsonb)'::regprocedure",
        )
      ).rows[0],
      { owner: "indexer_window_writer", prosecdef: true },
    );
    assert.equal(
      (
        await admin.query(
          "select count(*)::int as n from pg_auth_members where roleid='indexer_window_writer'::regrole",
        )
      ).rows[0].n,
      0,
    );
  });

  it("rolls failed activation back atomically, then preserves the non-default cursor and legacy coverage", async () => {
    await admin.query(`create function test_support.fail_enrollment() returns trigger language plpgsql as $$ begin raise exception 'test enrollment failure'; end $$;
      create trigger test_fail before insert on indexer.chain_work_state for each row execute function test_support.fail_enrollment()`);
    await assert.rejects(
      admin.query(migrationSql(activationMigration)),
      /test enrollment failure/,
    );
    await admin.query("rollback");
    assert.equal(
      (
        await admin.query(
          "select count(*)::int as n from indexer.chain_work_state",
        )
      ).rows[0].n,
      0,
    );
    await admin.query("drop trigger test_fail on indexer.chain_work_state");
    await admin.query(migrationSql(activationMigration));
    await waitForApi();
    const response = await rawRpc("read_chain_work", { p_chain_id: chainId });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.state.cursor, 29810420);
    assert.equal(response.body.state.pending, null);
    assert.equal(
      (
        await admin.query(
          "select legacy_cursor,legacy_coverage from indexer.chain_work_state",
        )
      ).rows[0].legacy_coverage,
      "legacy_coverage_unknown",
    );
    assert.equal(
      (
        await admin.query(
          "select count(*)::int as n from indexer.window_receipts",
        )
      ).rows[0].n,
      0,
    );
    const { error } = await serviceClient(process.env.TEST_ANON_KEY)
      .from("chains")
      .select("*");
    assert.equal(error, null);
  });

  describe("fences, transactions and API authorization", () => {
    let budget: WorkBudget;
    let db: ReturnType<typeof createCatchupDatabase>;
    let state: ChainWorkState;
    let ownerId: string;
    const request = (): OperationBase => ({
      chainId,
      ownerId,
      generation: state.generation,
      operationId: randomUUID(),
      expectedCursor: state.cursor,
      expectedPendingId: state.pending?.id ?? null,
    });
    const claim = async () => {
      state = (await db.readChainWork(chainId)).state;
      const input = { ...request(), leaseMs: 300000 };
      const response = await db.mutate("claim", input);
      state = response.state;
      return { input, response };
    };
    const open = async (window = makeWindow(state.cursor)) => {
      const input: MutationRequests["open"] = {
        ...request(),
        window,
        windowHeights: window.endHeight - window.baseHeight + 1,
        head: {
          height: window.endHeight,
          networkId: "cosmoshub-4",
          catchingUp: false,
          hash: "b".repeat(64),
        },
      };
      const response = await db.mutate("open", input);
      state = response.state;
      return window;
    };
    const rawMutation = async (
      kind: string,
      input: unknown,
      budgetMs = 30000,
    ) => {
      const ms = Date.now() + 20000;
      return rawRpc(
        `${
          kind === "open" || kind === "commit" || kind === "subdivide"
            ? kind + "_work_window"
            : kind + "_chain_work"
        }`,
        {
          p_request: {
            ...(input as object),
            notAfter: {
              seconds: Math.floor(ms / 1000).toString(),
              nanos: (ms % 1000) * 1000000,
            },
            budgetMs: Math.min(budgetMs, 30000),
          },
        },
        undefined,
        budgetMs,
      );
    };
    const rejectsCode = (code: string) => (error: unknown) =>
      error instanceof CatchupDatabaseError && error.code === code;
    const expire = () =>
      admin.query(
        "update indexer.chain_work_state set lease_until = clock_timestamp()-interval '1 second' where chain_id = $1",
        [chainId],
      );
    const counts = async () =>
      (
        await admin.query(
          `select
      (select count(*)::int from public.validators) as validators,
      (select count(*)::int from public.blocks) as blocks,
      (select count(*)::int from public.slashing_events) as slashes,
      (select count(*)::int from indexer.event_evidence) as evidence,
      (select count(*)::int from indexer.consumer_downtime_observations) as observations,
      (select count(*)::int from indexer.window_resolutions) as resolutions,
      (select count(*)::int from indexer.window_receipts) as receipts,
      (select block_height from public.sync_statuses where chain_id = $1) as cursor`,
          [chainId],
        )
      ).rows[0];

    beforeEach(async () => {
      // This connection has already checked the disposable database marker.
      await admin.query("truncate public.chains restart identity cascade");
      await admin.query(
        "insert into public.chains(name) values('cosmoshub'),('kujira')",
      );
      chainId = (
        await admin.query(
          "select id from public.chains where name = 'cosmoshub'",
        )
      ).rows[0].id;
      await admin.query(
        "insert into public.sync_statuses(chain_id,block_height) values($1,29810420)",
        [chainId],
      );
      await admin.query(
        "insert into indexer.chain_work_state(chain_id,network_id,protocol_version,legacy_cursor) values($1,'cosmoshub-4',1,29810420)",
        [chainId],
      );
      budget = createWorkBudget({ durationMs: 60000 });
      db = createCatchupDatabase({ client: serviceClient(), budget });
      ownerId = randomUUID();
      state = (await db.readChainWork(chainId)).state;
    });
    afterEach(() => budget.dispose());

    it("bootstraps a missing cursor to 1 without certifying legacy history", async () => {
      await admin.query("truncate public.chains restart identity cascade");
      await admin.query(migrationSql(activationMigration));
      const result = await db.readChainWork(1);
      assert.equal(result.state.cursor, 1);
      assert.equal(result.state.latestReceipt, null);
    });

    it("serializes concurrent service claimants and reconciles a lost claim ACK without extending the grant", async () => {
      const input = { ...request(), leaseMs: 300000 };
      const contender = {
        ...input,
        ownerId: randomUUID(),
        operationId: randomUUID(),
      };
      const results = await Promise.allSettled([
        db.mutate("claim", input),
        db.mutate("claim", contender),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      const winner = results[0].status === "fulfilled" ? input : contender;
      const first = results.find((r) => r.status === "fulfilled")!;
      assert.equal(first.status, "fulfilled");
      const replay = await db.mutate("claim", winner);
      assert.equal(replay.replayed, true);
      assert.equal(replay.actionable, true);
      assert.deepEqual(replay.result, first.value.result);
      assert.equal(replay.state.generation, "1");
      assert.equal(replay.state.pending, null);
      await expire();
      const expired = await db.mutate("claim", winner);
      assert.equal(expired.actionable, false);
      ownerId = randomUUID();
      await claim();
      const afterTakeover = await db.mutate("claim", winner);
      assert.equal(afterTakeover.actionable, false);
      assert.equal(afterTakeover.state.generation, "2");
      assert.equal(afterTakeover.state.ownerId, ownerId);
    });

    it("the injected client retries lost claim/open/split/commit responses with the same semantic identities", async () => {
      const dropped = new Set<string>();
      const operationIds = new Map<string, string[]>();
      const unreliable = serviceClient(
        undefined,
        async (response, url, init) => {
          if (
            [
              "/rpc/claim_chain_work",
              "/rpc/open_work_window",
              "/rpc/subdivide_work_window",
              "/rpc/commit_work_window",
            ].includes(url.pathname)
          ) {
            const id = JSON.parse(String(init?.body)).p_request.operationId;
            operationIds.set(url.pathname, [
              ...(operationIds.get(url.pathname) ?? []),
              id,
            ]);
            if (!dropped.has(url.pathname) && response.ok) {
              dropped.add(url.pathname);
              await response.text();
              throw new TypeError(
                "simulated lost response with endpoint secret",
              );
            }
          }
          return response;
        },
      );
      db = createCatchupDatabase({ client: unreliable, budget });
      const claimed = await claim();
      assert.equal(claimed.response.replayed, true);
      await open();
      const split = await db.mutate("subdivide", {
        ...request(),
        leftId: randomUUID(),
        rightId: randomUUID(),
        reason: "window_budget",
        witnesses: [],
      });
      assert.equal(split.replayed, true);
      state = split.state;
      const pending = state.pending!;
      const window = {
        ...makeWindow(pending.baseHeight, pending.endHeight),
        id: pending.id,
      };
      const completed = await db.mutate("commit", {
        ...request(),
        payload: emptyPayload(window),
      });
      assert.equal(completed.replayed, true);
      assert.equal(completed.state.generation, "1");
      for (const ids of Array.from(operationIds.values()))
        assert.equal(new Set(ids).size, 1);
      assert.equal(
        (
          await admin.query(
            "select count(*)::int as n from indexer.work_operations",
          )
        ).rows[0].n,
        4,
      );
      assert.equal((await counts()).receipts, 1);
    });

    it("rechecks operation and completion receipts when identical calls overlap before commit", async () => {
      // The first request blocks at operation insertion; the second waits on the
      // chain lock. Observe both waits before releasing the first transaction.
      const blocker = await connectAdmin();
      await blocker.query("select pg_advisory_lock(726102)");
      await admin.query(`create function test_support.hold_operation() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(726102); return new; end $$;
        create trigger test_hold before insert on indexer.work_operations for each row execute function test_support.hold_operation()`);
      const overlap = async <T>(run: () => Promise<T>) => {
        const first = run();
        await sleep(50);
        const second = run();
        try {
          let waiting = 0;
          for (let i = 0; i < 60; i++) {
            waiting = (
              await admin.query(
                "select count(*)::int as n from pg_stat_activity where usename='authenticator' and wait_event_type='Lock'",
              )
            ).rows[0].n;
            if (waiting >= 2) break;
            await sleep(20);
          }
          assert.ok(
            waiting >= 2,
            "both requests entered before the first transaction committed",
          );
        } finally {
          await blocker.query("select pg_advisory_unlock(726102)");
        }
        const responses = await Promise.all([first, second]);
        await blocker.query("select pg_advisory_lock(726102)");
        return responses;
      };
      try {
        const input = { ...request(), leaseMs: 300000 };
        const [a, b] = await overlap(() => db.mutate("claim", input));
        assert.deepEqual(a.result, b.result);
        assert.equal(b.replayed, true);
        state = b.state;
        // Opening also uses the exact same durable operation identity.
        await blocker.query("select pg_advisory_unlock(726102)");
        const window = await open();
        await blocker.query("select pg_advisory_lock(726102)");
        const commit = { ...request(), payload: emptyPayload(window) };
        const [c, d] = await overlap(() => db.mutate("commit", commit));
        assert.deepEqual(c.result, d.result);
        assert.equal(d.replayed, true);
        assert.equal((await counts()).receipts, 1);
      } finally {
        await blocker.query("select pg_advisory_unlock_all()");
        await blocker.end();
        await admin.query(
          "drop trigger test_hold on indexer.work_operations; drop function test_support.hold_operation()",
        );
      }
    });

    it("rejects expired renewal and stale commit/release/split, wrong CAS and incompatible windows", async () => {
      await claim();
      const window = await open();
      const stale = request();
      await assert.rejects(
        db.mutate("renew", {
          ...request(),
          expectedCursor: state.cursor + 1,
          leaseMs: 300000,
        }),
        rejectsCode("P1002"),
      );
      await assert.rejects(
        db.mutate("release", { ...request(), expectedPendingId: randomUUID() }),
        rejectsCode("P1002"),
      );
      await expire();
      await assert.rejects(
        db.mutate("renew", { ...request(), leaseMs: 300000 }),
        rejectsCode("P1001"),
      );
      ownerId = randomUUID();
      await claim();
      await assert.rejects(
        db.mutate("commit", {
          ...stale,
          operationId: randomUUID(),
          payload: emptyPayload(window),
        }),
        rejectsCode("P1001"),
      );
      await assert.rejects(
        db.mutate("release", { ...stale, operationId: randomUUID() }),
        rejectsCode("P1001"),
      );
      await assert.rejects(
        db.mutate("subdivide", {
          ...stale,
          operationId: randomUUID(),
          leftId: randomUUID(),
          rightId: randomUUID(),
          reason: "window_budget",
          witnesses: [],
        }),
        rejectsCode("P1001"),
      );
      const bad = await rawMutation("commit", {
        ...request(),
        payload: {
          ...emptyPayload(window),
          window: { ...window, networkId: "wrong-1" },
        },
      });
      assert.equal(bad.body.code, "P1007");
      const crossChain = await rawMutation("commit", {
        ...request(),
        payload: { ...emptyPayload(window), chainId: 2 },
      });
      assert.equal(crossChain.body.code, "P1000");
      const wrongMethod = await rawMutation("commit", {
        ...request(),
        payload: {
          ...emptyPayload(window),
          window: { ...window, methodVersion: "unknown" },
        },
      });
      assert.equal(wrongMethod.body.code, "P1007");
      assert.equal((await counts()).cursor, window.baseHeight);
    });

    it("uses database time after lock waits and never resurrects an expired renewal", async () => {
      await claim();
      await admin.query(
        "update indexer.chain_work_state set lease_until=clock_timestamp()+interval '100 milliseconds' where chain_id=$1",
        [chainId],
      );
      const blocker = await connectAdmin();
      await blocker.query(
        "begin; select * from indexer.chain_work_state for update",
      );
      const pending = rawMutation("renew", { ...request(), leaseMs: 300000 });
      try {
        await sleep(180);
      } finally {
        await blocker.query("rollback");
        await blocker.end();
      }
      assert.equal((await pending).body.code, "P1001");
      assert.equal(
        (
          await admin.query(
            "select lease_until < clock_timestamp() as expired from indexer.chain_work_state",
          )
        ).rows[0].expired,
        true,
      );
    });

    it("replays a completion after takeover and later progress without touching successor work; conflicts on changed semantics", async () => {
      await claim();
      const window = await open();
      const input = prepareWorkRequest("commit", {
        ...request(),
        payload: emptyPayload(window),
      });
      const first = await db.mutate("commit", input);
      state = first.state;
      await expire();
      ownerId = randomUUID();
      await claim();
      const second = await open();
      state = (
        await db.mutate("commit", {
          ...request(),
          payload: emptyPayload(second),
        })
      ).state;
      const third = await open();
      const replay = await db.mutate("commit", {
        ...input,
        operationId: randomUUID(),
      });
      assert.deepEqual(replay.result, first.result);
      assert.equal(replay.replayed, true);
      assert.equal(replay.actionable, false);
      assert.equal(replay.state.cursor, second.endHeight);
      assert.equal(replay.state.pending?.id, third.id);
      await assert.rejects(
        db.mutate("commit", {
          ...input,
          payload: {
            ...input.payload,
            metrics: { elapsedMs: 101, queryCount: 6 },
          },
        }),
        rejectsCode("P1003"),
      );
      await assert.rejects(
        db.mutate("release", { ...request(), operationId: input.operationId }),
        rejectsCode("P1003"),
      );
      const reversed = {
        ...input,
        payload: {
          ...input.payload,
          headers: [...input.payload.headers].reverse(),
          checkedBlocks: [...input.payload.checkedBlocks].reverse(),
        },
      };
      assert.deepEqual(
        (await db.mutate("commit", reversed)).result,
        first.result,
      );
    });

    it("persists the reconstructed consumer regression separately and reads explicit keyset evidence pages", async () => {
      await claim();
      const window = await open();
      const payload = consumerRegression(window);
      const committed = await db.mutate("commit", { ...request(), payload });
      state = committed.state;
      assert.equal(committed.result.consumerDowntimeCount, 1);
      assert.equal(committed.result.canonicalCount, 0);
      assert.deepEqual(await counts(), {
        validators: 1,
        blocks: 7,
        slashes: 0,
        evidence: 1,
        observations: 1,
        resolutions: 1,
        receipts: 1,
        cursor: 29820419,
      });
      const observation = (
        await admin.query(
          "select * from indexer.consumer_downtime_observations",
        )
      ).rows[0];
      assert.equal(observation.monetary_effect, "not_established");
      assert.equal(observation.observation.validator, validator);
      assert.equal(
        (await db.readWindowReceipt(window.id)).receipt?.resultDigest,
        committed.result.resultDigest,
      );
      let nextKey = "";
      const keys: string[] = [];
      while (true) {
        const page = await db.readWindowEvidence(window.id, nextKey, 1);
        keys.push(...page.items.map((x) => x.key));
        if (page.end) break;
        assert.ok(page.nextKey);
        nextKey = page.nextKey;
      }
      assert.equal(keys.length, 3);
      assert.equal(new Set(keys).size, 3);
      assert.equal(
        (
          await rawRpc("read_window_evidence", {
            p_window_id: window.id,
            p_limit: 101,
          })
        ).body.code,
        "P1000",
      );
      assert.equal((await db.readWindowReceipt(randomUUID())).receipt, null);
    });

    it("deduplicates boundary canonical events, preserves metadata and refuses conflicting canonical data", async () => {
      await claim();
      const window = await open();
      const t = makeTransition(window.endHeight);
      const firstPayload = resolvedPayload(window, [t]);
      const completed = await db.mutate("commit", {
        ...request(),
        payload: firstPayload,
      });
      state = completed.state;
      assert.equal(completed.result.canonicalInserted, 1);
      const second = await open();
      const base = emptyPayload(second);
      const payload: CompletionPayload = {
        ...base,
        validators: [{ valcons: validator }],
        evidence: firstPayload.evidence,
        slashes: firstPayload.slashes,
      };
      const before = await counts();
      const conflict = {
        ...payload,
        slashes: payload.slashes.map((s) => ({ ...s, power: 1416 })),
        evidence: payload.evidence.map((e) => ({
          ...e,
          attributes: e.attributes.map((a) =>
            a.key === "power" ? { ...a, value: "1416" } : a,
          ),
        })),
      };
      await assert.rejects(
        db.mutate("commit", { ...request(), payload: conflict }),
        rejectsCode("P1003"),
      );
      const conflictingReason = {
        ...payload,
        slashes: payload.slashes.map((s) => ({ ...s, reason: "double_sign" })),
        evidence: payload.evidence.map((e) => ({
          ...e,
          attributes: e.attributes.map((a) =>
            a.key === "reason" ? { ...a, value: "double_sign" } : a,
          ),
        })),
      };
      await assert.rejects(
        db.mutate("commit", { ...request(), payload: conflictingReason }),
        rejectsCode("P1003"),
      );
      assert.deepEqual(await counts(), before);
      const accepted = await db.mutate("commit", { ...request(), payload });
      assert.equal(accepted.result.canonicalInserted, 0);
      assert.equal(accepted.result.canonicalExisting, 1);
      assert.equal(
        (await admin.query("select moniker from public.validators")).rows[0]
          .moniker,
        "Synthetic validator",
      );
    });

    it("deduplicates a consumer boundary appearance only with its preceding durable bracket", async () => {
      await claim();
      const window = await open();
      const t = makeTransition(window.endHeight);
      const firstPayload = resolvedPayload(window, [t], true);
      state = (
        await db.mutate("commit", { ...request(), payload: firstPayload })
      ).state;
      const second = await open();
      const payload: CompletionPayload = {
        ...emptyPayload(second),
        validators: firstPayload.validators,
        evidence: firstPayload.evidence,
        observations: firstPayload.observations,
      };
      await assert.rejects(
        db.mutate("commit", { ...request(), payload }),
        rejectsCode("P1000"),
      );
      const refs = [
        {
          observationKey: firstPayload.observations[0].key,
          windowId: window.id,
          transitionKey: t.key,
        },
      ];
      const response = await db.mutate("commit", {
        ...request(),
        payload: { ...payload, boundaryResolutionRefs: refs },
      });
      assert.equal(response.result.observationCount, 1);
      assert.equal(response.result.observationsInserted, 0);
      assert.deepEqual(response.result.boundaryResolutionRefs, refs);
      assert.equal((await counts()).observations, 1);
      assert.equal(
        (await db.readWindowEvidence(second.id)).items[0].value.kind,
        "boundary_resolution",
      );
    });

    it("rejects duplicate keys, cross-chain validator ownership and conflicting existing header time transactionally", async () => {
      await claim();
      const window = await open();
      const payload = resolvedPayload(window, [
        makeTransition(window.baseHeight + 10),
      ]);
      const before = await counts();
      const duplicate = await rawMutation("commit", {
        ...request(),
        payload: {
          ...payload,
          evidence: [...payload.evidence, ...payload.evidence],
        },
      });
      assert.equal(duplicate.body.code, "P1000");
      assert.deepEqual(await counts(), before);
      await admin.query(
        "insert into public.validators(chain_id,valcons_address) values(2,$1)",
        [validator],
      );
      await assert.rejects(
        db.mutate("commit", { ...request(), payload }),
        rejectsCode("P1003"),
      );
      await admin.query("delete from public.validators where chain_id=2");
      await admin.query("set role indexer_window_writer");
      try {
        await admin.query(
          "insert into public.blocks(chain_id,height,time) values($1,$2,'2026-01-01T00:00:00Z')",
          [chainId, window.baseHeight],
        );
      } finally {
        await admin.query("reset role");
      }
      const withBlock = await counts();
      await assert.rejects(
        db.mutate("commit", { ...request(), payload }),
        rejectsCode("P1003"),
      );
      assert.deepEqual(await counts(), withBlock);
    });

    it("bounds completion size/items and lineage witnesses without truncation or partial credit", async () => {
      await claim();
      const window = await open();
      const payload = resolvedPayload(window, [
        makeTransition(window.baseHeight + 10),
      ]);
      const before = await counts();
      const oversized = {
        ...payload,
        evidence: [
          {
            ...payload.evidence[0],
            attributes: [
              ...payload.evidence[0].attributes,
              ...Array.from({ length: 600 }, () => ({
                key: "extra",
                value: "x".repeat(4096),
              })),
            ],
          },
        ],
      };
      assert.equal(
        (await rawMutation("commit", { ...request(), payload: oversized })).body
          .code,
        "P1000",
      );
      const tooManyItems = {
        ...payload,
        evidence: Array.from({ length: 1001 }, (_, i) => ({
          ...payload.evidence[0],
          key: `item-${i}`,
        })),
      };
      assert.equal(
        (await rawMutation("commit", { ...request(), payload: tooManyItems }))
          .body.code,
        "P1000",
      );
      await assert.rejects(
        db.mutate("subdivide", {
          ...request(),
          leftId: randomUUID(),
          rightId: randomUUID(),
          reason: "work_size",
          witnesses: Array.from({ length: 1001 }, (_, i) =>
            makeTransition(window.baseHeight + i + 1),
          ),
        }),
        rejectsCode("P1000"),
      );
      assert.deepEqual(await counts(), before);
      assert.equal(
        (await db.readChainWork(chainId)).state.pending?.id,
        window.id,
      );
      const nine = Array.from({ length: 9 }, (_, i) =>
        makeTransition(window.baseHeight + i + 1),
      );
      state = (
        await db.mutate("subdivide", {
          ...request(),
          leftId: randomUUID(),
          rightId: randomUUID(),
          reason: "heuristic_density",
          witnesses: nine,
        })
      ).state;
      assert.equal(state.pending?.obligations.length, 9);
      assert.equal((await counts()).receipts, 0);
    });

    it("SQL refuses incomplete source/timestamp graphs and malformed consumer evidence", async () => {
      await claim();
      const window = await open();
      const payload = consumerRegression(window);
      const before = await counts();
      assert.equal(
        (
          await rawMutation("commit", {
            ...request(),
            payload: { ...payload, headers: payload.headers.slice(1) },
          })
        ).body.code,
        "P1000",
      );
      assert.equal(
        (
          await rawMutation("commit", {
            ...request(),
            payload: {
              ...payload,
              checkedBlocks: payload.checkedBlocks.slice(1),
            },
          })
        ).body.code,
        "P1000",
      );
      assert.equal(
        (
          await rawMutation("commit", {
            ...request(),
            payload: {
              ...payload,
              headers: payload.headers.map((h) => ({
                ...h,
                time: { ...h.time, nanos: 1 },
              })),
            },
          })
        ).body.code,
        "P1000",
      );
      const failedTransaction = {
        ...payload,
        evidence: payload.evidence.map((e) => ({
          ...e,
          position: { ...e.position, transactionCode: 1 },
        })),
      };
      assert.equal(
        (
          await rawMutation("commit", {
            ...request(),
            payload: failedTransaction,
          })
        ).body.code,
        "P1000",
      );
      const nestedChain = {
        ...payload,
        observations: payload.observations.map((o) => ({ ...o, chainId: 2 })),
      };
      assert.equal(
        (await rawMutation("commit", { ...request(), payload: nestedChain }))
          .body.code,
        "P1000",
      );
      assert.deepEqual(await counts(), before);
    });

    it("rolls back validators, timestamp fills, slashes, evidence, audits, receipt and cursor on a late cursor failure", async () => {
      await claim();
      const window = await open();
      await admin.query("set role indexer_window_writer");
      try {
        await admin.query(
          "insert into public.blocks(chain_id,height) values($1,$2)",
          [chainId, window.baseHeight],
        );
      } finally {
        await admin.query("reset role");
      }
      const before = await counts();
      await admin.query(`create function test_support.fail_cursor() returns trigger language plpgsql as $$ begin raise exception 'test late failure'; end $$;
        create trigger test_fail before update on public.sync_statuses for each row execute function test_support.fail_cursor()`);
      const transition = makeTransition(window.baseHeight + 10);
      const canonical = resolvedPayload(window, [transition]);
      const consumer = resolvedPayload(window, [transition], true);
      const payload: CompletionPayload = {
        ...canonical,
        evidence: [...canonical.evidence, ...consumer.evidence],
        observations: consumer.observations,
        resolutions: [
          {
            kind: "supported_slash",
            transition,
            slashKeys: [canonical.slashes[0].key],
            consumerObservationKeys: [consumer.observations[0].key],
          },
        ],
      };
      try {
        await assert.rejects(
          db.mutate("commit", { ...request(), payload }),
          rejectsCode("P0001"),
        );
      } finally {
        await admin.query(
          "drop trigger test_fail on public.sync_statuses; drop function test_support.fail_cursor()",
        );
      }
      assert.deepEqual(await counts(), before);
      assert.equal(
        (await admin.query("select time from public.blocks")).rows[0].time,
        null,
      );
      assert.equal(
        (await db.readChainWork(chainId)).state.pending?.id,
        window.id,
      );
      const retry = await db.mutate("commit", { ...request(), payload });
      assert.equal(retry.result.canonicalInserted, 1);
      assert.equal(retry.result.observationsInserted, 1);
    });

    it("retains recursive split UUIDs, queued suffixes and inherited obligations through takeover", async () => {
      await claim();
      const window = await open(makeWindow(state.cursor, state.cursor + 199));
      const mid = Math.floor((window.baseHeight + window.endHeight) / 2);
      const witnesses = [makeTransition(mid), makeTransition(mid + 1)];
      const splitInput: MutationRequests["subdivide"] = {
        ...request(),
        leftId: randomUUID(),
        rightId: randomUUID(),
        reason: "unsupported_history",
        witnesses,
      };
      const split = await db.mutate("subdivide", splitInput);
      state = split.state;
      assert.equal(state.cursor, window.baseHeight);
      assert.equal(state.pending?.id, splitInput.leftId);
      assert.deepEqual(state.pending?.obligations, [witnesses[0]]);
      assert.deepEqual(state.queued[0].obligations, [witnesses[1]]);
      assert.equal(
        (await db.mutate("subdivide", splitInput)).result.leftId,
        splitInput.leftId,
      );
      await assert.rejects(
        db.mutate("commit", { ...request(), payload: emptyPayload(window) }),
        rejectsCode("P1002"),
      );
      await expire();
      ownerId = randomUUID();
      await claim();
      // Left has exactly 100 inclusive heights. Right has 101 and can split again.
      const left = state.pending!;
      const leftIdentity: WindowIdentity = {
        id: left.id,
        networkId: left.networkId,
        baseHeight: left.baseHeight,
        endHeight: left.endHeight,
        mode: "sequential",
        methodVersion: "cosmoshub-sequential-v1",
        coverageClass: "bounded_event_scan",
      };
      await assert.rejects(
        db.mutate("commit", {
          ...request(),
          payload: emptyPayload(leftIdentity),
        }),
        rejectsCode("P1000"),
      );
      state = (
        await db.mutate("commit", {
          ...request(),
          payload: resolvedPayload(leftIdentity, [witnesses[0]]),
        })
      ).state;
      assert.equal(state.pending?.id, splitInput.rightId);
      const recursive: MutationRequests["subdivide"] = {
        ...request(),
        leftId: randomUUID(),
        rightId: randomUUID(),
        reason: "window_budget",
        witnesses: [witnesses[1]],
      };
      state = (await db.mutate("subdivide", recursive)).state;
      const leaf = state.pending!;
      const leafIdentity = makeWindow(leaf.baseHeight, leaf.endHeight);
      const exactLeaf = { ...leafIdentity, id: leaf.id };
      await assert.rejects(
        db.mutate("commit", { ...request(), payload: emptyPayload(exactLeaf) }),
        rejectsCode("P1000"),
      );
      state = (
        await db.mutate("commit", {
          ...request(),
          payload: resolvedPayload(exactLeaf, [witnesses[1]]),
        })
      ).state;
      const last = state.pending!;
      state = (
        await db.mutate("commit", {
          ...request(),
          payload: emptyPayload({
            ...makeWindow(last.baseHeight, last.endHeight),
            id: last.id,
          }),
        })
      ).state;
      assert.equal(state.cursor, window.endHeight);
      assert.equal(state.pending, null);
      assert.deepEqual(state.queued, []);
      assert.equal((await db.readWindowReceipt(window.id)).receipt, null);
      assert.equal(
        (await db.readWindowReceipt(splitInput.rightId)).receipt,
        null,
      );
      assert.equal(
        (
          await admin.query(
            "select count(*)::int as n from indexer.transition_witnesses",
          )
        ).rows[0].n,
        2,
      );
    });

    it("keeps protected shared rows guarded under actual service-role DML, including both sides of chain reassignment", async () => {
      await claim();
      const window = await open();
      state = (
        await db.mutate("commit", {
          ...request(),
          payload: resolvedPayload(window, [
            makeTransition(window.baseHeight + 10),
          ]),
        })
      ).state;
      const api = serviceClient();
      const denied = async (
        result: PromiseLike<{ error: { code: string } | null }>,
      ) => assert.equal((await result).error?.code, "42501");
      const direct = async (
        table: string,
        method: string,
        row: unknown,
        filter = "",
      ) => {
        const { apiUrl } = localEnvironment();
        const response = await fetch(`${apiUrl}/${table}${filter}`, {
          method,
          headers: {
            Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
          },
          ...(row === undefined ? {} : { body: JSON.stringify(row) }),
        });
        assert.equal(
          response.status,
          403,
          `${method} ${table}: ${await response.text()}`,
        );
      };
      const before = await counts();
      // Each protected result table exercises INSERT, UPSERT, UPDATE and DELETE.
      await denied(
        api
          .from("sync_statuses")
          .insert({ chain_id: chainId, block_height: 1 }),
      );
      await denied(
        api
          .from("sync_statuses")
          .upsert(
            { chain_id: chainId, block_height: 1 },
            { onConflict: "chain_id" },
          ),
      );
      await denied(
        api
          .from("sync_statuses")
          .update({ block_height: 1 })
          .eq("chain_id", chainId),
      );
      await denied(api.from("sync_statuses").delete().eq("chain_id", chainId));
      await denied(
        api.from("blocks").insert({ chain_id: chainId, height: 999 }),
      );
      await denied(
        api
          .from("blocks")
          .upsert(
            { chain_id: chainId, height: window.baseHeight },
            { onConflict: "chain_id,height" },
          ),
      );
      await denied(
        api.from("blocks").update({ time: null }).eq("chain_id", chainId),
      );
      await denied(api.from("blocks").delete().eq("chain_id", chainId));
      await denied(
        api
          .from("validators")
          .insert({ chain_id: chainId, valcons_address: "new-protected" }),
      );
      await denied(
        api
          .from("validators")
          .upsert(
            { chain_id: chainId, valcons_address: validator },
            { onConflict: "valcons_address" },
          ),
      );
      await denied(
        api
          .from("validators")
          .update({ moniker: "changed" })
          .eq("chain_id", chainId),
      );
      await denied(api.from("validators").delete().eq("chain_id", chainId));
      const slash = {
        chain_id: chainId,
        block_height: window.baseHeight + 10,
        address: validator,
        power: 1415,
        reason: "missing_signature",
      };
      await denied(api.from("slashing_events").insert(slash));
      await denied(
        api
          .from("slashing_events")
          .upsert(slash, { onConflict: "chain_id,block_height,address" }),
      );
      await denied(
        api
          .from("slashing_events")
          .update({ power: 0 })
          .eq("chain_id", chainId),
      );
      await denied(
        api.from("slashing_events").delete().eq("chain_id", chainId),
      );
      await denied(
        api.from("chains").update({ name: "renamed" }).eq("id", chainId),
      );
      await denied(api.from("chains").delete().eq("id", chainId));
      await denied(api.from("chains").update({ id: 3 }).eq("id", chainId));
      await denied(api.from("chains").update({ id: chainId }).eq("id", 2));
      assert.equal(
        (
          await api
            .from("chains")
            .upsert(
              { name: "cosmoshub" },
              { onConflict: "name", ignoreDuplicates: true },
            )
        ).error,
        null,
      );
      // Legacy-chain controls retain direct write behavior.
      assert.equal(
        (
          await api
            .from("sync_statuses")
            .upsert(
              { chain_id: 2, block_height: 1 },
              { onConflict: "chain_id" },
            )
        ).error,
        null,
      );
      assert.equal(
        (await api.from("blocks").insert({ chain_id: 2, height: 1 })).error,
        null,
      );
      assert.equal(
        (
          await api
            .from("validators")
            .insert({ chain_id: 2, valcons_address: "legacy-validator" })
        ).error,
        null,
      );
      assert.equal(
        (
          await api.from("slashing_events").insert({
            chain_id: 2,
            block_height: 1,
            address: "legacy-validator",
            power: 1,
            reason: "legacy",
          })
        ).error,
        null,
      );
      // Invoker guards must inspect OLD as well as NEW for every table.
      for (const table of [
        "sync_statuses",
        "blocks",
        "validators",
        "slashing_events",
      ]) {
        await direct(
          table,
          "PATCH",
          { chain_id: 2 },
          `?chain_id=eq.${chainId}`,
        );
        await direct(table, "PATCH", { chain_id: chainId }, "?chain_id=eq.2");
      }
      for (const table of [
        "slashing_events",
        "validators",
        "blocks",
        "sync_statuses",
      ]) {
        const response = await fetch(
          `${localEnvironment().apiUrl}/${table}?chain_id=eq.2`,
          {
            method: "DELETE",
            headers: {
              Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
            },
          },
        );
        assert.ok(response.ok, await response.text());
      }
      assert.deepEqual(await counts(), before);
      state = (await db.mutate("release", request())).state;
      await denied(
        api
          .from("sync_statuses")
          .update({ block_height: 1 })
          .eq("chain_id", chainId),
      );
      ownerId = randomUUID();
      await claim();
      await expire();
      await denied(
        api.from("blocks").update({ time: null }).eq("chain_id", chainId),
      );
    });

    it("enforces role/DDL/helper ACLs independently of RLS and rejects spoofed bypass state", async () => {
      await claim();
      const window = await open();
      state = (
        await db.mutate("commit", {
          ...request(),
          payload: emptyPayload(window),
        })
      ).state;
      const roles = (
        await admin.query(
          "select rolname,rolsuper,rolcanlogin,rolbypassrls from pg_roles where rolname='indexer_window_writer'",
        )
      ).rows[0];
      assert.deepEqual(roles, {
        rolname: "indexer_window_writer",
        rolsuper: false,
        rolcanlogin: false,
        rolbypassrls: false,
      });
      assert.equal(
        (
          await admin.query(
            "select pg_has_role('service_role','indexer_window_writer','MEMBER') as member",
          )
        ).rows[0].member,
        false,
      );
      const owners = (
        await admin.query(
          "select distinct pg_get_userbyid(proowner) as owner from pg_proc where pronamespace='public'::regnamespace and prosecdef",
        )
      ).rows;
      assert.deepEqual(owners, [{ owner: "indexer_window_writer" }]);
      const apiDatabaseUrl = new URL(localEnvironment().databaseUrl);
      apiDatabaseUrl.username = "authenticator";
      apiDatabaseUrl.password = "disposable-api-only";
      const apiSession = new Client({ connectionString: apiDatabaseUrl.href });
      await apiSession.connect();
      await apiSession.query("begin; set local role service_role");
      try {
        await assert.rejects(
          apiSession.query("set local role indexer_window_writer"),
          /permission denied/,
        );
      } finally {
        await apiSession.query("rollback");
        await apiSession.end();
      }
      const forbidden = async (sql: string) => {
        await admin.query(
          "begin; set local role service_role; select set_config('indexer.window_writer','true',true)",
        );
        try {
          await assert.rejects(
            admin.query(sql),
            (e: { code: string }) => e.code === "42501",
          );
        } finally {
          await admin.query("rollback");
        }
      };
      await forbidden("truncate public.blocks cascade");
      await forbidden(
        "alter table public.blocks disable trigger catchup_guard",
      );
      await forbidden("update indexer.chain_work_state set generation=100");
      await forbidden("select indexer.mutate('{}','release')");
      await forbidden(
        "update public.sync_statuses set block_height=1 where chain_id=1",
      );
      // With RLS disabled, guards still reject the real service-role API writer.
      await admin.query("alter table public.blocks disable row level security");
      try {
        assert.equal(
          (
            await serviceClient()
              .from("blocks")
              .update({ time: null })
              .eq("chain_id", chainId)
          ).error?.code,
          "42501",
        );
      } finally {
        await admin.query(
          "alter table public.blocks enable row level security",
        );
      }
      for (const key of [
        process.env.TEST_ANON_KEY!,
        process.env.TEST_AUTHENTICATED_KEY!,
      ]) {
        assert.equal(
          (await rawRpc("claim_chain_work", { p_request: {} }, key)).body.code,
          "42501",
        );
        assert.equal(
          (await rawRpc("read_chain_work", { p_chain_id: chainId }, key)).body
            .code,
          "42501",
        );
        assert.equal(
          (
            await serviceClient(key)
              .from("blocks")
              .insert({ chain_id: 2, height: 1 })
          ).error?.code,
          "42501",
        );
        assert.equal(
          (await serviceClient(key).from("blocks").select("*")).error,
          null,
        );
      }
      assert.equal(
        (await rawRpc("mutate", { req: {}, kind: "release" })).status,
        404,
      );
      assert.equal(
        (await rawRpc("read_chain_work", { p_chain_id: 9999 })).body.code,
        "P1006",
      );
    });

    it("installs the route timeout before the main statement, composes the prior hook, and rolls a timed-out mutation back", async () => {
      await admin.query(`create table test_support.settings (timeout text, lock_timeout text, prior_hook text, writer text);
        grant usage on schema test_support to indexer_window_writer;
        grant insert on test_support.settings to indexer_window_writer,service_role;
        create function test_support.capture_settings() returns trigger language plpgsql as $$ begin
          insert into test_support.settings values(current_setting('statement_timeout'),current_setting('lock_timeout'),current_setting('test.previous_hook',true),current_user); return new; end $$;
        create trigger test_capture before insert on indexer.work_operations for each row execute function test_support.capture_settings()`);
      try {
        const input = { ...request(), leaseMs: 300000 };
        assert.equal((await rawMutation("claim", input, 999999)).status, 200);
        const settings = (
          await admin.query("select * from test_support.settings")
        ).rows[0];
        assert.deepEqual(settings, {
          timeout: "30s",
          lock_timeout: "5s",
          prior_hook: "called",
          writer: "indexer_window_writer",
        });
        await admin.query(
          "create trigger test_capture before insert on public.blocks for each row execute function test_support.capture_settings()",
        );
        assert.equal(
          (
            await serviceClient()
              .from("blocks")
              .insert({ chain_id: 2, height: 1 })
          ).error,
          null,
        );
        const legacySettings = (
          await admin.query(
            "select * from test_support.settings where writer='service_role'",
          )
        ).rows[0];
        assert.deepEqual(legacySettings, {
          timeout: "0",
          lock_timeout: "0",
          prior_hook: "called",
          writer: "service_role",
        });
      } finally {
        await admin.query(
          "drop trigger if exists test_capture on public.blocks; drop trigger test_capture on indexer.work_operations; drop function test_support.capture_settings(); drop table test_support.settings",
        );
      }
      state = (await db.readChainWork(chainId)).state;
      const before = await counts();
      await admin.query(`create function test_support.slow_operation() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return new; end $$;
        create trigger test_slow before insert on indexer.work_operations for each row execute function test_support.slow_operation()`);
      try {
        const start = performance.now();
        const response = await rawMutation(
          "renew",
          { ...request(), leaseMs: 300000 },
          100,
        );
        assert.equal(
          response.body.code,
          "57014",
          JSON.stringify(response.body),
        );
        assert.ok(performance.now() - start < 900);
        assert.deepEqual(await counts(), before);
      } finally {
        await admin.query(
          "drop trigger test_slow on indexer.work_operations; drop function test_support.slow_operation()",
        );
      }
    });
  });
});
