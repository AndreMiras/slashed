import { mock } from "node:test";

import { CometClient } from "@cosmjs/tendermint-rpc";
import assert from "assert";

import { insertSlashEvents, processChain } from "./chain-processor";
import * as clients from "./clients";
import * as database from "./database";
import * as heuristic from "./signing-info-heuristic";
import { BlockEvent, SlashEvent } from "./types";

const event: BlockEvent = {
  type: "slash",
  attributes: [
    { key: "address", value: "fixturevalcons1address" },
    { key: "power", value: "10" },
    { key: "reason", value: "missing_signature" },
  ],
};

describe("insertSlashEvents", () => {
  afterEach(() => {
    mock.restoreAll();
  });

  it("awaits every event across multiple block heights", async () => {
    const calls: string[] = [];
    mock.method(database, "upsertValidator", async () => {
      calls.push("validator");
    });
    mock.method(
      database,
      "upsertBlock",
      async (_chain: number, height: number) => {
        calls.push(`block:${height}`);
      },
    );
    mock.method(
      database,
      "insertSlashEvent",
      async (_chain: number, slash: SlashEvent) => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        calls.push(`event:${slash.blockHeight}`);
      },
    );

    await insertSlashEvents(1, { 11: [event], 10: [event, event] });

    assert.deepStrictEqual(calls, [
      "validator",
      "block:10",
      "event:10",
      "validator",
      "block:10",
      "event:10",
      "validator",
      "block:11",
      "event:11",
    ]);
  });

  it("propagates a failed write to the caller", async () => {
    const failure = new Error("Slash write failed");
    mock.method(database, "upsertValidator", async () => {});
    mock.method(database, "upsertBlock", async () => {});
    mock.method(database, "insertSlashEvent", async () => {
      throw failure;
    });

    await assert.rejects(insertSlashEvents(1, { 10: [event] }), failure);
  });
});

const deferredWrite = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const rpcUrls = ["https://rpc.fixture.test"];
const blockTime = new Date("2026-12-02T00:00:00Z");
const runSequential = () => processChain(1, 10, 12, 100, 10, rpcUrls);

const mockPersistence = () => ({
  validator: mock.method(database, "upsertValidator", async () => {}),
  block: mock.method(database, "upsertBlock", async () => {}),
  event: mock.method(database, "insertSlashEvent", async () => {}),
  timestamps: mock.method(database, "selectNullTimestamps", async () => [
    { id: 1, chain_id: 1, height: 10, time: null },
  ]),
  timestampWrites: mock.method(database, "upsertBlocks", async () => {}),
  checkpoint: mock.method(
    database,
    "updateLatestSynchronizedBlock",
    async () => {},
  ),
});

const assertNoProgress = (writes: ReturnType<typeof mockPersistence>) => {
  assert.strictEqual(writes.timestamps.mock.callCount(), 0);
  assert.strictEqual(writes.timestampWrites.mock.callCount(), 0);
  assert.strictEqual(writes.checkpoint.mock.callCount(), 0);
};

const assertPendingWritesBlockProgress = async (
  run: () => Promise<unknown>,
) => {
  const writes = mockPersistence();
  const validator = deferredWrite();
  const block = deferredWrite();
  const slash = deferredWrite();
  writes.validator.mock.mockImplementation(() => validator.promise);
  writes.block.mock.mockImplementation(() => block.promise);
  writes.event.mock.mockImplementation(() => slash.promise);

  let settled = false;
  const processing = run();
  void processing.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const assertBlocked = () => {
    assert.strictEqual(settled, false);
    assertNoProgress(writes);
  };

  try {
    await nextTurn();
    assert.strictEqual(writes.validator.mock.callCount(), 1);
    assert.strictEqual(writes.block.mock.callCount(), 0);
    assertBlocked();

    validator.resolve();
    await nextTurn();
    assert.strictEqual(writes.block.mock.callCount(), 1);
    assert.strictEqual(writes.event.mock.callCount(), 0);
    assertBlocked();

    block.resolve();
    await nextTurn();
    assert.strictEqual(writes.event.mock.callCount(), 1);
    assertBlocked();

    slash.resolve();
    await processing;
    assert.strictEqual(writes.timestamps.mock.callCount(), 1);
    assert.deepStrictEqual(writes.timestampWrites.mock.calls[0].arguments, [
      [{ chainId: 1, height: 10, time: blockTime }],
    ]);
    const checkpoints = writes.checkpoint.mock.calls;
    assert.ok(checkpoints.length > 0);
    assert.deepStrictEqual(
      checkpoints[checkpoints.length - 1].arguments,
      [1, 12],
    );
  } finally {
    validator.resolve();
    block.resolve();
    slash.resolve();
    await processing.catch(() => {});
    await nextTurn();
  }
};

