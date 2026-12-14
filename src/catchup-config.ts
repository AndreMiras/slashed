import {
  CatchupValidationError,
  MAX_SEQUENTIAL_HEIGHTS,
  MAX_SQL_HEIGHT,
  parseInteger,
  parseWindowBounds,
  WindowBounds,
  WindowMethod,
} from "./catchup-types";

export const CATCHUP_DEFAULTS = Object.freeze({
  CATCHUP_WINDOW_HEIGHTS: 10000,
  RPC_MIN_INTERVAL_MS: 1500,
  FETCH_BATCH_SIZE: 1,
  CATCHUP_INVOCATION_BUDGET_MS: 2400000,
  // Sequential scans pace block results, headers, and event-local signing probes.
  CATCHUP_WINDOW_BUDGET_MS: 900000,
  CATCHUP_LEASE_MS: 300000,
  CATCHUP_RENEW_INTERVAL_MS: 60000,
  CATCHUP_MAX_TRANSITIONS: 8,
  CATCHUP_SEQUENTIAL_MAX_HEIGHTS: MAX_SEQUENTIAL_HEIGHTS,
});

/** Hard protocol/resource bounds, distinct from operator tuning. */
export const CATCHUP_LIMITS = Object.freeze({
  signingPageEntries: 100,
  signingPages: 20, // Includes the mandatory empty termination page.
  signingEntries: 1900,
  databaseCallMs: 30000,
  databaseLockMs: 5000,
  controlReserveMs: 30000,
  leaseExpiryMarginMs: 30000,
  clockDriftMarginMs: 1000,
  completionBytes: 2 * 1024 * 1024,
  retainedItems: 1000,
  lineageWitnesses: 1000,
  sequentialHeights: MAX_SEQUENTIAL_HEIGHTS,
});

export type CatchupConfig = Readonly<{
  windowHeights: number;
  rpcMinIntervalMs: number;
  fetchBatchSize: number;
  invocationBudgetMs: number;
  windowBudgetMs: number;
  leaseMs: number;
  renewIntervalMs: number;
  maxTransitions: number;
  sequentialMaxHeights: number;
  mode: WindowMethod["mode"];
  startHeight?: number;
  targetHeight?: number;
}>;

/** Absent is optional; present-but-blank/whitespace/non-decimal is invalid. */
export const parseOptionalPositiveInteger = (
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  min = 1,
  max = MAX_SQL_HEIGHT,
): number | undefined => {
  const raw = env[name];
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) throw new CatchupValidationError(name);
  return parseInteger(Number(raw), name, min, max);
};

/** Pure: no dotenv, process.env reads, network calls or persistence at import. */
export const parseCatchupConfig = (
  env: Readonly<Record<string, string | undefined>>,
): CatchupConfig => {
  const setting = (
    name: keyof typeof CATCHUP_DEFAULTS,
    min = 1,
    max = MAX_SQL_HEIGHT,
  ) =>
    parseOptionalPositiveInteger(env, name, min, max) ?? CATCHUP_DEFAULTS[name];
  if (
    env.USE_HEURISTIC !== undefined &&
    env.USE_HEURISTIC !== "true" &&
    env.USE_HEURISTIC !== "false"
  )
    throw new CatchupValidationError("USE_HEURISTIC");
  const config: CatchupConfig = {
    windowHeights: setting("CATCHUP_WINDOW_HEIGHTS", 2),
    rpcMinIntervalMs: setting("RPC_MIN_INTERVAL_MS"),
    fetchBatchSize: setting("FETCH_BATCH_SIZE", 1, 1),
    invocationBudgetMs: setting("CATCHUP_INVOCATION_BUDGET_MS"),
    windowBudgetMs: setting("CATCHUP_WINDOW_BUDGET_MS"),
    leaseMs: setting("CATCHUP_LEASE_MS", 1, CATCHUP_DEFAULTS.CATCHUP_LEASE_MS),
    renewIntervalMs: setting("CATCHUP_RENEW_INTERVAL_MS"),
    maxTransitions: setting(
      "CATCHUP_MAX_TRANSITIONS",
      1,
      CATCHUP_LIMITS.lineageWitnesses - 1,
    ),
    sequentialMaxHeights: setting(
      "CATCHUP_SEQUENTIAL_MAX_HEIGHTS",
      2,
      CATCHUP_LIMITS.sequentialHeights,
    ),
    mode: env.USE_HEURISTIC === "false" ? "sequential" : "heuristic",
    startHeight: parseOptionalPositiveInteger(env, "START_HEIGHT"),
    targetHeight: parseOptionalPositiveInteger(env, "END_HEIGHT"),
  };
  if (
    config.windowBudgetMs > config.invocationBudgetMs ||
    config.windowBudgetMs <= CATCHUP_LIMITS.controlReserveMs ||
    config.renewIntervalMs +
      CATCHUP_LIMITS.databaseCallMs +
      CATCHUP_LIMITS.leaseExpiryMarginMs +
      CATCHUP_LIMITS.clockDriftMarginMs >=
      config.leaseMs
  )
    throw new CatchupValidationError("lease/renew/work budgets");
  return config;
};

export const validateExplicitStart = (
  cursor: number,
  startHeight?: number,
): void => {
  parseInteger(cursor, "cursor");
  if (
    startHeight !== undefined &&
    parseInteger(startHeight, "START_HEIGHT") !== cursor
  )
    throw new CatchupValidationError(
      "START_HEIGHT must equal authoritative cursor",
    );
};

export type WindowSelection =
  | { readonly kind: "at_target"; readonly targetHeight: number }
  | {
      readonly kind: "window";
      readonly bounds: WindowBounds;
      readonly targetHeight: number;
    };

/** Only for new work after durable pending/queued work has been exhausted.
 * Caller supplies a verified head and retains this invocation's target snapshot. */
export const selectWindow = (
  cursor: number,
  verifiedHead: number,
  heights: number,
  targetCap?: number,
): WindowSelection => {
  parseInteger(cursor, "cursor");
  parseInteger(verifiedHead, "head");
  parseInteger(heights, "window heights", 2);
  if (targetCap !== undefined) {
    parseInteger(targetCap, "target");
    if (cursor >= targetCap)
      return { kind: "at_target", targetHeight: targetCap };
  }
  if (verifiedHead < cursor)
    throw new CatchupValidationError("stale head below cursor");
  const targetHeight = Math.min(verifiedHead, targetCap ?? verifiedHead);
  if (cursor === targetHeight) return { kind: "at_target", targetHeight };
  return {
    kind: "window",
    bounds: {
      baseHeight: cursor,
      endHeight: Math.min(cursor + heights - 1, targetHeight),
    },
    targetHeight,
  };
};

export const subdivideWindow = (
  window: WindowBounds,
): { readonly left: WindowBounds; readonly right: WindowBounds } => {
  const { baseHeight, endHeight } = parseWindowBounds(window);
  if (endHeight - baseHeight + 1 <= CATCHUP_LIMITS.sequentialHeights)
    throw new CatchupValidationError("window too small to subdivide");
  const midpoint = Math.floor((baseHeight + endHeight) / 2);
  return {
    left: { baseHeight, endHeight: midpoint },
    right: { baseHeight: midpoint, endHeight },
  };
};

/** Both bracket probes stay inside the assigned shared-boundary child. */
export const subdivisionSide = (
  window: WindowBounds,
  q: number,
): "left" | "right" => {
  const { left } = subdivideWindow(window);
  parseInteger(q, "transition height");
  if (q <= window.baseHeight || q > window.endHeight)
    throw new CatchupValidationError("transition outside parent");
  return q <= left.endHeight ? "left" : "right";
};
