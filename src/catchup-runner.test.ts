import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { CATCHUP_DEFAULTS, parseCatchupConfig } from "./catchup-config";
import {
  CatchupDatabaseError,
  ChainWorkState,
  LeaseGrant,
  WorkResponse,
} from "./catchup-database";
import {
  CatchupDatabase,
  createCatchupOwner,
  OwnershipLostError,
} from "./catchup-owner";
import { runCatchup } from "./catchup-runner";
import * as catchupRunner from "./catchup-runner";
import { createWorkBudget, WorkBudget } from "./work-budget";

const config = parseCatchupConfig({ END_HEIGHT: "100" });
const initialState = (): ChainWorkState => ({
  chainId: 1,
  networkId: "cosmoshub-4",
  protocolVersion: 1,
  cursor: 100,
  generation: "0",
  ownerId: null,
  leaseUntil: null,
  pending: null,
  queued: [],
  latestReceipt: null,
});
const ownerId = randomUUID();
const sample = {
  serverNow: { seconds: "1000", nanos: 0 },
  requestStartedAtMs: 0,
  responseReceivedAtMs: 0,
};
const grant = (): WorkResponse<LeaseGrant> => ({
  result: {
    kind: "claim",
    ownerId,
    generation: "1",
    leaseUntil: { seconds: "1300", nanos: 0 },
  },
  state: {
    ...initialState(),
    ownerId,
    generation: "1",
    leaseUntil: { seconds: "1300", nanos: 0 },
  },
  actionable: true,
  replayed: false,
  clock: sample,
});

