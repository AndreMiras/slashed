import assert from "assert";

import {
  CATCHUP_DEFAULTS,
  CATCHUP_LIMITS,
  parseCatchupConfig,
  selectWindow,
  subdivideWindow,
  subdivisionSide,
  validateExplicitStart,
} from "./catchup-config";
import {
  CatchupValidationError,
  MAX_SQL_HEIGHT,
  WindowBounds,
} from "./catchup-types";

describe("protected Cosmoshub configuration", () => {
  it("uses accepted defaults independently of process.env and legacy batching", () => {
    assert.deepStrictEqual(
      parseCatchupConfig({ PROCESS_CHAIN_BATCH_SIZE: "100" }),
      {
        windowHeights: 10000,
        rpcMinIntervalMs: 1500,
        fetchBatchSize: 1,
        invocationBudgetMs: 2400000,
        windowBudgetMs: 600000,
        leaseMs: 300000,
        renewIntervalMs: 60000,
        maxTransitions: 8,
        sequentialMaxHeights: 100,
        mode: "heuristic",
        startHeight: undefined,
        targetHeight: undefined,
      },
    );
    assert.strictEqual(Object.keys(CATCHUP_DEFAULTS).length, 9);
    assert.strictEqual(
      parseCatchupConfig({ USE_HEURISTIC: "false" }).mode,
      "sequential",
    );
  });

  it("distinguishes absent from blank/non-decimal/unsafe/out-of-SQL-range heights", () => {
    const invalid = [
      "",
      " ",
      " 12",
      "12 ",
      "1.5",
      "NaN",
      "Infinity",
      "-1",
      "0",
      "+1",
      "0x10",
      "1e3",
      "2147483648",
      "9007199254740992",
    ];
    for (const value of invalid)
      assert.throws(
        () => parseCatchupConfig({ END_HEIGHT: value }),
        CatchupValidationError,
        value,
      );
    assert.strictEqual(
      parseCatchupConfig({ END_HEIGHT: "2147483647" }).targetHeight,
      MAX_SQL_HEIGHT,
    );
    assert.throws(
      () => parseCatchupConfig({ START_HEIGHT: "" }),
      /START_HEIGHT/,
    );
  });

  it("rejects invalid counts, timers and contradictory lease/budget settings", () => {
    const invalidSettings = [
      { CATCHUP_WINDOW_HEIGHTS: "1" },
      { FETCH_BATCH_SIZE: "2" },
      { RPC_MIN_INTERVAL_MS: "0" },
      { CATCHUP_MAX_TRANSITIONS: "1.2" },
      { CATCHUP_SEQUENTIAL_MAX_HEIGHTS: "101" },
      { CATCHUP_INVOCATION_BUDGET_MS: " " },
      { CATCHUP_WINDOW_BUDGET_MS: "2400001" },
      { CATCHUP_WINDOW_BUDGET_MS: "30000" },
      { CATCHUP_LEASE_MS: "300001" },
      { CATCHUP_LEASE_MS: "120000" },
      { CATCHUP_RENEW_INTERVAL_MS: "239000" },
      { CATCHUP_RENEW_INTERVAL_MS: "Infinity" },
      { USE_HEURISTIC: "FALSE" },
    ];
    for (const setting of invalidSettings)
      assert.throws(() => parseCatchupConfig(setting), CatchupValidationError);
    assert.strictEqual(
      parseCatchupConfig({ CATCHUP_LEASE_MS: "180000" }).leaseMs,
      180000,
    );
  });

  it("keeps independent resource limits explicit rather than configurable truncation", () => {
    assert.deepStrictEqual(CATCHUP_LIMITS, {
      signingPageEntries: 100,
      signingPages: 20,
      signingEntries: 1900,
      databaseCallMs: 30000,
      databaseLockMs: 5000,
      controlReserveMs: 30000,
      leaseExpiryMarginMs: 30000,
      clockDriftMarginMs: 1000,
      completionBytes: 2097152,
      retainedItems: 1000,
      lineageWitnesses: 1000,
      sequentialHeights: 100,
    });
  });

  it("allows explicit start only at the authoritative cursor", () => {
    validateExplicitStart(29810420);
    validateExplicitStart(29810420, 29810420);
    assert.throws(
      () => validateExplicitStart(29810420, 29810419),
      /START_HEIGHT/,
    );
    assert.throws(
      () => validateExplicitStart(29810420, 29810421),
      /START_HEIGHT/,
    );
    assert.throws(() => validateExplicitStart(29810420, NaN), /START_HEIGHT/);
  });
});

