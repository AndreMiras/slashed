import assert from "node:assert/strict";
import { mock } from "node:test";

import { CATCHUP_DEFAULTS, parseCatchupConfig } from "./catchup-config";
import { createCatchupDatabase } from "./catchup-database";
import { runCatchup } from "./catchup-runner";
import { getLatestSynchronizedBlock, getSupabaseClient } from "./database";
import { createWorkBudget } from "./work-budget";

const noRows = () =>
  new Response(
    JSON.stringify({ code: "PGRST116", details: "The result contains 0 rows" }),
    { status: 406 },
  );

const statementTimeout = (requestId: string) =>
  new Response(
    JSON.stringify({
      code: "57014",
      message: "canceling statement due to statement timeout",
      details: "private-body",
    }),
    { status: 500, headers: { "sb-request-id": requestId } },
  );

describe("indexer database failure diagnostics", () => {
  let originalEnv: NodeJS.ProcessEnv;
  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.SUPABASE_URL = "https://supabase.fixture.test";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "fixture-service-role-key";
    process.env.CHAIN_NAME = "cosmoshub";
    process.env.TENDERMINT_RPC_URL = "https://unused.fixture.test";
    process.env.USE_HEURISTIC = "true";
    for (const [key, value] of Object.entries(CATCHUP_DEFAULTS))
      process.env[key] = String(value);
    delete process.env.START_HEIGHT;
    delete process.env.END_HEIGHT;
  });
  afterEach(() => {
    mock.restoreAll();
    for (const key of Object.keys(process.env))
      if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  });

  it("uses the initial height only for an absent checkpoint and logs database timeouts", async () => {
    const log = mock.method(console, "error", () => {});
    mock.method(globalThis, "fetch", async (input: string) =>
      new URL(input).searchParams.get("chain_id") === "eq.1"
        ? noRows()
        : statementTimeout("checkpoint-request"),
    );

    assert.equal(await getLatestSynchronizedBlock(1), 1);
    assert.equal(log.mock.callCount(), 0);
    await assert.rejects(
      getLatestSynchronizedBlock(2),
      /read_sync_status.*57014/,
    );
    assert.equal(log.mock.callCount(), 1);
    const line = String(log.mock.calls[0].arguments[0]);
    const record = JSON.parse(line);
    assert.equal(record.operation, "read_sync_status");
    assert.equal(record.chainId, 2);
    assert.equal(record.status, 500);
    assert.equal(record.postgrestCode, "57014");
    assert.equal(record.requestId, "checkpoint-request");
    assert.equal(record.statementTimeout, true);
    assert.ok(record.elapsedMs >= 0);
    assert.doesNotMatch(line, /private-body|fixture-service-role-key/);
  });

  it("reports a transport cause at catalog startup and reserves missing_chain for a zero-row result", async () => {
    const log = mock.method(console, "error", () => {});
    const fetch = mock.method(globalThis, "fetch", async () => {
      throw Object.assign(new TypeError("fetch failed: private-url"), {
        cause: { code: "ECONNRESET", message: "private-cause" },
      });
    });

    const { main } = await import("./indexer");
    await assert.rejects(main(), { code: "transport", status: 0 });
    const line = String(log.mock.calls[0].arguments[0]);
    const record = JSON.parse(line);
    assert.equal(record.operation, "select_chain");
    assert.equal(record.during, "startup");
    assert.equal(record.transportCause, "ECONNRESET");
    assert.equal(record.requestId, undefined);
    assert.doesNotMatch(line, /private-url|private-cause/);

    fetch.mock.mockImplementation(async () => noRows());
    await assert.rejects(main(), { code: "missing_chain", status: 406 });
    const missing = JSON.parse(String(log.mock.calls[1].arguments[0]));
    assert.equal(missing.postgrestCode, "PGRST116");
  });

  it("identifies concurrent state-read failures with their own request IDs", async () => {
    const fetch = mock.method(
      globalThis,
      "fetch",
      async (input: string, init?: RequestInit) => {
        assert.equal(new URL(input).pathname, "/rest/v1/rpc/read_chain_work");
        const { p_chain_id: chainId } = JSON.parse(String(init?.body));
        if (chainId === 1)
          await new Promise<void>((done) => setImmediate(done));
        return statementTimeout(`state-read-${chainId}`);
      },
    );
    const client = getSupabaseClient();
    const budget = createWorkBudget({ durationMs: 60_000 });
    const logs: Readonly<Record<string, unknown>>[] = [];
    const attempt = (chainId: number) =>
      runCatchup({
        chainId,
        config: parseCatchupConfig({}),
        budget,
        rpcUrls: [],
        log: (record) => logs.push(record),
        dependencies: {
          database: (scope) => createCatchupDatabase({ client, budget: scope }),
          addressBook: async () => {
            throw new Error("Cannot process work after a failed state read");
          },
        },
      });
    try {
      const results = await Promise.all([attempt(1), attempt(2)]);
      assert.deepEqual(
        results.map(({ outcome }) => outcome),
        ["failed_database", "failed_database"],
      );
      assert.equal(fetch.mock.callCount(), 2);
      const failures = logs.filter(({ phase }) => phase === "failure");
      assert.deepEqual(
        failures
          .map(({ chainId, operation, status, code, requestId }) => ({
            chainId,
            operation,
            status,
            code,
            requestId,
          }))
          .sort((a, b) => Number(a.chainId) - Number(b.chainId)),
        [
          {
            chainId: 1,
            operation: "read_chain_work",
            status: 500,
            code: "57014",
            requestId: "state-read-1",
          },
          {
            chainId: 2,
            operation: "read_chain_work",
            status: 500,
            code: "57014",
            requestId: "state-read-2",
          },
        ],
      );
    } finally {
      budget.dispose();
    }
  });
});