describe("protected catch-up runner controls", () => {
  let budget: WorkBudget;
  let clock: number;
  beforeEach(() => {
    clock = 0;
    budget = createWorkBudget({ durationMs: 600000, now: () => clock });
    mock.method(globalThis, "fetch", async () => {
      throw new Error("Unexpected outbound request");
    });
  });
  afterEach(() => {
    budget.dispose();
    mock.restoreAll();
  });

  it("at_target claims/releases without starting address-book or head/discovery work", async () => {
    const calls: string[] = [];
    const db = {
      readChainWork: async () => ({
        ...grant(),
        result: null,
        state: initialState(),
      }),
      mutate: async (kind: string) => {
        calls.push(kind);
        return kind === "claim"
          ? grant()
          : { ...grant(), state: initialState() };
      },
    } as unknown as CatchupDatabase;
    const result = await runCatchup({
      chainId: 1,
      config,
      budget,
      rpcUrls: [],
      ownerId,
      dependencies: {
        database: () => db,
        addressBook: async () => {
          throw new Error("No expensive work at target");
        },
      },
    });
    assert.equal(result.outcome, "at_target");
    assert.equal(result.cursor, 100);
    assert.deepEqual(calls, ["claim", "release"]);
  });

  it("busy and missing protocol return distinct failures without expensive work", async () => {
    for (const [code, outcome] of [
      ["P1004", "ownership_busy"],
      ["P1006", "failed_database"],
    ]) {
      const db = {
        readChainWork: async () => ({
          ...grant(),
          result: null,
          state: initialState(),
        }),
        mutate: async () => {
          throw new CatchupDatabaseError(code, 400, false, false);
        },
      } as unknown as CatchupDatabase;
      const result = await runCatchup({
        chainId: 1,
        config,
        budget,
        rpcUrls: [],
        dependencies: {
          database: () => db,
          addressBook: async () => {
            throw new Error("Unexpected expensive work");
          },
        },
      });
      assert.equal(result.outcome, outcome);
    }
  });

  it("anchors a delayed acquisition to request start, never response receipt or recorded replay time", async () => {
    clock = 10000;
    const delayed = {
      ...grant(),
      replayed: true,
      clock: { ...sample, responseReceivedAtMs: 10000 },
    };
    const db = {
      mutate: async () => ({ ...grant(), state: initialState() }),
    } as unknown as CatchupDatabase;
    const owner = createCatchupOwner({
      chainId: 1,
      ownerId,
      grant: delayed,
      config,
      budget,
      database: () => db,
      log: () => {},
    });
    try {
      assert.equal(owner.safeUntil, 269000);
    } finally {
      await owner.close();
    }
    const expired = { ...delayed, actionable: false };
    assert.throws(
      () =>
        createCatchupOwner({
          chainId: 1,
          ownerId,
          grant: expired,
          config,
          budget,
          database: () => db,
          log: () => {},
        }),
      OwnershipLostError,
    );
  });

  it("does not extend authorization using an old renewal receipt, and stops before lease expiry", async () => {
    const fresh = grant();
    const replay = {
      ...fresh,
      replayed: true,
      clock: {
        serverNow: { seconds: "1200", nanos: 0 },
        requestStartedAtMs: 200000,
        responseReceivedAtMs: 210000,
      },
    };
    const db = { mutate: async () => replay } as unknown as CatchupDatabase;
    const owner = createCatchupOwner({
      chainId: 1,
      ownerId,
      grant: fresh,
      config,
      budget,
      database: () => db,
      log: () => {},
    });
    try {
      clock = 210000;
      await owner.mutate("renew", { leaseMs: 300000 }, budget);
      assert.equal(owner.safeUntil, 269000);
      clock = 269000;
      assert.throws(owner.check, OwnershipLostError);
      await assert.rejects(
        owner.mutate("release", {}, budget),
        OwnershipLostError,
      );
    } finally {
      await owner.close();
    }
  });

  it("an unknown non-renewal mutation cannot be cleared by heartbeat or followed by release", async () => {
    const calls: string[] = [];
    const db = {
      mutate: async (kind: string) => {
        calls.push(kind);
        throw new CatchupDatabaseError("transport", 0, true, true);
      },
      readChainWork: async () => {
        throw new Error("Cannot reconcile an open by lease read");
      },
    } as unknown as CatchupDatabase;
    const owner = createCatchupOwner({
      chainId: 1,
      ownerId,
      grant: grant(),
      config: { ...config, renewIntervalMs: 5 },
      budget,
      database: () => db,
      log: () => {},
    });
    await assert.rejects(
      owner.mutate(
        "subdivide",
        {
          leftId: randomUUID(),
          rightId: randomUUID(),
          reason: "work_size",
          witnesses: [],
        },
        budget,
      ),
    );
    await sleep(20);
    await owner.close();
    assert.equal(owner.outcomeUnknown, true);
    assert.deepEqual(calls, ["subdivide", "subdivide"]);
  });

  it("fresh state reconciles an ambiguous renewal without treating the old operation result as a new grant", async () => {
    let reconciled = false;
    const db = {
      mutate: async (kind: string) => {
        if (kind === "renew")
          throw new CatchupDatabaseError("transport", 0, true, true);
        return { ...grant(), state: initialState() };
      },
      readChainWork: async () => {
        reconciled = true;
        return {
          ...grant(),
          result: null,
          clock: {
            serverNow: { seconds: "1200", nanos: 0 },
            requestStartedAtMs: 200000,
            responseReceivedAtMs: 210000,
          },
        };
      },
    } as unknown as CatchupDatabase;
    const owner = createCatchupOwner({
      chainId: 1,
      ownerId,
      grant: grant(),
      config: { ...config, renewIntervalMs: 5 },
      budget,
      database: () => db,
      log: () => {},
    });
    clock = 210000;
    try {
      await sleep(20);
      assert.equal(reconciled, true);
      assert.equal(owner.outcomeUnknown, false);
      assert.equal(owner.safeUntil, 269000);
    } finally {
      await owner.close();
    }
  });

  it("a cancellation while waiting for the control mutex cannot start a late mutation", async () => {
    let resolve!: () => void;
    const deferred = new Promise<void>((done) => {
      resolve = done;
    });
    const calls: string[] = [];
    const db = {
      mutate: async (kind: string) => {
        calls.push(kind);
        await deferred;
        return grant();
      },
    } as unknown as CatchupDatabase;
    const owner = createCatchupOwner({
      chainId: 1,
      ownerId,
      grant: grant(),
      config,
      budget,
      database: () => db,
      log: () => {},
    });
    const first = owner.mutate("renew", { leaseMs: 300000 }, budget);
    const stop = new AbortController();
    const late = assert.rejects(
      owner.mutate("release", {}, budget, stop.signal),
    );
    stop.abort();
    resolve();
    await first;
    await late;
    clock = 269000;
    await owner.close();
    assert.deepEqual(calls, ["renew"]);
  });

  it("the Cosmoshub entry point dispatches both modes before any legacy writer and cleans signal handlers", async () => {
    const saved = { ...process.env };
    const database = await import("./database");
    const query = {
      select: () => query,
      eq: () => query,
      abortSignal: () => query,
      single: async () => ({ data: { id: 1 }, error: null }),
    };
    mock.method(database, "getSupabaseClient", () => ({ from: () => query }));
    for (const name of [
      "upsertChains",
      "upsertValidators",
      "updateLatestSynchronizedBlock",
      "insertSlashEvent",
      "selectNullTimestamps",
    ] as const)
      mock.method(database, name, async () => {
        throw new Error("Protected path reached legacy persistence");
      });
    const modes: string[] = [];
    mock.method(
      catchupRunner,
      "runCatchup",
      async (options: Parameters<typeof runCatchup>[0]) => {
        modes.push(options.config.mode);
        return {
          outcome: "at_target",
          ownerId,
          completedWindows: 0,
          cursor: 100,
          pendingWindowId: null,
        };
      },
    );
    const signals = [
      process.listenerCount("SIGTERM"),
      process.listenerCount("SIGINT"),
    ];
    try {
      process.env.CHAIN_NAME = "cosmoshub";
      process.env.TENDERMINT_RPC_URL = "https://unused.fixture.test";
      Object.entries(CATCHUP_DEFAULTS).forEach(([key, value]) => {
        process.env[key] = String(value);
      });
      delete process.env.START_HEIGHT;
      delete process.env.END_HEIGHT;
      const { main } = await import("./indexer");
      for (const mode of ["true", "false"]) {
        process.env.USE_HEURISTIC = mode;
        await main();
      }
      assert.deepEqual(modes, ["heuristic", "sequential"]);
      assert.deepEqual(
        [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")],
        signals,
      );
    } finally {
      Object.keys(process.env).forEach((key) => {
        if (!(key in saved)) delete process.env[key];
      });
      Object.assign(process.env, saved);
    }
  });
});
