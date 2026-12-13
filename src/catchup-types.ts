import { fromBech32 } from "@cosmjs/encoding";

export const CATCHUP_PROTOCOL_VERSION = 1;
export const CATCHUP_PAYLOAD_VERSION = 1;
export const COSMOSHUB_NETWORK = "cosmoshub-4";
export const MAX_SQL_HEIGHT = 2147483647;
export const MAX_SEQUENTIAL_HEIGHTS = 100;

export class CatchupValidationError extends Error {
  constructor(readonly field: string) {
    super(`Invalid catch-up ${field}`);
    this.name = "CatchupValidationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface ExactTimestamp {
  readonly seconds: string;
  readonly nanos: number;
}

export interface Fence {
  readonly ownerId: string;
  /** Decimal PostgreSQL bigint, never a JS number. */
  readonly generation: string;
}

export type WindowMethod =
  | {
      readonly mode: "heuristic";
      readonly methodVersion: "cosmoshub-heuristic-v1";
      readonly coverageClass: "heuristic_non_exhaustive";
    }
  | {
      readonly mode: "sequential";
      readonly methodVersion: "cosmoshub-sequential-v1";
      readonly coverageClass: "bounded_event_scan";
    };

export interface WindowBounds {
  readonly baseHeight: number;
  readonly endHeight: number;
}

export type WindowIdentity = WindowBounds &
  WindowMethod & {
    readonly id: string;
    readonly networkId: typeof COSMOSHUB_NETWORK;
  };

export type WorkWindow = WindowIdentity & {
  readonly status: "queued" | "pending" | "completed" | "superseded";
  readonly rootWindowId: string;
  readonly parentWindowId: string | null;
};

export interface ChainOwnership extends Fence {
  readonly leaseUntil: ExactTimestamp;
}

export interface Transition {
  readonly key: string;
  readonly validator: string;
  readonly before: ExactTimestamp;
  readonly after: ExactTimestamp;
  readonly beforeQueryHeight: number;
  readonly afterQueryHeight: number;
  /** First state height with the new date; its bracket is [q-1, q]. */
  readonly q: number;
}

export type ResolutionFailure =
  | "missing_evidence"
  | "malformed_evidence"
  | "ambiguous_correlation"
  | "unavailable_signing_state"
  | "unresolved_boundary"
  | "unsupported_history";

export type Resolution =
  | {
      readonly kind: "supported_slash";
      readonly transition: Transition;
      readonly slashKeys: readonly string[];
      readonly consumerObservationKeys: readonly string[];
    }
  | {
      readonly kind: "consumer_downtime_observed";
      readonly transition: Transition;
      readonly observationKeys: readonly string[];
      readonly monetaryEffect: "not_established";
    }
  | {
      readonly kind: "unresolved";
      readonly candidateKey: string;
      readonly reason: ResolutionFailure;
    };

export type AcceptedResolution = Exclude<Resolution, { kind: "unresolved" }>;

/** Semantic completion identity. Ownership/operation IDs and attempt times are
 * transport fields, not part of this immutable result's identity. */
export interface CompletionManifest {
  readonly version: typeof CATCHUP_PAYLOAD_VERSION;
  readonly window: WindowIdentity;
  readonly transitions: readonly Transition[];
  readonly resolutions: readonly AcceptedResolution[];
}

export type EventSection = "begin_block" | "end_block" | "finalize_block";
export type EventPosition =
  | { readonly section: EventSection; readonly eventIndex: number }
  | {
      readonly section: "transaction";
      readonly eventIndex: number;
      readonly transactionIndex: number;
      readonly transactionCode: number;
      readonly messageIndex: string | null;
    };

export interface HeaderEvidence {
  readonly height: number;
  readonly networkId: typeof COSMOSHUB_NETWORK;
  readonly time: ExactTimestamp;
  readonly rfc3339: string;
  /** Stable lower-precision representation for public.blocks.time. */
  readonly normalizedTime: string;
  readonly hash: string | null;
}

export interface EventEvidence {
  readonly key: string;
  readonly height: number;
  readonly position: EventPosition;
  readonly type: string;
  /** Original array order and duplicate attributes must survive. */
  readonly attributes: readonly {
    readonly key: string;
    readonly value: string;
  }[];
  readonly canonicalSlashKey: string | null;
}

export interface CanonicalSlash {
  readonly key: string;
  readonly height: number;
  readonly address: string;
  readonly power: number;
  readonly reason: string;
}

export interface ConsumerDowntimeObservation {
  readonly key: string;
  readonly evidenceKey: string;
  readonly validator: string;
  readonly monetaryEffect: "not_established";
}

export interface SnapshotManifest {
  readonly height: number;
  readonly total: number;
  readonly pages: number;
  readonly digest: string;
}

/** No nested chain IDs: the RPC's outer chain owns every submitted row.
 * Later DB/collector boundaries validate the full provenance/reference graph;
 * parseCompletionManifest validates its accepted-resolution semantic core. */
export interface CompletionPayload extends CompletionManifest {
  readonly validators: readonly {
    readonly valcons: string;
    readonly moniker?: string;
    readonly account?: string;
    readonly valoper?: string;
    readonly consensusPubkey?: string;
  }[];
  readonly headers: readonly HeaderEvidence[];
  readonly checkedBlocks: readonly {
    readonly height: number;
    readonly sources: readonly (EventSection | "transaction")[];
  }[];
  readonly endpointSnapshots: readonly SnapshotManifest[];
  readonly evidence: readonly EventEvidence[];
  readonly slashes: readonly CanonicalSlash[];
  readonly observations: readonly ConsumerDowntimeObservation[];
  /** Shared-boundary appearances may reuse an identical durable bracket from
   * the preceding completed window, without discovering/resolving it twice. */
  readonly boundaryResolutionRefs?: readonly {
    readonly observationKey: string;
    readonly windowId: string;
    readonly transitionKey: string;
  }[];
  readonly metrics: {
    readonly elapsedMs: number;
    readonly queryCount: number;
  };
}

export const parseInteger = (
  value: unknown,
  field: string,
  min = 1,
  max = MAX_SQL_HEIGHT,
): number => {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new CatchupValidationError(field);
  return value;
};

const record = (value: unknown, fields: readonly string[], field: string) => {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    throw new CatchupValidationError(field);
  return value as Record<string, unknown>;
};

const text = (value: unknown, field: string, max = 256): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    throw new CatchupValidationError(field);
  return value;
};

