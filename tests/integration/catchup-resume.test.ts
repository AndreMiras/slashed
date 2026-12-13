import assert from "node:assert/strict";
import { ChildProcess, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Client } from "pg";

import { parseCatchupConfig } from "../../src/catchup-config";
import { createCatchupDatabase } from "../../src/catchup-database";
import { CatchupResult, runCatchup } from "../../src/catchup-runner";
import { createWorkBudget, WorkBudget } from "../../src/work-budget";
import { fakeAddress, fakeCosmos } from "./fake-cosmos";
import { connectAdmin, localEnvironment, serviceClient } from "./helpers";

describe("whole runner / disposable database / loopback Cosmos", () => {
  let admin: Client;
  let cosmos: Awaited<ReturnType<typeof fakeCosmos>>;
  let budget: WorkBudget;
  let children: ChildProcess[];
  const config = (target: number, extra: Record<string, string> = {}) =>
    parseCatchupConfig({
      CATCHUP_INVOCATION_BUDGET_MS: "60000",
      CATCHUP_WINDOW_BUDGET_MS: "60000",
      CATCHUP_WINDOW_HEIGHTS: "200",
      RPC_MIN_INTERVAL_MS: "1",
      END_HEIGHT: String(target),
      ...extra,
    });
  const run = (
    target: number,
    extra: Partial<Parameters<typeof runCatchup>[0]> = {},
    onResponse?: Parameters<typeof serviceClient>[1],
  ) =>
    runCatchup({
      chainId: 1,
      config: config(target),
      rpcUrls: [cosmos.url],
      budget,
      dependencies: {
        database: (scope) =>
          createCatchupDatabase({
            client: serviceClient(undefined, onResponse),
            budget: scope,
          }),
        addressBook: async () => [],
      },
      ...extra,
    });
  const inspect = async () =>
    (
      await admin.query(`select
    (select block_height from public.sync_statuses where chain_id=1) as cursor,
    (select count(*)::int from indexer.window_receipts) as receipts,
    (select count(*)::int from indexer.event_evidence) as evidence,
    (select count(*)::int from indexer.consumer_downtime_observations) as observations,
    (select count(*)::int from public.slashing_events) as slashes,
    (select count(*)::int from public.validators) as validators,
    (select count(*)::int from public.blocks) as blocks,
    (select pending_window_id from indexer.chain_work_state where chain_id=1) as pending`)
    ).rows[0];
  const pending = async () =>
    (
      await admin.query(
        "select w.* from indexer.work_windows w join indexer.chain_work_state s on s.pending_window_id=w.id where s.chain_id=1",
      )
    ).rows[0];
  const waitUntil = async (check: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await check()) return;
      await sleep(20);
    }
    throw new Error("Timed out waiting for offline runner phase");
  };
  const child = (target: number, heights = 200, pauseAfterReceipt = false) => {
    const process = fork(resolve(__dirname, "runner-child.ts"), [], {
      execArgv: ["-r", "ts-node/register"],
      env: {
        ...global.process.env,
        TEST_COSMOS_URL: cosmos.url,
        TEST_TARGET: String(target),
        TEST_WINDOW_HEIGHTS: String(heights),
        TEST_PAUSE_AFTER_RECEIPT: pauseAfterReceipt ? "1" : "0",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    children.push(process);
    let output = "";
    process.stdout?.on("data", (data) => {
      output += data;
    });
    process.stderr?.on("data", (data) => {
      output += data;
    });
    let result: CatchupResult | undefined;
    process.on("message", (value) => {
      const message = value as { type: string; result: CatchupResult };
      if (message.type === "result") result = message.result;
    });
    const exit = new Promise<CatchupResult | undefined>((resolve, reject) => {
      process.once("error", reject);
      process.once("exit", (code, signal) =>
        code === 0 || signal
          ? resolve(result)
          : reject(new Error(output || `Child exited ${code}`)),
      );
    });
    return { process, exit };
  };
  before(async () => {
    admin = await connectAdmin();
  });
  after(async () => {
    await admin.end();
  });
  beforeEach(async () => {
    mock.method(console, "log", () => {});
    await admin.query(
      "truncate public.chains restart identity cascade; insert into public.chains(name) values('cosmoshub'),('kujira'); insert into public.sync_statuses(chain_id,block_height) values(1,100); insert into indexer.chain_work_state(chain_id,network_id,protocol_version,legacy_cursor) values(1,'cosmoshub-4',1,100)",
    );
    cosmos = await fakeCosmos();
    budget = createWorkBudget({ durationMs: 60000 });
    children = [];
  });
  afterEach(async () => {
    await Promise.all(
      children.map((p) =>
        p.exitCode === null && p.signalCode === null
          ? new Promise<void>((resolve) => {
              p.once("exit", () => resolve());
              p.kill("SIGKILL");
            })
          : Promise.resolve(),
      ),
    );
    await cosmos.close();
    budget.dispose();
    mock.restoreAll();
  });

  it("completes two contiguous empty-candidate windows with both boundaries and no legacy writes", async () => {
    const result = await run(498);
    assert.equal(result.outcome, "completed_windows");
    assert.equal(result.completedWindows, 2);
    assert.deepEqual(await inspect(), {
      cursor: 498,
      receipts: 2,
      evidence: 0,
      observations: 0,
      slashes: 0,
      validators: 0,
      blocks: 3,
      pending: null,
    });
    const rows = (
      await admin.query(
        "select base_height,end_height from indexer.work_windows order by base_height",
      )
    ).rows;
    assert.deepEqual(rows, [
      { base_height: 100, end_height: 299 },
      { base_height: 299, end_height: 498 },
    ]);
    assert.deepEqual(
      cosmos.calls
        .filter((c) => c.method === "block_results")
        .map((c) => c.height),
      [100, 299, 299, 498],
    );
  });

  it("commits separately audited consumer observations through the real preparation and SQL graph", async () => {
    cosmos.model.transitions = [{ q: 150, address: fakeAddress(1) }];
    const result = await run(299);
    assert.equal(result.completedWindows, 1);
    const state = await inspect();
    assert.equal(state.cursor, 299);
    assert.equal(state.observations, 1);
    assert.equal(state.slashes, 0);
    assert.equal(state.evidence, 1);
    const receipt = (
      await admin.query("select receipt from indexer.window_receipts")
    ).rows[0].receipt;
    assert.equal(receipt.consumerDowntimeCount, 1);
    assert.equal(receipt.canonicalCount, 0);
    assert.deepEqual(
      cosmos.calls
        .filter((c) => c.method === "block_results")
        .map((c) => c.height),
      [100, 148, 149, 150, 151, 152, 299],
    );
  });

  it("replays lost claim/open/commit acknowledgments with unchanged operation and window identities", async () => {
    const dropped = new Set<string>();
    const ids = new Map<string, Set<string>>();
    const result = await run(299, {}, async (response, url, init) => {
      const name = url.pathname.split("/").at(-1)!;
      if (
        ["claim_chain_work", "open_work_window", "commit_work_window"].includes(
          name,
        )
      ) {
        const id = JSON.parse(String(init?.body)).p_request.operationId;
        ids.set(name, new Set([...Array.from(ids.get(name) ?? []), id]));
        if (response.ok && !dropped.has(name)) {
          dropped.add(name);
          await response.arrayBuffer();
          throw new Error("Lost offline ACK");
        }
      }
      return response;
    });
    assert.equal(result.completedWindows, 1);
    assert.equal(dropped.size, 3);
    assert.ok(Array.from(ids.values()).every((values) => values.size === 1));
    assert.equal((await inspect()).receipts, 1);
  });

  it("a losing claimant performs no address-book or discovery work", async () => {
    const db = createCatchupDatabase({ client: serviceClient(), budget });
    await db.mutate("claim", {
      chainId: 1,
      ownerId: randomUUID(),
      generation: "0",
      expectedCursor: 100,
      expectedPendingId: null,
      operationId: randomUUID(),
      leaseMs: 300000,
    });
    let prepared = false;
    const result = await run(299, {
      dependencies: {
        database: (scope) =>
          createCatchupDatabase({ client: serviceClient(), budget: scope }),
        addressBook: async () => {
          prepared = true;
          return [];
        },
      },
    });
    assert.equal(result.outcome, "ownership_busy");
    assert.equal(prepared, false);
    assert.deepEqual(cosmos.calls, []);
  });

  it("SIGTERM leaves an unfinished window reusable under changed defaults without any partial result set", async () => {
    cosmos.model.stall = (c) => c.method === "abci_query";
    const first = child(299);
    await waitUntil(() => cosmos.calls.some((c) => c.method === "abci_query"));
    const before = await pending();
    first.process.kill("SIGTERM");
    assert.equal((await first.exit)?.outcome, "interrupted_pending");
    assert.equal((await inspect()).receipts, 0);
    assert.equal((await inspect()).blocks, 0);
    cosmos.model.stall = () => false;
    cosmos.model.head = 9000;
    const priorCalls = cosmos.calls.length;
    assert.equal((await run(298)).outcome, "failed_database");
    assert.equal((await pending()).id, before.id);
    assert.equal(cosmos.calls.length, priorCalls);
    const second = await run(299, {
      config: config(299, {
        CATCHUP_WINDOW_HEIGHTS: "1000",
        USE_HEURISTIC: "false",
      }),
    });
    assert.equal(second.completedWindows, 1);
    const saved = (
      await admin.query(
        "select id,base_height,end_height,method_version,completion_generation from indexer.work_windows",
      )
    ).rows[0];
    assert.equal(saved.id, before.id);
    assert.equal(saved.base_height, 100);
    assert.equal(saved.end_height, 299);
    assert.equal(saved.method_version, "cosmoshub-heuristic-v1");
    assert.equal(saved.completion_generation, "2");
    assert.equal(
      cosmos.calls.filter((c) => c.method === "block" && c.height === 9000)
        .length,
      0,
    );
  });

  it("kills/restarts an actual child during discovery, taking over the same pending UUID with a fresh owner", async function () {
    this.timeout(30000);
    cosmos.model.stall = (c) => c.method === "abci_query";
    const first = child(299);
    await waitUntil(() => cosmos.calls.some((c) => c.method === "abci_query"));
    const before = await pending();
    const originalOwner = (
      await admin.query("select owner_id from indexer.chain_work_state")
    ).rows[0].owner_id;
    first.process.kill("SIGKILL");
    await first.exit;
    assert.equal((await inspect()).cursor, 100);
    assert.equal((await inspect()).blocks, 0);
    await admin.query(
      "update indexer.chain_work_state set lease_until=clock_timestamp()-interval '1 second'",
    );
    cosmos.model.stall = () => false;
    cosmos.model.head = 9000;
    const second = child(299, 1000);
    const result = await second.exit;
    assert.equal(result?.completedWindows, 1);
    assert.notEqual(result?.ownerId, originalOwner);
    const receipt = (
      await admin.query(
        "select window_id,generation from indexer.window_receipts",
      )
    ).rows[0];
    assert.equal(receipt.window_id, before.id);
    assert.equal(receipt.generation, "2");
  });

  it("durably splits nine witnesses including the midpoint and resumes a queued suffix after interruption", async () => {
    const stop = new AbortController();
    cosmos.model.transitions = Array.from({ length: 9 }, (_, i) => ({
      q: i === 8 ? 199 : i === 7 ? 250 : 110 + i * 10,
      address: fakeAddress(i + 1),
    }));
    const dropped = new Set<string>();
    const first = await run(
      299,
      {
        signal: stop.signal,
        log: (record) => {
          if (record.phase === "receipt") stop.abort();
        },
      },
      async (response, url) => {
        if (
          url.pathname.endsWith("subdivide_work_window") &&
          response.ok &&
          !dropped.has("split")
        ) {
          dropped.add("split");
          await response.arrayBuffer();
          throw new Error("Lost split ACK");
        }
        return response;
      },
    );
    assert.equal(first.outcome, "interrupted_pending");
    assert.equal(first.completedWindows, 1);
    assert.equal((await inspect()).cursor, 199);
    const suffix = await pending();
    assert.equal(suffix.base_height, 199);
    assert.equal(suffix.end_height, 299);
    assert.equal(
      (
        await admin.query(
          "select count(*)::int as n from indexer.transition_witnesses",
        )
      ).rows[0].n,
      9,
    );
    const retained = [...cosmos.model.transitions];
    cosmos.model.transitions = retained.filter((t) => t.q !== 250);
    assert.equal((await run(299)).outcome, "failed_query");
    assert.equal((await pending()).id, suffix.id);
    assert.equal((await inspect()).cursor, 199);
    cosmos.model.transitions = retained;
    const second = await run(299);
    assert.equal(second.completedWindows, 1);
    assert.equal((await inspect()).observations, 9);
    assert.equal((await inspect()).receipts, 2);
    assert.equal(
      (
        await admin.query(
          "select count(*)::int as n from indexer.window_receipts r join indexer.work_windows w on w.id=r.window_id where w.status='superseded'",
        )
      ).rows[0].n,
      0,
    );
  });

  it("renews ownership on a separate DB path while RPC work is stalled", async () => {
    const stop = new AbortController();
    cosmos.model.stall = (c) => c.method === "abci_query";
    const running = run(299, {
      signal: stop.signal,
      config: config(299, { CATCHUP_RENEW_INTERVAL_MS: "20" }),
    });
    await waitUntil(
      async () =>
        (
          await admin.query(
            "select count(*)::int as n from indexer.work_operations where kind='renew'",
          )
        ).rows[0].n >= 2,
    );
    stop.abort();
    assert.equal((await running).outcome, "interrupted_pending");
    assert.equal((await inspect()).cursor, 100);
    assert.equal((await inspect()).receipts, 0);
  });

  it("explicit sequential mode scans the complete leaf and blocks malformed evidence", async () => {
    cosmos.model.transitions = [{ q: 110, address: fakeAddress(1) }];
    cosmos.model.malformed = true;
    const result = await run(119, {
      config: config(119, { USE_HEURISTIC: "false" }),
    });
    assert.equal(result.outcome, "failed_unresolved");
    assert.deepEqual(
      cosmos.calls
        .filter((c) => c.method === "block_results")
        .map((c) => c.height),
      Array.from({ length: 20 }, (_, i) => 100 + i),
    );
    const state = await inspect();
    assert.equal(state.receipts, 0);
    assert.equal(state.validators, 0);
    assert.equal(state.blocks, 0);
    assert.equal(state.cursor, 100);
    cosmos.model.malformed = false;
    const complete = await run(119, {
      config: config(119, { USE_HEURISTIC: "false" }),
    });
    assert.equal(complete.completedWindows, 1);
    const receipt = (
      await admin.query("select receipt from indexer.window_receipts")
    ).rows[0].receipt;
    assert.equal(receipt.window.mode, "sequential");
    assert.equal(receipt.checkedBlocks.length, 20);
  });

  it("kills an actual process during final header preparation before atomic completion", async function () {
    this.timeout(30000);
    cosmos.model.stall = (c) => c.method === "block" && c.height === 299;
    const first = child(299);
    await waitUntil(() =>
      cosmos.calls.some((c) => c.method === "block" && c.height === 299),
    );
    const window = await pending();
    first.process.kill("SIGKILL");
    await first.exit;
    assert.equal((await inspect()).blocks, 0);
    assert.equal((await inspect()).receipts, 0);
    await admin.query(
      "update indexer.chain_work_state set lease_until=clock_timestamp()-interval '1 second'",
    );
    cosmos.model.stall = () => false;
    assert.equal((await child(299).exit)?.completedWindows, 1);
    assert.equal(
      (await admin.query("select window_id from indexer.window_receipts"))
        .rows[0].window_id,
      window.id,
    );
  });

  it("kills/restarts a child between split leaves without losing the queued suffix or witnesses", async function () {
    this.timeout(30000);
    cosmos.model.transitions = Array.from({ length: 9 }, (_, i) => ({
      q: i === 8 ? 199 : i === 7 ? 250 : 110 + i * 10,
      address: fakeAddress(i + 1),
    }));
    const first = child(299, 200, true);
    await waitUntil(async () => (await inspect()).cursor === 199);
    first.process.kill("SIGKILL");
    await first.exit;
    const suffix = await pending();
    assert.equal(suffix.base_height, 199);
    assert.equal(
      (
        await admin.query(
          "select count(*)::int as n from indexer.transition_witnesses",
        )
      ).rows[0].n,
      9,
    );
    await admin.query(
      "update indexer.chain_work_state set lease_until=clock_timestamp()-interval '1 second'",
    );
    const resumed = await child(299).exit;
    assert.equal(resumed?.completedWindows, 1);
    assert.equal((await inspect()).observations, 9);
    assert.equal((await inspect()).receipts, 2);
    assert.equal(
      (
        await admin.query(
          "select status from indexer.work_windows where id=$1",
          [suffix.id],
        )
      ).rows[0].status,
      "completed",
    );
  });

  it("a controlled window stop preserves every established witness in the acknowledged subdivision", async () => {
    const [first, second] = [fakeAddress(1), fakeAddress(2)].sort();
    cosmos.model.transitions = [
      { q: 150, address: first },
      { q: 250, address: second },
    ];
    cosmos.model.stall = (c) => c.address === second;
    const stop = new AbortController();
    const result = await run(299, {
      signal: stop.signal,
      config: config(299, { CATCHUP_WINDOW_BUDGET_MS: "31000" }),
      log: (record) => {
        if (record.phase === "subdivide") stop.abort();
      },
    });
    assert.equal(result.outcome, "interrupted_pending");
    assert.equal((await inspect()).cursor, 100);
    assert.equal((await inspect()).receipts, 0);
    assert.equal(
      (
        await admin.query(
          "select subdivision_reason from indexer.work_windows where status='superseded'",
        )
      ).rows[0].subdivision_reason,
      "window_budget",
    );
    const witnesses = (
      await admin.query("select transition from indexer.transition_witnesses")
    ).rows;
    assert.equal(witnesses.length, 1);
    assert.equal(witnesses[0].transition.q, 150);
  });

  it("hard invocation exhaustion and query errors preserve original pending bounds without subdivision", async () => {
    const short = createWorkBudget({ durationMs: 31000 });
    cosmos.model.stall = (c) => c.method === "abci_query";
    try {
      assert.equal(
        (await run(299, { budget: short })).outcome,
        "budget_exhausted_pending",
      );
    } finally {
      short.dispose();
    }
    const window = await pending();
    assert.equal(window.base_height, 100);
    assert.equal(window.end_height, 299);
    assert.equal(
      (await admin.query("select count(*)::int as n from indexer.work_windows"))
        .rows[0].n,
      1,
    );
    cosmos.model.stall = () => false;
    cosmos.model.queryError = true;
    assert.equal((await run(299)).outcome, "failed_query");
    assert.equal((await pending()).id, window.id);
    assert.equal((await inspect()).receipts, 0);
  });

  it("a lost commit ACK at cancellation leaves a reconcilable receipt without a late release", async () => {
    const scoped = createWorkBudget({ durationMs: 60000 });
    try {
      const result = await run(
        299,
        { budget: scoped },
        async (response, url) => {
          if (url.pathname.endsWith("commit_work_window") && response.ok) {
            await response.arrayBuffer();
            scoped.abort();
            throw new Error("Lost final ACK");
          }
          return response;
        },
      );
      assert.equal(result.outcome, "budget_exhausted_pending");
      const state = await inspect();
      assert.equal(state.cursor, 299);
      assert.equal(state.receipts, 1);
      assert.notEqual(
        (await admin.query("select owner_id from indexer.chain_work_state"))
          .rows[0].owner_id,
        null,
      );
      assert.equal(
        (
          await admin.query(
            "select count(*)::int as n from indexer.work_operations where kind='release'",
          )
        ).rows[0].n,
        0,
      );
    } finally {
      scoped.dispose();
    }
  });

  it("a renewal fence loss aborts stalled work and cannot release a successor", async () => {
    cosmos.model.stall = (c) => c.method === "abci_query";
    const running = run(299, {
      config: config(299, { CATCHUP_RENEW_INTERVAL_MS: "20" }),
    });
    await waitUntil(() => cosmos.calls.some((c) => c.method === "abci_query"));
    // The test administrator expires only this disposable grant; the successor
    // still claims through the actual API and increments the fence legitimately.
    await admin.query(
      "update indexer.chain_work_state set lease_until=clock_timestamp()-interval '1 second'",
    );
    const db = createCatchupDatabase({ client: serviceClient(), budget });
    const state = (await db.readChainWork(1)).state;
    const nextOwner = randomUUID();
    await db.mutate("claim", {
      chainId: 1,
      ownerId: nextOwner,
      generation: state.generation,
      operationId: randomUUID(),
      expectedCursor: state.cursor,
      expectedPendingId: state.pending!.id,
      leaseMs: 300000,
    });
    assert.equal((await running).outcome, "ownership_lost");
    assert.equal(
      (await admin.query("select owner_id from indexer.chain_work_state"))
        .rows[0].owner_id,
      nextOwner,
    );
    assert.equal((await inspect()).receipts, 0);
  });

  it("the pre-request SQL timeout rolls a slow mutation back even after HTTP disconnect", async () => {
    const db = createCatchupDatabase({ client: serviceClient(), budget });
    const claim = await db.mutate("claim", {
      chainId: 1,
      ownerId: randomUUID(),
      generation: "0",
      operationId: randomUUID(),
      expectedCursor: 100,
      expectedPendingId: null,
      leaseMs: 300000,
    });
    const lease = (
      await admin.query("select lease_until from indexer.chain_work_state")
    ).rows[0].lease_until;
    await admin.query(
      "create function test_support.disconnected_slow() returns trigger language plpgsql as $$ begin perform pg_sleep(1); return new; end $$; create trigger disconnected_slow before insert on indexer.work_operations for each row execute function test_support.disconnected_slow()",
    );
    try {
      const stop = new AbortController();
      const until = Date.now() + 5000;
      const request = fetch(
        `${localEnvironment().apiUrl}/rpc/renew_chain_work`,
        {
          method: "POST",
          signal: stop.signal,
          headers: {
            Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
            "x-catchup-budget-ms": "200",
          },
          body: JSON.stringify({
            p_request: {
              chainId: 1,
              ownerId: claim.state.ownerId,
              generation: claim.state.generation,
              operationId: randomUUID(),
              expectedCursor: 100,
              expectedPendingId: null,
              leaseMs: 300000,
              budgetMs: 200,
              notAfter: {
                seconds: String(Math.floor(until / 1000)),
                nanos: (until % 1000) * 1000000,
              },
            },
          }),
        },
      );
      const rejected = assert.rejects(request);
      await waitUntil(
        async () =>
          (
            await admin.query(
              "select count(*)::int as n from pg_stat_activity where pid <> pg_backend_pid() and state='active' and usename='authenticator' and query like '%renew_chain_work%'",
            )
          ).rows[0].n > 0,
      );
      stop.abort();
      await rejected;
      await sleep(250);
      assert.deepEqual(
        (await admin.query("select lease_until from indexer.chain_work_state"))
          .rows[0].lease_until,
        lease,
      );
      assert.equal(
        (
          await admin.query(
            "select count(*)::int as n from indexer.work_operations where kind='renew'",
          )
        ).rows[0].n,
        0,
      );
      assert.equal(
        (
          await admin.query(
            "select count(*)::int as n from pg_stat_activity where pid <> pg_backend_pid() and state='active' and usename='authenticator' and query like '%renew_chain_work%'",
          )
        ).rows[0].n,
        0,
      );
    } finally {
      await admin.query(
        "drop trigger disconnected_slow on indexer.work_operations; drop function test_support.disconnected_slow()",
      );
    }
  });
});