const assertRejectedWriteBlocksProgress = async (
  run: () => Promise<unknown>,
  stage: "validator" | "block" | "event",
) => {
  const writes = mockPersistence();
  const pending = deferredWrite();
  const failure = new Error(`${stage} write failed`);
  writes[stage].mock.mockImplementation(() => pending.promise);
  const processing = run();
  void processing.catch(() => {});

  try {
    await nextTurn();
    assert.strictEqual(writes[stage].mock.callCount(), 1);
    assertNoProgress(writes);

    pending.reject(failure);
    await assert.rejects(processing, (error) => error === failure);
    assertNoProgress(writes);
  } finally {
    pending.resolve();
    await processing.catch(() => {});
    await nextTurn();
  }
};

describe("persistence checkpoint ordering", () => {
  let processChainWithHeuristic: typeof import("./indexer").processChainWithHeuristic;
  const runHeuristic = () => processChainWithHeuristic(1, 10, 12, rpcUrls);

  before(async () => {
    const originalEnvironment = {
      CHAIN_NAME: process.env.CHAIN_NAME,
      TENDERMINT_RPC_URL: process.env.TENDERMINT_RPC_URL,
    };
    process.env.CHAIN_NAME = "fixture";
    process.env.TENDERMINT_RPC_URL = rpcUrls[0];
    try {
      ({ processChainWithHeuristic } = await import("./indexer"));
    } finally {
      for (const [name, value] of Object.entries(originalEnvironment)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  beforeEach(() => {
    mock.method(console, "log", () => {});
    // Keep decoding, persistence orchestration, and timestamp repair real.
    // Discovery, the RPC client, and database operations use local fixtures.
    const client = {
      blockResults: async (height: number) => ({
        height,
        beginBlockEvents: height === 10 ? [event] : [],
      }),
      block: async () => ({ block: { header: { time: blockTime } } }),
      disconnect: () => {},
    } as unknown as CometClient;
    mock.method(clients, "getTendermintClient", async () => ({
      client,
      url: rpcUrls[0],
    }));
    mock.method(heuristic, "findSlashEventsViaSigningInfo", async () => [
      {
        address: "fixturevalcons1address",
        jailedUntil: new Date("2026-12-02T00:10:00Z"),
        previousJailedUntil: null,
        startHeight: BigInt(10),
        estimatedJailBlock: 10,
        isReJail: false,
      },
    ]);
  });

  afterEach(() => {
    mock.restoreAll();
  });

  describe("sequential mode", () => {
    it("waits for every write before timestamps and checkpoints", async () => {
      await assertPendingWritesBlockProgress(runSequential);
    });

    it("stops before timestamps and checkpoints when a validator write rejects", async () => {
      await assertRejectedWriteBlocksProgress(runSequential, "validator");
    });

    it("stops before timestamps and checkpoints when a block write rejects", async () => {
      await assertRejectedWriteBlocksProgress(runSequential, "block");
    });

    it("stops before timestamps and checkpoints when an event write rejects", async () => {
      await assertRejectedWriteBlocksProgress(runSequential, "event");
    });
  });

  describe("heuristic mode", () => {
    it("waits for every write before timestamps and checkpoints", async () => {
      await assertPendingWritesBlockProgress(runHeuristic);
    });

    it("stops before timestamps and checkpoints when a validator write rejects", async () => {
      await assertRejectedWriteBlocksProgress(runHeuristic, "validator");
    });

    it("stops before timestamps and checkpoints when a block write rejects", async () => {
      await assertRejectedWriteBlocksProgress(runHeuristic, "block");
    });

    it("stops before timestamps and checkpoints when an event write rejects", async () => {
      await assertRejectedWriteBlocksProgress(runHeuristic, "event");
    });
  });
});