export const parseUuid = (value: unknown, field: string): string => {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  )
    throw new CatchupValidationError(field);
  return value;
};

export const parseGeneration = (value: unknown): string => {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > BigInt("9223372036854775807")
  )
    throw new CatchupValidationError("generation");
  return value;
};

export const parseExactTimestamp = (value: unknown): ExactTimestamp => {
  const timestamp = record(value, ["seconds", "nanos"], "timestamp");
  const seconds = timestamp.seconds;
  // google.protobuf.Timestamp's civil range (years 0001..9999).
  if (
    typeof seconds !== "string" ||
    !/^(0|-?[1-9][0-9]{0,11})$/.test(seconds) ||
    BigInt(seconds) < BigInt("-62135596800") ||
    BigInt(seconds) > BigInt("253402300799")
  )
    throw new CatchupValidationError("timestamp.seconds");
  return {
    seconds,
    nanos: parseInteger(timestamp.nanos, "timestamp.nanos", 0, 999999999),
  };
};

export const compareExactTimestamps = (
  left: ExactTimestamp,
  right: ExactTimestamp,
): -1 | 0 | 1 => {
  const a = parseExactTimestamp(left);
  const b = parseExactTimestamp(right);
  const secondsA = BigInt(a.seconds);
  const secondsB = BigInt(b.seconds);
  if (secondsA !== secondsB) return secondsA < secondsB ? -1 : 1;
  return a.nanos === b.nanos ? 0 : a.nanos < b.nanos ? -1 : 1;
};

export const parseConsensusAddress = (value: unknown): string => {
  const address = text(value, "validator address", 128);
  try {
    const { prefix, data } = fromBech32(address);
    if (
      prefix === "cosmosvalcons" &&
      data.length === 20 &&
      address === address.toLowerCase()
    )
      return address;
  } catch {
    // Keep untrusted RPC data out of error/log messages.
  }
  throw new CatchupValidationError("validator address");
};

export const parseWindowBounds = (value: WindowBounds): WindowBounds => {
  const baseHeight = parseInteger(value.baseHeight, "baseHeight");
  const endHeight = parseInteger(value.endHeight, "endHeight");
  if (endHeight <= baseHeight)
    throw new CatchupValidationError("window advance");
  return { baseHeight, endHeight };
};

export const parseWindowIdentity = (value: unknown): WindowIdentity => {
  const row = record(
    value,
    [
      "id",
      "networkId",
      "baseHeight",
      "endHeight",
      "mode",
      "methodVersion",
      "coverageClass",
    ],
    "window",
  );
  const bounds = parseWindowBounds({
    baseHeight: parseInteger(row.baseHeight, "baseHeight"),
    endHeight: parseInteger(row.endHeight, "endHeight"),
  });
  if (row.networkId !== COSMOSHUB_NETWORK)
    throw new CatchupValidationError("window network");
  const identity = {
    ...bounds,
    id: parseUuid(row.id, "window ID"),
    networkId: COSMOSHUB_NETWORK,
  } as const;
  if (
    row.mode === "heuristic" &&
    row.methodVersion === "cosmoshub-heuristic-v1" &&
    row.coverageClass === "heuristic_non_exhaustive"
  )
    return {
      ...identity,
      mode: row.mode,
      methodVersion: row.methodVersion,
      coverageClass: row.coverageClass,
    };
  if (
    row.mode === "sequential" &&
    row.methodVersion === "cosmoshub-sequential-v1" &&
    row.coverageClass === "bounded_event_scan" &&
    bounds.endHeight - bounds.baseHeight + 1 <= MAX_SEQUENTIAL_HEIGHTS
  )
    return {
      ...identity,
      mode: row.mode,
      methodVersion: row.methodVersion,
      coverageClass: row.coverageClass,
    };
  throw new CatchupValidationError("window method/coverage");
};