describe("inclusive catch-up windows", () => {
  it("selects the exact first two windows with shared endpoints and a frozen target", () => {
    const first = selectWindow(29810420, 34302419, 10000);
    assert.deepStrictEqual(first, {
      kind: "window",
      bounds: { baseHeight: 29810420, endHeight: 29820419 },
      targetHeight: 34302419,
    });
    assert.deepStrictEqual(selectWindow(29820419, 34302419, 10000), {
      kind: "window",
      bounds: { baseHeight: 29820419, endHeight: 29830418 },
      targetHeight: 34302419,
    });
  });

  it("clips final windows to head/cap including a one-height advance", () => {
    assert.deepStrictEqual(selectWindow(100, 105, 10000), {
      kind: "window",
      bounds: { baseHeight: 100, endHeight: 105 },
      targetHeight: 105,
    });
    assert.deepStrictEqual(selectWindow(100, 200, 10000, 101), {
      kind: "window",
      bounds: { baseHeight: 100, endHeight: 101 },
      targetHeight: 101,
    });
    assert.deepStrictEqual(
      selectWindow(MAX_SQL_HEIGHT - 1, MAX_SQL_HEIGHT, MAX_SQL_HEIGHT),
      {
        kind: "window",
        bounds: { baseHeight: MAX_SQL_HEIGHT - 1, endHeight: MAX_SQL_HEIGHT },
        targetHeight: MAX_SQL_HEIGHT,
      },
    );
  });

  it("returns at_target without zero-advance windows or regression for C==T/C>T", () => {
    assert.deepStrictEqual(selectWindow(100, 200, 10000, 100), {
      kind: "at_target",
      targetHeight: 100,
    });
    assert.deepStrictEqual(selectWindow(101, 90, 10000, 100), {
      kind: "at_target",
      targetHeight: 100,
    });
    assert.deepStrictEqual(selectWindow(100, 100, 10000), {
      kind: "at_target",
      targetHeight: 100,
    });
    assert.throws(() => selectWindow(100, 99, 10000), /stale head/);
    assert.throws(() => selectWindow(100, 99, 10000, 110), /stale head/);
  });

  it("rejects invalid programmatic bounds instead of relying on env parsing", () => {
    assert.throws(() => selectWindow(0, 100, 2), CatchupValidationError);
    assert.throws(() => selectWindow(10, Infinity, 2), CatchupValidationError);
    assert.throws(() => selectWindow(10, 100, 1), CatchupValidationError);
    assert.throws(() => selectWindow(10, 100, 2, NaN), CatchupValidationError);
  });

  it("subdivides recursively without gaps or zero-advance leaves and partitions brackets", () => {
    const parent = { baseHeight: 29810420, endHeight: 29820419 };
    const split = subdivideWindow(parent);
    assert.deepStrictEqual(split, {
      left: { baseHeight: 29810420, endHeight: 29815419 },
      right: { baseHeight: 29815419, endHeight: 29820419 },
    });
    assert.strictEqual(subdivisionSide(parent, 29815419), "left");
    assert.strictEqual(subdivisionSide(parent, 29815420), "right");
    assert.throws(
      () => subdivisionSide(parent, parent.baseHeight),
      CatchupValidationError,
    );
    const queue = [parent];
    const leaves: WindowBounds[] = [];
    while (queue.length) {
      const current = queue.shift()!;
      assert.ok(current.endHeight > current.baseHeight);
      if (current.endHeight - current.baseHeight + 1 <= 100)
        leaves.push(current);
      else {
        const { left, right } = subdivideWindow(current);
        assert.ok(
          left.endHeight - left.baseHeight <
            current.endHeight - current.baseHeight,
        );
        assert.ok(
          right.endHeight - right.baseHeight <
            current.endHeight - current.baseHeight,
        );
        queue.unshift(left, right);
      }
    }
    assert.strictEqual(leaves[0].baseHeight, parent.baseHeight);
    assert.strictEqual(leaves.at(-1)!.endHeight, parent.endHeight);
    assert.ok(
      leaves.every(
        (leaf, index) =>
          index === 0 || leaves[index - 1].endHeight === leaf.baseHeight,
      ),
    );
    assert.throws(() => subdivideWindow(leaves[0]), /too small/);
    assert.throws(
      () => subdivideWindow({ baseHeight: 100, endHeight: 100 }),
      /advance/,
    );
  });
});
