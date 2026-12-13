import { setTimeout as sleep } from "node:timers/promises";

import { CATCHUP_DEFAULTS, CATCHUP_LIMITS } from "./catchup-config";
import {
  CatchupValidationError,
  ExactTimestamp,
  parseExactTimestamp,
  parseInteger,
} from "./catchup-types";

export class WorkBudgetError extends Error {
  constructor(readonly kind: "deadline" | "interrupted" | "control_reserve") {
    super(`Catch-up work stopped: ${kind}`);
    this.name = "WorkBudgetError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface WorkBudget {
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly remainingMs: (reserveMs?: number) => number;
  readonly check: (reserveMs?: number) => void;
  readonly wait: (ms: number, reserveMs?: number) => Promise<void>;
  readonly child: (durationMs: number) => WorkBudget;
  readonly abort: () => void;
  /** Clear timers/listeners and reject late work even on a successful exit. */
  readonly dispose: () => void;
}

interface BudgetOptions {
  readonly durationMs: number;
  /** Capture at process entry; config/startup time is charged to the budget. */
  readonly startedAtMs?: number;
  readonly now?: () => number;
  readonly parent?: WorkBudget;
  readonly signal?: AbortSignal;
}

/** Fixed monotonic deadlines; retries reuse the same budget rather than child().
 * Transport callers must pass signal to their real IO and check after decoding. */
export const createWorkBudget = (options: BudgetOptions): WorkBudget => {
  parseInteger(options.durationMs, "budget duration");
  const now = options.parent?.now ?? options.now ?? (() => performance.now());
  if (options.parent && options.now && options.now !== options.parent.now)
    throw new CatchupValidationError("parent/child clock");
  const current = now();
  const startedAtMs = options.startedAtMs ?? current;
  if (
    !Number.isFinite(current) ||
    !Number.isFinite(startedAtMs) ||
    startedAtMs < 0 ||
    startedAtMs > current
  )
    throw new CatchupValidationError("monotonic budget start");
  const deadlineMs = Math.min(
    startedAtMs + options.durationMs,
    options.parent?.deadlineMs ?? Infinity,
  );
  const controller = new AbortController();
  const parentSignals = [options.parent?.signal, options.signal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    clearTimeout(timer);
    parentSignals.forEach((signal) =>
      signal.removeEventListener("abort", onParentAbort),
    );
  };
  const stop = (error: WorkBudgetError) => {
    if (!controller.signal.aborted) controller.abort(error);
    cleanup();
  };
  const onParentAbort = () => {
    const reason = parentSignals.find((signal) => signal.aborted)?.reason;
    stop(
      reason instanceof WorkBudgetError
        ? reason
        : new WorkBudgetError("interrupted"),
    );
  };
  const remainingMs = (reserveMs = 0) => {
    parseInteger(reserveMs, "budget reserve", 0);
    return controller.signal.aborted
      ? 0
      : Math.max(0, deadlineMs - now() - reserveMs);
  };
  const check = (reserveMs = 0) => {
    if (now() >= deadlineMs) stop(new WorkBudgetError("deadline"));
    controller.signal.throwIfAborted();
    if (remainingMs(reserveMs) <= 0)
      throw new WorkBudgetError("control_reserve");
  };
  parentSignals.forEach((signal) =>
    signal.addEventListener("abort", onParentAbort, { once: true }),
  );
  if (parentSignals.some((signal) => signal.aborted)) onParentAbort();
  else if (deadlineMs <= current) stop(new WorkBudgetError("deadline"));
  else
    timer = setTimeout(
      () => stop(new WorkBudgetError("deadline")),
      Math.ceil(deadlineMs - current),
    );

  const budget: WorkBudget = {
    deadlineMs,
    signal: controller.signal,
    now,
    remainingMs,
    check,
    wait: async (ms, reserveMs = 0) => {
      parseInteger(ms, "wait duration", 0);
      check(reserveMs);
      if (ms >= remainingMs(reserveMs))
        throw new WorkBudgetError("control_reserve");
      try {
        await sleep(ms, undefined, { signal: controller.signal });
      } catch (error) {
        // timers/promises wraps abort reasons; expose our safe typed stop reason.
        controller.signal.throwIfAborted();
        throw error;
      }
      check(reserveMs);
    },
    child: (durationMs) => {
      check();
      return createWorkBudget({ durationMs, parent: budget });
    },
    abort: () => stop(new WorkBudgetError("interrupted")),
    dispose: () => stop(new WorkBudgetError("interrupted")),
  };
  return budget;
};

/** Only a fresh response's server_now belongs here, never an operation receipt's
 * recorded server_now. Keep replayed mutation results separate from this sample. */
export interface DatabaseClockSample {
  readonly serverNow: ExactTimestamp;
  readonly requestStartedAtMs: number;
  readonly responseReceivedAtMs: number;
}

const validateClockSample = (sample: DatabaseClockSample): void => {
  parseExactTimestamp(sample.serverNow);
  if (
    !Number.isFinite(sample.requestStartedAtMs) ||
    !Number.isFinite(sample.responseReceivedAtMs) ||
    sample.requestStartedAtMs < 0 ||
    sample.responseReceivedAtMs < sample.requestStartedAtMs
  )
    throw new CatchupValidationError("database clock sample");
};

const timestampNanos = (timestamp: ExactTimestamp): bigint => {
  const { seconds, nanos } = parseExactTimestamp(timestamp);
  return BigInt(seconds) * BigInt(1000000000) + BigInt(nanos);
};

/** Request-start anchor makes local lease expiry early despite response delay. */
export const conservativeLeaseDeadline = (
  sample: DatabaseClockSample,
  leaseUntil: ExactTimestamp,
  marginMs = CATCHUP_LIMITS.leaseExpiryMarginMs,
  driftMs = CATCHUP_LIMITS.clockDriftMarginMs,
): number => {
  validateClockSample(sample);
  parseInteger(marginMs, "lease expiry margin", 0);
  parseInteger(driftMs, "clock drift margin", 1);
  const leaseMs =
    Number(timestampNanos(leaseUntil) - timestampNanos(sample.serverNow)) /
    1000000;
  // A replayed old lease or an implausibly distant expiry cannot authorize work.
  if (leaseMs < 0 || leaseMs > CATCHUP_DEFAULTS.CATCHUP_LEASE_MS)
    throw new CatchupValidationError("lease clock interval");
  return sample.requestStartedAtMs + Math.floor(leaseMs) - marginMs - driftMs;
};

/** Response-receipt anchor is the opposite bound: SQL not_after must be early,
 * not extended by the request/response transit time. It is JSON-safe and exact. */
export const conservativeSqlNotAfter = (
  sample: DatabaseClockSample,
  localDeadlineMs: number,
  nowMs: number,
  driftMs = CATCHUP_LIMITS.clockDriftMarginMs,
): ExactTimestamp => {
  validateClockSample(sample);
  parseInteger(driftMs, "clock drift margin", 1);
  if (
    !Number.isFinite(localDeadlineMs) ||
    !Number.isFinite(nowMs) ||
    nowMs < sample.responseReceivedAtMs
  )
    throw new CatchupValidationError("SQL clock/deadline");
  if (localDeadlineMs <= nowMs + driftMs) throw new WorkBudgetError("deadline");
  const remainingMs = Math.floor(
    localDeadlineMs - sample.responseReceivedAtMs - driftMs,
  );
  parseInteger(remainingMs, "SQL remaining budget");
  const nanos =
    timestampNanos(sample.serverNow) + BigInt(remainingMs) * BigInt(1000000);
  const billion = BigInt(1000000000);
  // BigInt division truncates toward zero; normalize negative civil timestamps.
  const remainder = ((nanos % billion) + billion) % billion;
  return parseExactTimestamp({
    seconds: ((nanos - remainder) / billion).toString(),
    nanos: Number(remainder),
  });
};