export const transitionKey = (transition: Omit<Transition, "key">): string =>
  [
    COSMOSHUB_NETWORK,
    parseConsensusAddress(transition.validator),
    parseInteger(transition.q, "transition height"),
    `${parseExactTimestamp(transition.before).seconds}.${String(
      transition.before.nanos,
    ).padStart(9, "0")}`,
    `${parseExactTimestamp(transition.after).seconds}.${String(
      transition.after.nanos,
    ).padStart(9, "0")}`,
  ].join(":");

export const parseTransition = (
  value: unknown,
  bounds: WindowBounds,
): Transition => {
  const { baseHeight, endHeight } = parseWindowBounds(bounds);
  const row = record(
    value,
    [
      "key",
      "validator",
      "before",
      "after",
      "beforeQueryHeight",
      "afterQueryHeight",
      "q",
    ],
    "transition",
  );
  const transition = {
    validator: parseConsensusAddress(row.validator),
    before: parseExactTimestamp(row.before),
    after: parseExactTimestamp(row.after),
    beforeQueryHeight: parseInteger(
      row.beforeQueryHeight,
      "before query height",
    ),
    afterQueryHeight: parseInteger(row.afterQueryHeight, "after query height"),
    q: parseInteger(row.q, "transition height"),
  };
  if (
    transition.beforeQueryHeight !== transition.q - 1 ||
    transition.afterQueryHeight !== transition.q ||
    transition.beforeQueryHeight < baseHeight ||
    transition.q > endHeight ||
    compareExactTimestamps(transition.before, transition.after) >= 0 ||
    row.key !== transitionKey(transition)
  )
    throw new CatchupValidationError("transition bracket/key");
  return { ...transition, key: row.key as string };
};

const uniqueKeys = (
  value: unknown,
  field: string,
  nonempty = false,
): string[] => {
  if (!Array.isArray(value)) throw new CatchupValidationError(field);
  const keys = value.map((key) => text(key, field));
  if ((nonempty && !keys.length) || new Set(keys).size !== keys.length)
    throw new CatchupValidationError(field);
  return keys;
};

export const parseAcceptedResolution = (
  value: unknown,
  bounds: WindowBounds,
): AcceptedResolution => {
  const row = record(
    value,
    [
      "kind",
      "transition",
      "slashKeys",
      "consumerObservationKeys",
      "observationKeys",
      "monetaryEffect",
    ],
    "resolution",
  );
  const transition = parseTransition(row.transition, bounds);
  if (
    row.kind === "supported_slash" &&
    row.observationKeys === undefined &&
    row.monetaryEffect === undefined
  )
    return {
      kind: row.kind,
      transition,
      slashKeys: uniqueKeys(row.slashKeys, "slash keys", true),
      consumerObservationKeys: uniqueKeys(
        row.consumerObservationKeys,
        "consumer observation keys",
      ),
    };
  if (
    row.kind === "consumer_downtime_observed" &&
    row.monetaryEffect === "not_established" &&
    row.slashKeys === undefined &&
    row.consumerObservationKeys === undefined
  )
    return {
      kind: row.kind,
      transition,
      observationKeys: uniqueKeys(
        row.observationKeys,
        "observation keys",
        true,
      ),
      monetaryEffect: row.monetaryEffect,
    };
  throw new CatchupValidationError("accepted resolution kind");
};

/** Parse untrusted JSON without accepting unresolved or silently dropping fields.
 * Durable inherited obligations and evidence references are also checked in SQL. */
export const parseCompletionManifest = (value: unknown): CompletionManifest => {
  const row = record(
    value,
    ["version", "window", "transitions", "resolutions"],
    "completion manifest",
  );
  if (
    row.version !== CATCHUP_PAYLOAD_VERSION ||
    !Array.isArray(row.transitions) ||
    !Array.isArray(row.resolutions)
  )
    throw new CatchupValidationError("completion manifest version/arrays");
  const window = parseWindowIdentity(row.window);
  const transitions = row.transitions.map((item) =>
    parseTransition(item, window),
  );
  const resolutions = row.resolutions.map((item) =>
    parseAcceptedResolution(item, window),
  );
  const transitionKeys = transitions.map(({ key }) => key);
  const resolutionKeys = resolutions.map(({ transition }) => transition.key);
  if (
    new Set(transitionKeys).size !== transitionKeys.length ||
    new Set(resolutionKeys).size !== resolutionKeys.length ||
    transitionKeys.length !== resolutionKeys.length ||
    transitionKeys.some((key) => !resolutionKeys.includes(key))
  )
    throw new CatchupValidationError("discovered/resolved key equality");
  return { version: CATCHUP_PAYLOAD_VERSION, window, transitions, resolutions };
};

export const parseCanonicalSlash = (value: CanonicalSlash): CanonicalSlash => ({
  key: text(value.key, "slash key"),
  height: parseInteger(value.height, "slash height"),
  address: parseConsensusAddress(value.address),
  power: parseInteger(value.power, "slash power", -2147483648),
  reason: text(value.reason, "slash reason", 64),
});
