import { randomUUID } from "node:crypto";

import { linkAbortSignals } from "./abort-signal";
import {
  CATCHUP_LIMITS,
  CatchupConfig,
  selectWindow,
  validateExplicitStart,
} from "./catchup-config";
import {
  CatchupDatabaseError,
  ChainWorkState,
  createCatchupDatabase,
  MutationRequests,
  PendingWindow,
  WindowEvidenceValue,
  WindowReceipt,
} from "./catchup-database";
import {
  CatchupDatabaseFactory,
  createCatchupOwner,
  OwnershipLostError,
} from "./catchup-owner";
import {
  CatchupValidationError,
  compareExactTimestamps,
  CompletionPayload,
  COSMOSHUB_NETWORK,
  parseInteger,
  parseTransition,
  parseUuid,
  parseWindowIdentity,
  Transition,
  WindowIdentity,
} from "./catchup-types";
import { RpcError } from "./rpc-errors";
import { createSigningInfoQueries } from "./signing-info-queries";
import {
  discoverSigningInfoWindow,
  SigningStateUnavailableError,
} from "./signing-info-window";
import { retryWithRotation } from "./utils";
import { RestCancelledError } from "./validator-rest";
import {
  createWindowEventQueries,
  prepareHeader,
} from "./window-event-queries";
import {
  BoundaryResolution,
  WindowResourceLimitError,
  wireObject,
} from "./window-events";
import {
  prepareHeuristicWindow,
  prepareSequentialWindow,
} from "./window-preparation";
import { createWorkBudget, WorkBudget, WorkBudgetError } from "./work-budget";

export type CatchupOutcome =
  | "at_target"
  | "completed_windows"
  | "ownership_busy"
  | "budget_exhausted_pending"
  | "interrupted_pending"
  | "ownership_lost"
  | "failed_unresolved"
  | "failed_query"
  | "failed_database";
export interface CatchupResult {
  readonly outcome: CatchupOutcome;
  readonly ownerId: string;
  readonly completedWindows: number;
  readonly cursor: number | null;
  readonly pendingWindowId: string | null;
}
export interface CatchupDependencies {
  readonly database: CatchupDatabaseFactory;
  readonly addressBook: (
    budget: WorkBudget,
  ) => Promise<CompletionPayload["validators"]>;
  readonly head?: typeof readCommittedHead;
  readonly signing?: typeof createSigningInfoQueries;
  readonly events?: typeof createWindowEventQueries;
  readonly discover?: typeof discoverSigningInfoWindow;
}

/** Network, committed status and header/hash identity are checked on one endpoint.
 * The transport validates raw header time before any SDK date normalization. */
export const readCommittedHead = async (
  rpcUrls: string[],
  budget: WorkBudget,
  minRequestIntervalMs: number,
): Promise<MutationRequests["open"]["head"]> => {
  let header: ReturnType<typeof prepareHeader> | undefined;
  const receivedHeader = (): ReturnType<typeof prepareHeader> | undefined =>
    header;
  return retryWithRotation(
    async (client, signal) => {
      budget.check();
      header = undefined;
      const status = await client.status();
      budget.check();
      signal.throwIfAborted();
      const height = parseInteger(
        status.syncInfo.latestBlockHeight,
        "committed head",
      );
      if (
        status.nodeInfo.network !== COSMOSHUB_NETWORK ||
        status.syncInfo.catchingUp
      )
        throw new CatchupValidationError("committed network/status");
      await client.block(height);
      budget.check();
      signal.throwIfAborted();
      const hash = Buffer.from(status.syncInfo.latestBlockHash)
        .toString("hex")
        .toUpperCase();
      const checkedHeader = receivedHeader();
      if (
        !checkedHeader ||
        checkedHeader.height !== height ||
        checkedHeader.hash !== hash ||
        !/^[A-F0-9]{64}$/.test(hash)
      )
        throw new CatchupValidationError("committed head/header identity");
      return { height, networkId: COSMOSHUB_NETWORK, catchingUp: false, hash };
    },
    rpcUrls,
    {
      operation: "status",
      expectedNetwork: COSMOSHUB_NETWORK,
      signal: budget.signal,
      deadlineMs: budget.deadlineMs,
      now: budget.now,
      minRequestIntervalMs,
      maxResponseBytes: 4 * 1024 * 1024,
      validateResponse: (method, value) => {
        if (method === "block") {
          const height = Number(
            wireObject(wireObject(wireObject(value).block).header).height,
          );
          header = prepareHeader(value, height);
        }
      },
    },
  );
};

