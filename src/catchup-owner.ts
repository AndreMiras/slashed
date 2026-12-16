import { randomUUID } from "node:crypto";

import { CATCHUP_LIMITS, CatchupConfig } from "./catchup-config";
import {
  CatchupDatabaseError,
  createCatchupDatabase,
  LeaseGrant,
  MutationRequests,
  MutationResults,
  OperationBase,
  prepareWorkRequest,
  WorkResponse,
} from "./catchup-database";
import {
  conservativeLeaseDeadline,
  createWorkBudget,
  WorkBudget,
  WorkBudgetError,
} from "./work-budget";

export type CatchupDatabase = ReturnType<typeof createCatchupDatabase>;
export type CatchupDatabaseFactory = (budget: WorkBudget) => CatchupDatabase;
export class OwnershipLostError extends Error {
  constructor() {
    super("Catch-up ownership lost");
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const errorDetails = (error: unknown) =>
  error instanceof CatchupDatabaseError
    ? {
        code: error.code,
        status: error.status,
        ...error.request,
        outcomeUnknown: error.outcomeUnknown,
      }
    : {
        code:
          error instanceof WorkBudgetError
            ? error.kind
            : error instanceof OwnershipLostError
            ? "ownership_lost"
            : "bounded_failure",
      };

/** Serializes only short DB controls, independently of paced chain/REST IO.
 * Fresh envelope clocks/current leases authorize work; replay result clocks never do. */
export const createCatchupOwner = (options: {
  readonly chainId: number;
  readonly ownerId: string;
  readonly grant: WorkResponse<LeaseGrant>;
  readonly config: CatchupConfig;
  readonly budget: WorkBudget;
  readonly database: CatchupDatabaseFactory;
  readonly log: (phase: string, fields?: Record<string, unknown>) => void;
}) => {
  let state = options.grant.state;
  let serverNow = options.grant.clock.serverNow;
  const generation = state.generation;
  const lifetime = new AbortController();
  let safeUntil = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let queue = Promise.resolve();
  let closed = false;
  let unknown = false;
  let unknownKind: string | undefined;
  const leaseDetails = (
    response?: WorkResponse<unknown>,
    deadline = safeUntil,
  ) => ({
    chainId: options.chainId,
    ownerId: options.ownerId,
    generation,
    pendingWindowId: state.pending?.id ?? null,
    cursor: state.cursor,
    serverNow: response?.clock.serverNow ?? serverNow,
    leaseUntil: (response?.state ?? state).leaseUntil,
    safeRemainingMs: Math.max(0, Math.floor(deadline - options.budget.now())),
  });
  const lose = (diagnostic?: Record<string, unknown>) => {
    const alreadyLost = lifetime.signal.aborted;
    lifetime.abort();
    clearTimeout(expiry);
    if (diagnostic && !alreadyLost)
      options.log("ownership_lost", { ...leaseDetails(), ...diagnostic });
  };
  const expire = () => lose({ reason: "local_lease_deadline" });
  const check = () => {
    options.budget.check();
    if (lifetime.signal.aborted || options.budget.now() >= safeUntil) {
      expire();
      throw new OwnershipLostError();
    }
  };
  const accept = (response: WorkResponse<unknown>) => {
    if (
      response.state.ownerId !== options.ownerId ||
      response.state.generation !== generation ||
      !response.state.leaseUntil
    ) {
      lose({
        reason: "database_grant_changed",
        ...leaseDetails(response),
        observedOwnerId: response.state.ownerId,
        observedGeneration: response.state.generation,
      });
      throw new OwnershipLostError();
    }
    const deadline = conservativeLeaseDeadline(
      response.clock,
      response.state.leaseUntil,
    );
    if (options.budget.now() >= deadline) {
      lose({
        reason: "local_lease_deadline",
        ...leaseDetails(response, deadline),
      });
      throw new OwnershipLostError();
    }
    state = response.state;
    serverNow = response.clock.serverNow;
    safeUntil = deadline;
    clearTimeout(expiry);
    expiry = setTimeout(
      expire,
      Math.max(1, Math.ceil(safeUntil - options.budget.now())),
    );
  };
  if (!options.grant.actionable) {
    lose({ reason: "claim_not_actionable" });
    throw new OwnershipLostError();
  }
  accept(options.grant);
  const serialized = async <T>(fn: () => Promise<T>): Promise<T> => {
    const preceding = queue;
    let done!: () => void;
    queue = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      await preceding;
      check();
      return await fn();
    } finally {
      done();
    }
  };
  const operationBudget = (scope: WorkBudget) => {
    check();
    scope.check();
    const durationMs = Math.floor(
      Math.min(
        CATCHUP_LIMITS.databaseCallMs,
        scope.remainingMs(),
        safeUntil - options.budget.now(),
      ),
    );
    if (durationMs <= CATCHUP_LIMITS.clockDriftMarginMs)
      throw new WorkBudgetError("control_reserve");
    return createWorkBudget({
      durationMs,
      parent: scope,
      signal: lifetime.signal,
    });
  };
  const mutate = <K extends Exclude<keyof MutationRequests, "claim">>(
    kind: K,
    detail: Omit<MutationRequests[K], keyof OperationBase>,
    scope: WorkBudget,
    signal?: AbortSignal,
  ) =>
    serialized(async () => {
      if (signal?.aborted) throw new WorkBudgetError("interrupted");
      if (unknown)
        throw new CatchupDatabaseError("unknown_outcome", 0, false, true);
      const budget = operationBudget(scope);
      const cancel = () => budget.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const input = prepareWorkRequest(kind, {
          chainId: options.chainId,
          ownerId: options.ownerId,
          generation,
          operationId: randomUUID(),
          expectedCursor: state.cursor,
          expectedPendingId: state.pending?.id ?? null,
          ...detail,
        } as MutationRequests[K]);
        const database = options.database(budget);
        let response: WorkResponse<MutationResults[K]>;
        try {
          response = await database.mutate(kind, input);
        } catch (error) {
          if (
            !(error instanceof CatchupDatabaseError) ||
            !error.outcomeUnknown ||
            budget.remainingMs() <= 1500
          )
            throw error;
          // Reconcile exactly the same frozen identity within the ORIGINAL
          // operation budget, including an unparseable/lost acknowledgment.
          response = await database.mutate(kind, input);
        }
        if (kind === "commit" && !response.actionable) {
          state = response.state;
          lose({ reason: "commit_not_actionable", ...leaseDetails(response) });
        } else if (kind !== "release") accept(response);
        else {
          state = response.state;
          lose();
        }
        options.log(kind, {
          windowId: input.expectedPendingId,
          replayed: response.replayed,
          ...("reason" in detail ? { reason: detail.reason } : {}),
        });
        return response;
      } catch (error) {
        if (error instanceof CatchupDatabaseError && error.outcomeUnknown) {
          unknown = true;
          unknownKind = kind;
        }
        if (error instanceof CatchupDatabaseError && error.code === "P1001")
          lose({ reason: "database_fence_rejected", ...errorDetails(error) });
        throw error;
      } finally {
        signal?.removeEventListener("abort", cancel);
        budget.dispose();
      }
    });
  const renew = async () => {
    if (unknown && unknownKind !== "renew") return;
    try {
      await mutate(
        "renew",
        { leaseMs: options.config.leaseMs },
        options.budget,
      );
    } catch (error) {
      // Renewal is the one uncertain mutation a fresh current-state read can
      // reconcile: it proves the current live grant, not any old operation result.
      const skipReconciliation = lifetime.signal.aborted || closed;
      const failure = errorDetails(error);
      options.log("renew_failed", {
        ...leaseDetails(),
        ...failure,
        reconciliation: skipReconciliation ? "skipped" : "attempted",
      });
      if (skipReconciliation) return;
      let observed: WorkResponse<null> | undefined;
      try {
        await serialized(async () => {
          const budget = operationBudget(options.budget);
          try {
            observed = await options
              .database(budget)
              .readChainWork(options.chainId);
            accept(observed);
            unknown = false;
            options.log("renew_reconciled", leaseDetails());
          } finally {
            budget.dispose();
          }
        });
      } catch (readError) {
        options.log("renew_uncertain", {
          ...leaseDetails(observed),
          ...errorDetails(readError),
        });
      }
      if (
        error instanceof CatchupDatabaseError &&
        !error.transient &&
        !error.outcomeUnknown &&
        error.code !== "P1002"
      )
        lose({ reason: "renew_rejected", ...failure });
    }
  };
  const schedule = () => {
    if (closed || lifetime.signal.aborted) return;
    heartbeat = setTimeout(() => {
      active = renew()
        .catch((error) => {
          lose({ reason: "heartbeat_failed", ...errorDetails(error) });
        })
        .finally(() => {
          active = undefined;
          schedule();
        });
    }, options.config.renewIntervalMs);
  };
  schedule();
  return {
    get state() {
      return state;
    },
    get safeUntil() {
      return safeUntil;
    },
    get outcomeUnknown() {
      return unknown;
    },
    signal: lifetime.signal,
    check,
    mutate,
    close: async () => {
      closed = true;
      clearTimeout(heartbeat);
      await active;
      try {
        if (
          !unknown &&
          !lifetime.signal.aborted &&
          options.budget.remainingMs() > 1500 &&
          safeUntil - options.budget.now() > 1500
        )
          await mutate("release", {}, options.budget);
      } catch {
        options.log("release_pending");
      } finally {
        clearTimeout(expiry);
        lose();
      }
    },
  };
};
