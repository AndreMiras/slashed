import { CATCHUP_DEFAULTS, CATCHUP_LIMITS } from "./catchup-config";
import {
  compareExactTimestamps,
  ExactTimestamp,
  parseInteger,
  parseTransition,
  SnapshotManifest,
  Transition,
  transitionKey,
} from "./catchup-types";
import { SigningInfoQueries, SigningState } from "./signing-info-queries";

export interface SigningHistoryAnomaly {
  readonly kind:
    | "new_validator"
    | "missing_at_end"
    | "reset"
    | "decreased_date"
    | "non_monotone"
    | "invalid_bracket"
    | "non_progress";
  readonly validator: string;
  readonly height: number;
}

export interface TransitionSearch {
  readonly validator: string;
  readonly target: ExactTimestamp;
  readonly rightHeight: number;
  readonly q: number;
  readonly iterations: number;
  readonly maxIterations: number;
}

interface DiscoveryAudit {
  readonly endpointSnapshots: readonly SnapshotManifest[];
  readonly searches: readonly TransitionSearch[];
  /** ABCI calls including retries, excluding client status initialization. */
  readonly queryCount: number;
}

export type SigningWindowDiscovery = DiscoveryAudit &
  (
    | { readonly kind: "admitted"; readonly transitions: readonly Transition[] }
    | {
        readonly kind: "requires_fallback";
        readonly action: "subdivide" | "sequential";
        readonly reason: "heuristic_density" | "unsupported_history";
        /** Complete established manifest, including the density-triggering ninth. */
        readonly witnesses: readonly Transition[];
        readonly anomalies: readonly SigningHistoryAnomaly[];
      }
  );