const windowIdentity = (window: PendingWindow): WindowIdentity =>
  parseWindowIdentity({
    id: window.id,
    networkId: window.networkId,
    baseHeight: window.baseHeight,
    endHeight: window.endHeight,
    mode: window.mode,
    methodVersion: window.methodVersion,
    coverageClass: window.coverageClass,
  });
const validatePending = (state: ChainWorkState, config: CatchupConfig) => {
  const windows = [state.pending, ...state.queued].filter(
    (w): w is PendingWindow => w !== null,
  );
  windows.forEach((w) => {
    windowIdentity(w);
    if (config.targetHeight !== undefined && config.targetHeight < w.endHeight)
      throw new CatchupValidationError(
        "target below durable pending/queued end",
      );
  });
};
const mergeWitnesses = (
  window: WindowIdentity,
  values: readonly Transition[],
): Transition[] => {
  const byKey = new Map<string, Transition>();
  values.forEach((value) => {
    const t = parseTransition(value, window);
    byKey.set(t.key, t);
  });
  if (byKey.size > CATCHUP_LIMITS.lineageWitnesses)
    throw new WindowResourceLimitError();
  return Array.from(byKey.values()).sort((a, b) => a.key.localeCompare(b.key));
};
const precedingBoundary = async (
  database: ReturnType<typeof createCatchupDatabase>,
  receipt: WindowReceipt | null,
  baseHeight: number,
): Promise<BoundaryResolution[]> => {
  if (
    !receipt ||
    receipt.window.endHeight !== baseHeight ||
    receipt.observationCount === 0
  )
    return [];
  const items: WindowEvidenceValue[] = [];
  let key = "";
  for (;;) {
    const page = await database.readWindowEvidence(receipt.window.id, key);
    items.push(...page.items.map(({ value }) => value));
    if (items.length > 3 * CATCHUP_LIMITS.retainedItems)
      throw new WindowResourceLimitError();
    if (page.end) break;
    key = page.nextKey!;
  }
  return items.flatMap((item): BoundaryResolution[] => {
    if (item.kind !== "observation") return [];
    const event = items.find(
      (e) => e.kind === "event" && e.event.key === item.observation.evidenceKey,
    );
    if (!event || event.kind !== "event" || event.event.height !== baseHeight)
      return [];
    const resolution = items.find(
      (r) =>
        r.kind === "resolution" &&
        (r.resolution.kind === "supported_slash"
          ? r.resolution.consumerObservationKeys
          : r.resolution.observationKeys
        ).includes(item.observation.key),
    );
    return resolution?.kind === "resolution"
      ? [
          {
            window: receipt.window,
            resolution: resolution.resolution,
            evidence: event.event,
            observation: item.observation,
            header: event.header,
          },
        ]
      : [];
  });
};

/** Entire-window orchestration. All effects go through fenced protocol mutations;
 * work cancellation and control/release budgets are deliberately separate. */
