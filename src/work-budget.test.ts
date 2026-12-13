import { mock } from "node:test";

import assert from "assert";

import { CATCHUP_LIMITS } from "./catchup-config";
import { CatchupValidationError } from "./catchup-types";
import {
  conservativeLeaseDeadline,
  conservativeSqlNotAfter,
  createWorkBudget,
  DatabaseClockSample,
  WorkBudgetError,
} from "./work-budget";

describe("shared catch-up work budgets", () => {
  afterEach(() => mock.timers.reset());

  it("charges startup and clips child windows to the original invocation deadline", () => {
    let clock = 2000;
    const invocation = createWorkBudget({
      durationMs: 10000,
      startedAtMs: 0,
      now: () => clock,
    });
    const window = invocation.child(9000);
    try {
      assert.strictEqual(invocation.deadlineMs, 10000);
      assert.strictEqual(window.deadlineMs, 10000);
      clock = 5000;
      assert.strictEqual(window.remainingMs(), 5000);
      assert.strictEqual(window.remainingMs(1000), 4000);
      // Reusing an attempt budget after a failed query does not restart it.
      window.check();
      assert.strictEqual(window.deadlineMs, 10000);
      clock = 10000;
      assert.throws(
        () => window.check(),
        (error: WorkBudgetError) => error.kind === "deadline",
      );
      assert.ok(window.signal.aborted);
      assert.throws(() => invocation.child(9000), WorkBudgetError);
    } finally {
      window.dispose();
      invocation.dispose();
    }
  });

  it("keeps the control reserve inside the window without cancelling control work", async () => {
    let clock = 0;
    const budget = createWorkBudget({ durationMs: 60000, now: () => clock });
    try {
      clock = 30000;
      assert.throws(
        () => budget.check(CATCHUP_LIMITS.controlReserveMs),
        (error: WorkBudgetError) => error.kind === "control_reserve",
      );
      assert.strictEqual(budget.signal.aborted, false);
      budget.check();
      await assert.rejects(budget.wait(30000), WorkBudgetError);
      assert.strictEqual(budget.deadlineMs, 60000);
    } finally {
      budget.dispose();
    }
    assert.throws(
      () => budget.check(),
      WorkBudgetError,
      "late callbacks cannot start work after disposal",
    );
  });

  it("aborts real interruptible waits and child work when the parent is cancelled", async () => {
    const controller = new AbortController();
    const invocation = createWorkBudget({
      durationMs: 60000,
      signal: controller.signal,
    });
    const window = invocation.child(30000);
    try {
      const waiting = assert.rejects(
        window.wait(20000),
        (error: WorkBudgetError) => error.kind === "interrupted",
      );
      controller.abort(new Error("untrusted upstream reason"));
      await waiting;
      assert.strictEqual(invocation.signal.aborted, true);
      assert.strictEqual(window.signal.aborted, true);
      assert.throws(() => window.child(1000), WorkBudgetError);
    } finally {
      window.dispose();
      invocation.dispose();
    }
  });

  it("propagates timer expiry even while no caller is checking the clock", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const budget = createWorkBudget({ durationMs: 50, now: () => 0 });
    const child = budget.child(100);
    mock.timers.tick(50);
    assert.strictEqual(budget.signal.aborted, true);
    assert.strictEqual(child.signal.aborted, true);
    assert.throws(
      () => child.check(),
      (error: WorkBudgetError) => error.kind === "deadline",
    );
    child.dispose();
    budget.dispose();
  });

  it("honors already-aborted signals and rejects invalid time inputs", () => {
    const controller = new AbortController();
    controller.abort();
    const cancelled = createWorkBudget({
      durationMs: 1000,
      signal: controller.signal,
    });
    assert.throws(() => cancelled.check(), WorkBudgetError);
    assert.throws(
      () => createWorkBudget({ durationMs: Infinity }),
      CatchupValidationError,
    );
    assert.throws(
      () =>
        createWorkBudget({ durationMs: 1000, startedAtMs: 2, now: () => 1 }),
      CatchupValidationError,
    );
    cancelled.dispose();
  });
});

describe("conservative database-clock bounds", () => {
  const sample: DatabaseClockSample = {
    serverNow: { seconds: "1771281767", nanos: 0 },
    requestStartedAtMs: 1000,
    responseReceivedAtMs: 6000,
  };

  it("anchors lease expiry to request start but SQL not_after to response receipt", () => {
    assert.strictEqual(
      conservativeLeaseDeadline(sample, { seconds: "1771282067", nanos: 0 }),
      270000,
    );
    const notAfter = conservativeSqlNotAfter(sample, 66000, 7000);
    assert.deepStrictEqual(notAfter, { seconds: "1771281826", nanos: 0 });
    // Using request start for not_after would erroneously grant 5s more SQL time.
    const delayed = { ...sample, responseReceivedAtMs: 11000 };
    assert.deepStrictEqual(conservativeSqlNotAfter(delayed, 66000, 12000), {
      seconds: "1771281821",
      nanos: 0,
    });
    assert.strictEqual(
      conservativeLeaseDeadline(delayed, { seconds: "1771282067", nanos: 0 }),
      270000,
    );
  });

  it("rounds deadlines early, retains nanos and rejects expired or invalid samples", () => {
    const fractional = {
      ...sample,
      serverNow: { seconds: "1771281767", nanos: 999999999 },
    };
    assert.deepStrictEqual(conservativeSqlNotAfter(fractional, 7600.9, 6500), {
      seconds: "1771281768",
      nanos: 599999999,
    });
    assert.throws(
      () => conservativeSqlNotAfter(sample, 7500, 7000),
      WorkBudgetError,
    );
    assert.throws(
      () =>
        conservativeSqlNotAfter(
          { ...sample, responseReceivedAtMs: 500 },
          66000,
          7000,
        ),
      CatchupValidationError,
    );
    assert.throws(
      () =>
        conservativeLeaseDeadline(sample, { seconds: "1771281766", nanos: 0 }),
      /interval/,
    );
    assert.throws(
      () =>
        conservativeLeaseDeadline(sample, { seconds: "1771282068", nanos: 0 }),
      /interval/,
    );
    assert.deepStrictEqual(
      conservativeSqlNotAfter(
        { ...sample, serverNow: { seconds: "-1", nanos: 0 } },
        7600,
        6500,
      ),
      { seconds: "-1", nanos: 600000000 },
    );
  });
});