export class SigningStateUnavailableError extends Error {
  constructor(
    readonly height: number,
    readonly validator: string,
  ) {
    super("Required historical signing state is unavailable");
    this.name = "SigningStateUnavailableError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

class HistoryShapeError extends Error {
  constructor(readonly anomaly: SigningHistoryAnomaly) {
    super("Unsupported signing history shape");
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Conditional, non-exhaustive discovery. Same-date updates, validators invisible
 * at both endpoints and unsampled resets remain inherent heuristic limitations.
 * This only admits work for later event/header verification; it grants no credit. */
export const discoverSigningInfoWindow = async (
  queries: SigningInfoQueries,
  maxTransitions: number = CATCHUP_DEFAULTS.CATCHUP_MAX_TRANSITIONS,
  onTransition: (transition: Transition) => void = () => {},
): Promise<SigningWindowDiscovery> => {
  parseInteger(
    maxTransitions,
    "heuristic transition admission",
    1,
    CATCHUP_LIMITS.lineageWitnesses - 1,
  );
  queries.check();
  const { baseHeight, endHeight } = queries.window;
  // Never search for an availability boundary or move the persisted base.
  const start = await queries.snapshot(baseHeight);
  const end = await queries.snapshot(endHeight);
  const endpointSnapshots = [start.manifest, end.manifest];
  const baseline = new Map(start.infos.map((info) => [info.address, info]));
  const ending = new Map(end.infos.map((info) => [info.address, info]));
  const addresses = Array.from(
    new Set([...Array.from(baseline.keys()), ...Array.from(ending.keys())]),
  ).sort();
  const transitions: Transition[] = [];
  const searches: TransitionSearch[] = [];
  const fallback = (
    reason: "heuristic_density" | "unsupported_history",
    anomalies: SigningHistoryAnomaly[] = [],
  ): SigningWindowDiscovery => {
    queries.check();
    return {
      kind: "requires_fallback",
      action:
        endHeight - baseHeight + 1 > CATCHUP_LIMITS.sequentialHeights
          ? "subdivide"
          : "sequential",
      reason,
      witnesses: transitions,
      anomalies,
      endpointSnapshots,
      searches,
      queryCount: queries.queryCount(),
    };
  };
  const anomalies = addresses.flatMap((validator): SigningHistoryAnomaly[] => {
    const before = baseline.get(validator);
    const after = ending.get(validator);
    const kind = !before
      ? "new_validator"
      : !after
      ? "missing_at_end"
      : before.startHeight !== after.startHeight
      ? "reset"
      : compareExactTimestamps(before.jailedUntil, after.jailedUntil) > 0
      ? "decreased_date"
      : undefined;
    return kind ? [{ kind, validator, height: endHeight }] : [];
  });
  if (anomalies.length) return fallback("unsupported_history", anomalies);

  for (const validator of addresses) {
    queries.check();
    const first = baseline.get(validator)!;
    const last = ending.get(validator)!;
    const samples = new Map<number, SigningState>([
      [baseHeight, first],
      [endHeight, last],
    ]);
    const failShape = (
      kind: SigningHistoryAnomaly["kind"],
      height: number,
    ): never => {
      throw new HistoryShapeError({ kind, height, validator });
    };
    const stateAt = async (height: number): Promise<SigningState> => {
      queries.check();
      const cached = samples.get(height);
      if (cached) return cached;
      const result = await queries.single(validator, height);
      // Transport, decode and missing data remain query failures, never fallback.
      if (result.kind === "unavailable")
        throw new SigningStateUnavailableError(height, validator);
      const info = result.info;
      if (info.startHeight !== first.startHeight) failShape("reset", height);
      for (const [sampleHeight, sample] of Array.from(samples)) {
        const order = compareExactTimestamps(
          info.jailedUntil,
          sample.jailedUntil,
        );
        if (
          (sampleHeight < height && order < 0) ||
          (sampleHeight > height && order > 0)
        )
          failShape("non_monotone", height);
      }
      samples.set(height, info);
      return info;
    };
    let right = endHeight;
    let target = last.jailedUntil;
    try {
      while (compareExactTimestamps(target, first.jailedUntil) > 0) {
        queries.check();
        if (right <= baseHeight) failShape("non_progress", right);
        let low = baseHeight + 1;
        let high = right;
        let iterations = 0;
        const maxIterations = Math.ceil(Math.log2(right - baseHeight));
        while (low < high) {
          if (++iterations > maxIterations) failShape("non_progress", high);
          const midpoint = low + Math.floor((high - low) / 2);
          const state = await stateAt(midpoint);
          if (compareExactTimestamps(state.jailedUntil, target) >= 0)
            high = midpoint;
          else low = midpoint + 1;
        }
        const q = low;
        const after = (await stateAt(q)).jailedUntil;
        const before = (await stateAt(q - 1)).jailedUntil;
        if (
          compareExactTimestamps(after, target) !== 0 ||
          compareExactTimestamps(before, target) >= 0
        )
          failShape("invalid_bracket", q);
        const bracket = {
          validator,
          before,
          after,
          beforeQueryHeight: q - 1,
          afterQueryHeight: q,
          q,
        };
        transitions.push(
          parseTransition(
            { ...bracket, key: transitionKey(bracket) },
            queries.window,
          ),
        );
        onTransition(transitions[transitions.length - 1]);
        searches.push({
          validator,
          target,
          rightHeight: right,
          q,
          iterations,
          maxIterations,
        });
        // Stop immediately, retaining every established witness. Never return the
        // first eight as an admitted partial candidate set.
        if (transitions.length > maxTransitions)
          return fallback("heuristic_density");
        if (q - 1 >= right || compareExactTimestamps(before, target) >= 0)
          failShape("non_progress", q);
        right = q - 1;
        target = before;
      }
    } catch (error) {
      if (error instanceof HistoryShapeError)
        return fallback("unsupported_history", [error.anomaly]);
      throw error;
    }
  }
  queries.check();
  return {
    kind: "admitted",
    transitions,
    searches,
    endpointSnapshots,
    queryCount: queries.queryCount(),
  };
};