export const runCatchup = async (options: {
  readonly chainId: number;
  readonly config: CatchupConfig;
  readonly rpcUrls: string[];
  readonly budget: WorkBudget;
  readonly dependencies: CatchupDependencies;
  readonly signal?: AbortSignal;
  readonly ownerId?: string;
  readonly log?: (record: Readonly<Record<string, unknown>>) => void;
}): Promise<CatchupResult> => {
  const { config, budget, dependencies } = options;
  const ownerId = parseUuid(options.ownerId ?? randomUUID(), "attempt owner");
  let state: ChainWorkState | undefined;
  let owner: ReturnType<typeof createCatchupOwner> | undefined;
  let completedWindows = 0;
  let phase = "claim";
  const log = (event: string, fields: Record<string, unknown> = {}) =>
    options.log?.({
      chain: "cosmoshub",
      network: COSMOSHUB_NETWORK,
      ownerId,
      generation: owner?.state.generation ?? state?.generation,
      phase: event,
      ...fields,
    });
  const result = (outcome: CatchupOutcome): CatchupResult => {
    const current = owner?.state ?? state;
    const value = {
      outcome,
      ownerId,
      completedWindows,
      cursor: current?.cursor ?? null,
      pendingWindowId: current?.pending?.id ?? null,
    };
    log("exit", value);
    return value;
  };
  let windowBudget: WorkBudget | undefined;
  let work: WorkBudget | undefined;
  let workSignal: ReturnType<typeof linkAbortSignals> | undefined;
  try {
    budget.check(CATCHUP_LIMITS.controlReserveMs);
    if (options.signal?.aborted) return result("interrupted_pending");
    const claimBudget = budget.child(
      Math.min(CATCHUP_LIMITS.databaseCallMs, Math.floor(budget.remainingMs())),
    );
    try {
      const database = dependencies.database(claimBudget);
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await database.readChainWork(options.chainId);
        state = current.state;
        validateExplicitStart(state.cursor, config.startHeight);
        validatePending(state, config);
        try {
          const grant = await database.mutate("claim", {
            chainId: options.chainId,
            ownerId,
            generation: state.generation,
            operationId: randomUUID(),
            expectedCursor: state.cursor,
            expectedPendingId: state.pending?.id ?? null,
            leaseMs: config.leaseMs,
          });
          owner = createCatchupOwner({
            chainId: options.chainId,
            ownerId,
            grant,
            config,
            budget,
            database: dependencies.database,
            log,
          });
          break;
        } catch (error) {
          if (error instanceof CatchupDatabaseError && error.code === "P1004")
            return result("ownership_busy");
          if (
            !(error instanceof CatchupDatabaseError) ||
            error.code !== "P1002" ||
            attempt === 2
          )
            throw error;
        }
      }
    } finally {
      claimBudget.dispose();
    }
    if (!owner) throw new OwnershipLostError();
    log("claimed");
    let validators: CompletionPayload["validators"] | undefined;
    let head: MutationRequests["open"]["head"] | undefined;
    let target: number | undefined;
    while (true) {
      owner.check();
      if (options.signal?.aborted) return result("interrupted_pending");
      if (!budget.remainingMs(CATCHUP_LIMITS.controlReserveMs))
        return result("budget_exhausted_pending");
      state = owner.state;
      if (
        !state.pending &&
        config.targetHeight !== undefined &&
        state.cursor >= config.targetHeight
      )
        return result(completedWindows ? "completed_windows" : "at_target");
      const windowStartedAtMs = budget.now();
      windowBudget = budget.child(config.windowBudgetMs);
      const workDuration = Math.floor(
        windowBudget.remainingMs(CATCHUP_LIMITS.controlReserveMs),
      );
      if (workDuration <= 0) return result("budget_exhausted_pending");
      workSignal = linkAbortSignals([options.signal, owner.signal]);
      work = createWorkBudget({
        durationMs: workDuration,
        parent: windowBudget,
        signal: workSignal.signal,
      });
      const currentWork = work;
      let witnesses: Transition[] = state.pending
        ? [...state.pending.obligations]
        : [];
      try {
        phase = "prepare";
        if (!validators)
          validators = await dependencies.addressBook(currentWork);
        currentWork.check();
        owner.check();
        if (!state.pending) {
          if (!head) {
            head = await (dependencies.head ?? readCommittedHead)(
              options.rpcUrls,
              currentWork,
              config.rpcMinIntervalMs,
            );
            target = Math.min(head.height, config.targetHeight ?? head.height);
          }
          const selection = selectWindow(
            state.cursor,
            head.height,
            config.mode === "sequential"
              ? config.sequentialMaxHeights
              : config.windowHeights,
            target,
          );
          if (selection.kind === "at_target")
            return result(completedWindows ? "completed_windows" : "at_target");
          const mode = config.mode;
          const window: WindowIdentity = {
            id: randomUUID(),
            networkId: COSMOSHUB_NETWORK,
            ...selection.bounds,
            ...(mode === "heuristic"
              ? ({
                  mode,
                  methodVersion: "cosmoshub-heuristic-v1",
                  coverageClass: "heuristic_non_exhaustive",
                } as const)
              : ({
                  mode,
                  methodVersion: "cosmoshub-sequential-v1",
                  coverageClass: "bounded_event_scan",
                } as const)),
          };
          currentWork.check();
          owner.check();
          phase = "open";
          await owner.mutate(
            "open",
            {
              window,
              windowHeights:
                config.mode === "sequential"
                  ? config.sequentialMaxHeights
                  : config.windowHeights,
              head,
              targetHeight: target,
            },
            windowBudget,
            options.signal,
          );
          currentWork.check();
          owner.check();
          state = owner.state;
        }
        const pending = state.pending!;
        const window = windowIdentity(pending);
        log("window", {
          windowId: window.id,
          baseHeight: window.baseHeight,
          endHeight: window.endHeight,
          method: window.methodVersion,
        });
        const rpc = { minRequestIntervalMs: config.rpcMinIntervalMs };
        const signing = (dependencies.signing ?? createSigningInfoQueries)({
          window,
          fence: { ownerId, generation: owner.state.generation },
          budget: currentWork,
          rpcUrls: options.rpcUrls,
          rpc,
        });
        let events: ReturnType<typeof createWindowEventQueries> | undefined;
        try {
          events = (dependencies.events ?? createWindowEventQueries)({
            window,
            fence: signing.fence,
            budget: currentWork,
            rpcUrls: options.rpcUrls,
            rpc,
          });
          const preceding = await precedingBoundary(
            dependencies.database(currentWork),
            state.latestReceipt,
            window.baseHeight,
          );
          phase = "discovery";
          let preparation;
          if (
            window.mode === "sequential" ||
            window.endHeight - window.baseHeight + 1 <=
              CATCHUP_LIMITS.sequentialHeights
          ) {
            preparation = await prepareSequentialWindow({
              events,
              signing,
              obligations: pending.obligations,
              validators,
              preceding,
              startedAtMs: windowStartedAtMs,
            });
          } else {
            for (const t of pending.obligations) {
              const before = await signing.single(t.validator, t.q - 1);
              const after = await signing.single(t.validator, t.q);
              if (before.kind === "unavailable" || after.kind === "unavailable")
                throw new SigningStateUnavailableError(t.q, t.validator);
              if (
                before.info.startHeight !== after.info.startHeight ||
                compareExactTimestamps(before.info.jailedUntil, t.before) !==
                  0 ||
                compareExactTimestamps(after.info.jailedUntil, t.after) !== 0
              )
                throw new CatchupValidationError("inherited bracket mismatch");
            }
            const discovery = await (
              dependencies.discover ?? discoverSigningInfoWindow
            )(signing, config.maxTransitions, (t) => {
              witnesses = mergeWitnesses(window, [...witnesses, t]);
            });
            witnesses = mergeWitnesses(window, [
              ...witnesses,
              ...(discovery.kind === "admitted"
                ? discovery.transitions
                : discovery.witnesses),
            ]);
            if (discovery.kind === "requires_fallback") {
              currentWork.check();
              owner.check();
              phase = "subdivide";
              await owner.mutate(
                "subdivide",
                {
                  leftId: randomUUID(),
                  rightId: randomUUID(),
                  reason:
                    discovery.reason === "heuristic_density" &&
                    witnesses.length <= 8
                      ? "work_size"
                      : discovery.reason,
                  witnesses,
                },
                windowBudget,
                options.signal,
              );
              continue;
            }
            phase = "verification";
            preparation = await prepareHeuristicWindow({
              events,
              transitions: witnesses,
              endpointSnapshots: discovery.endpointSnapshots,
              signingQueryCount: signing.queryCount(),
              validators,
              preceding,
              startedAtMs: windowStartedAtMs,
            });
          }
          currentWork.check();
          owner.check();
          if (preparation.kind === "unresolved") {
            log("unresolved", {
              windowId: window.id,
              unresolved: preparation.resolutions.filter(
                (r) => r.kind === "unresolved",
              ).length,
              issues: preparation.issues.length,
            });
            return result("failed_unresolved");
          }
          phase = "commit";
          const committed = await owner.mutate(
            "commit",
            { payload: preparation.payload },
            windowBudget,
            options.signal,
          );
          completedWindows++;
          log("receipt", {
            windowId: window.id,
            cursor: committed.state.cursor,
            discovered: preparation.payload.transitions.length,
            canonical: preparation.payload.slashes.length,
            observations: preparation.payload.observations.length,
          });
        } finally {
          signing.dispose();
          events?.dispose();
        }
      } catch (error) {
        if (options.signal?.aborted) return result("interrupted_pending");
        owner.check();
        const controlledStop =
          error instanceof WorkBudgetError &&
          (error.kind === "deadline" || error.kind === "control_reserve");
        const rpcStop =
          error instanceof RpcError &&
          (error.failure.kind === "deadline" ||
            error.failure.kind === "cancelled") &&
          currentWork.remainingMs() === 0;
        const pressure = error instanceof WindowResourceLimitError;
        const restStop =
          error instanceof RestCancelledError &&
          currentWork.remainingMs() === 0;
        const pending = owner.state.pending;
        if (
          (controlledStop || rpcStop || restStop || pressure) &&
          pending &&
          !owner.outcomeUnknown &&
          (pressure || windowBudget.deadlineMs < budget.deadlineMs) &&
          budget.remainingMs(CATCHUP_LIMITS.controlReserveMs) > 0
        ) {
          if (
            pending.endHeight - pending.baseHeight + 1 <=
            CATCHUP_LIMITS.sequentialHeights
          )
            return result(
              pressure ? "failed_unresolved" : "budget_exhausted_pending",
            );
          phase = "subdivide";
          await owner.mutate(
            "subdivide",
            {
              leftId: randomUUID(),
              rightId: randomUUID(),
              reason: pressure ? "work_size" : "window_budget",
              witnesses: mergeWitnesses(windowIdentity(pending), witnesses),
            },
            windowBudget,
            options.signal,
          );
          continue;
        }
        throw error;
      } finally {
        work.dispose();
        workSignal.dispose();
        workSignal = undefined;
        work = undefined;
        windowBudget.dispose();
        windowBudget = undefined;
      }
    }
  } catch (error) {
    log("failure", {
      during: phase,
      code:
        error instanceof CatchupDatabaseError
          ? error.code
          : error instanceof RpcError
          ? error.failure.kind
          : error instanceof CatchupValidationError
          ? "validation"
          : "bounded_failure",
    });
    if (options.signal?.aborted) return result("interrupted_pending");
    if (error instanceof OwnershipLostError || owner?.signal.aborted)
      return result("ownership_lost");
    if (
      error instanceof WorkBudgetError ||
      error instanceof RestCancelledError ||
      (error instanceof RpcError &&
        (error.failure.kind === "deadline" ||
          error.failure.kind === "cancelled"))
    )
      return result("budget_exhausted_pending");
    if (error instanceof CatchupDatabaseError) return result("failed_database");
    return result(
      phase === "commit" ||
        phase === "claim" ||
        phase === "open" ||
        phase === "subdivide"
        ? "failed_database"
        : "failed_query",
    );
  } finally {
    work?.dispose();
    workSignal?.dispose();
    windowBudget?.dispose();
    await owner?.close();
  }
};
