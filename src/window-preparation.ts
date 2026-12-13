import { isDeepStrictEqual } from "node:util";

import { CATCHUP_LIMITS } from "./catchup-config";
import {
  AcceptedResolution,
  CatchupValidationError,
  compareExactTimestamps,
  CompletionPayload,
  parseCompletionManifest,
  parseConsensusAddress,
  parseInteger,
  parseTransition,
  parseWindowIdentity,
  Resolution,
  SnapshotManifest,
  Transition,
  transitionKey,
} from "./catchup-types";
import { SigningInfoQueries, SigningState } from "./signing-info-queries";
import {
  assertConsistentHeader,
  WindowEventQueries,
} from "./window-event-queries";
import {
  BoundaryResolution,
  CollectedBlock,
  resolveWindowEvents,
  verificationHeights,
  VerificationIssue,
  WindowResourceLimitError,
} from "./window-events";

interface PreparationOptions {
  readonly events: WindowEventQueries;
  readonly validators?: CompletionPayload["validators"];
  readonly preceding?: readonly BoundaryResolution[];
  /** Process/window start, on events.now's monotonic clock. */
  readonly startedAtMs?: number;
}
export type WindowPreparation =
  | { readonly kind: "ready"; readonly payload: CompletionPayload }
  | {
      readonly kind: "unresolved";
      readonly resolutions: readonly Resolution[];
      readonly issues: readonly VerificationIssue[];
      /** Includes rejected relevant failed/malformed evidence; never a payload. */
      readonly evidence: CompletionPayload["evidence"];
    };

const checkSize = (value: unknown) => {
  // Pretty JSON is conservatively larger than PostgreSQL JSONB's spaced text.
  if (
    Buffer.byteLength(JSON.stringify(value, null, 1)) >
    CATCHUP_LIMITS.completionBytes
  )
    throw new WindowResourceLimitError();
};
const checkItems = (...arrays: readonly (readonly unknown[])[]) => {
  if (arrays.some((array) => array.length > CATCHUP_LIMITS.retainedItems))
    throw new WindowResourceLimitError();
};
const collect = async (
  queries: WindowEventQueries,
  heights: readonly number[],
) => {
  const blocks: CollectedBlock[] = [];
  for (const height of heights) {
    queries.check();
    const block = await queries.block(height);
    queries.check();
    if (block.height !== height)
      throw new CatchupValidationError("collected height");
    blocks.push(block);
    checkItems(
      blocks.flatMap((b) => b.evidence),
      blocks.flatMap((b) => [...b.slashes, ...b.observations]),
    );
    checkSize(blocks);
  }
  return blocks;
};

const snapshotManifests = (
  snapshots: readonly SnapshotManifest[],
  base: number,
  end: number,
) => {
  if (
    snapshots.length !== 2 ||
    !snapshots.some((s) => s.height === base) ||
    !snapshots.some((s) => s.height === end)
  )
    throw new CatchupValidationError("endpoint snapshot identities");
  snapshots.forEach((s) => {
    parseInteger(s.total, "snapshot total", 1, CATCHUP_LIMITS.signingEntries);
    parseInteger(s.pages, "snapshot pages", 2, CATCHUP_LIMITS.signingPages);
    if (!/^[a-f0-9]{64}$/.test(s.digest))
      throw new CatchupValidationError("snapshot digest");
  });
  return [...snapshots].sort((a, b) => a.height - b.height);
};

const prepareValidators = (
  provided: CompletionPayload["validators"],
  addresses: readonly string[],
) => {
  const rows = new Map<string, CompletionPayload["validators"][number]>();
  provided.forEach((row) => {
    parseConsensusAddress(row.valcons);
    if (
      rows.has(row.valcons) ||
      Object.entries(row).some(
        ([key, value]) =>
          ![
            "valcons",
            "moniker",
            "account",
            "valoper",
            "consensusPubkey",
          ].includes(key) ||
          typeof value !== "string" ||
          value.length > 128,
      )
    )
      throw new CatchupValidationError("prepared validator metadata");
    rows.set(row.valcons, { ...row });
  });
  addresses.forEach((valcons) => {
    if (!rows.has(valcons)) rows.set(valcons, { valcons });
  });
  return Array.from(rows.values()).sort((a, b) =>
    a.valcons.localeCompare(b.valcons),
  );
};

const finishPreparation = async (
  options: PreparationOptions,
  transitions: readonly Transition[],
  endpointSnapshots: readonly SnapshotManifest[],
  blocks: readonly CollectedBlock[],
  signingQueryCount: number,
  extraIssues: readonly VerificationIssue[] = [],
): Promise<WindowPreparation> => {
  const { events } = options;
  events.check();
  const window = parseWindowIdentity(events.window);
  const collected = resolveWindowEvents(
    window,
    transitions,
    blocks,
    options.preceding,
  );
  const issues = [...extraIssues, ...collected.issues];
  const resolutions = collected.resolutions.map((resolution): Resolution => {
    const key =
      resolution.kind === "unresolved"
        ? resolution.candidateKey
        : resolution.transition.key;
    const issue = extraIssues.find(({ candidateKey }) => candidateKey === key);
    return issue ? { kind: "unresolved", ...issue } : resolution;
  });
  if (issues.length || resolutions.some((r) => r.kind === "unresolved"))
    return {
      kind: "unresolved",
      resolutions,
      issues,
      evidence: collected.evidence,
    };
  const headers: CompletionPayload["headers"][number][] = [];
  for (const block of blocks) {
    events.check();
    const header = await events.header(block.height);
    events.check();
    if (header.height !== block.height || header.networkId !== window.networkId)
      throw new CatchupValidationError("prepared header identity");
    for (const previous of options.preceding ?? []) {
      if (previous.header.height === header.height)
        assertConsistentHeader(header, previous.header);
    }
    headers.push(header);
  }
  const validators = prepareValidators(options.validators ?? [], [
    ...transitions.map((t) => t.validator),
    ...collected.slashes.map((s) => s.address),
    ...collected.observations.map((o) => o.validator),
  ]);
  const startedAtMs = options.startedAtMs ?? events.now();
  const payload: CompletionPayload = {
    version: 1,
    window,
    transitions: [...transitions].sort((a, b) => a.key.localeCompare(b.key)),
    resolutions: (resolutions as AcceptedResolution[]).sort((a, b) =>
      a.transition.key.localeCompare(b.transition.key),
    ),
    validators,
    headers,
    checkedBlocks: blocks.map(({ height, sources }) => ({ height, sources })),
    endpointSnapshots: snapshotManifests(
      endpointSnapshots,
      window.baseHeight,
      window.endHeight,
    ),
    evidence: collected.evidence.sort((a, b) => a.key.localeCompare(b.key)),
    slashes: collected.slashes.sort((a, b) => a.key.localeCompare(b.key)),
    observations: collected.observations.sort((a, b) =>
      a.key.localeCompare(b.key),
    ),
    boundaryResolutionRefs: collected.boundaryResolutionRefs.sort((a, b) =>
      a.observationKey.localeCompare(b.observationKey),
    ),
    metrics: {
      elapsedMs: parseInteger(
        Math.ceil(events.now() - startedAtMs),
        "preparation elapsed",
        0,
      ),
      queryCount: parseInteger(
        events.queryCount() + signingQueryCount,
        "preparation queries",
        0,
      ),
    },
  };
  parseCompletionManifest({
    version: payload.version,
    window,
    transitions: payload.transitions,
    resolutions: payload.resolutions,
  });
  checkItems(
    payload.transitions,
    payload.resolutions,
    validators,
    headers,
    payload.evidence,
    [...payload.slashes, ...payload.observations],
  );
  checkSize(payload);
  events.check();
  return { kind: "ready", payload };
};

export const prepareHeuristicWindow = async (
  options: PreparationOptions & {
    readonly transitions: readonly Transition[];
    readonly endpointSnapshots: readonly SnapshotManifest[];
    readonly signingQueryCount: number;
  },
): Promise<WindowPreparation> => {
  const startedAtMs = options.startedAtMs ?? options.events.now();
  const window = parseWindowIdentity(options.events.window);
  if (window.mode !== "heuristic")
    throw new CatchupValidationError("heuristic preparation mode");
  checkItems(options.transitions);
  snapshotManifests(
    options.endpointSnapshots,
    window.baseHeight,
    window.endHeight,
  );
  const blocks = await collect(
    options.events,
    verificationHeights(window, options.transitions),
  );
  return finishPreparation(
    { ...options, startedAtMs },
    options.transitions,
    options.endpointSnapshots,
    blocks,
    options.signingQueryCount,
  );
};

/** Full event scan, sparse signing-state probes. Endpoint changes are obligations
 * to find evidence, not permission to credit an empty scan. Existing durable
 * witnesses are revalidated at their exact brackets even after resets. */
export const prepareSequentialWindow = async (
  options: PreparationOptions & {
    readonly signing: SigningInfoQueries;
    readonly obligations?: readonly Transition[];
  },
): Promise<WindowPreparation> => {
  const { events, signing } = options;
  const startedAtMs = options.startedAtMs ?? events.now();
  const window = parseWindowIdentity(events.window);
  if (
    window.endHeight - window.baseHeight + 1 >
      CATCHUP_LIMITS.sequentialHeights ||
    !isDeepStrictEqual(signing.window, events.window) ||
    signing.fence.ownerId !== events.fence.ownerId ||
    signing.fence.generation !== events.fence.generation
  )
    throw new CatchupValidationError("sequential window/owner session");
  const start = await signing.snapshot(window.baseHeight);
  const end = await signing.snapshot(window.endHeight);
  const snapshots = snapshotManifests(
    [start.manifest, end.manifest],
    window.baseHeight,
    window.endHeight,
  );
  const heights = Array.from(
    { length: window.endHeight - window.baseHeight + 1 },
    (_, i) => window.baseHeight + i,
  );
  const blocks = await collect(events, heights);
  const transitions = new Map<string, Transition>();
  const issues: VerificationIssue[] = [];
  const cache = new Map<string, SigningState | null>();
  [start, end].forEach((snapshot) =>
    snapshot.infos.forEach((info) =>
      cache.set(`${snapshot.height}:${info.address}`, info),
    ),
  );
  const stateAt = async (
    address: string,
    height: number,
    candidateKey: string,
  ): Promise<SigningState | undefined> => {
    events.check();
    signing.check();
    const key = `${height}:${address}`;
    const cached = cache.get(key);
    if (cache.has(key)) {
      if (!cached)
        issues.push({ candidateKey, reason: "unavailable_signing_state" });
      return cached ?? undefined;
    }
    const result = await signing.single(address, height);
    events.check();
    signing.check();
    if (result.kind === "unavailable") {
      cache.set(key, null);
      issues.push({ candidateKey, reason: "unavailable_signing_state" });
      return undefined;
    }
    if (result.height !== height || result.info.address !== address)
      throw new CatchupValidationError("sequential signing identity");
    cache.set(key, result.info);
    return result.info;
  };
  const retain = (transition: Transition) => {
    transitions.set(transition.key, transition);
    checkItems(Array.from(transitions.values()));
  };
  for (const value of options.obligations ?? []) {
    const t = parseTransition(value, window);
    retain(t);
    const before = await stateAt(t.validator, t.q - 1, t.key);
    const after = await stateAt(t.validator, t.q, t.key);
    if (
      before &&
      after &&
      (before.startHeight !== after.startHeight ||
        compareExactTimestamps(before.jailedUntil, t.before) !== 0 ||
        compareExactTimestamps(after.jailedUntil, t.after) !== 0)
    )
      issues.push({ candidateKey: t.key, reason: "unsupported_history" });
  }
  const relevant = blocks.flatMap((block) => [
    ...block.slashes.map((s) => ({
      validator: s.address,
      height: s.height,
      key: s.key,
    })),
    ...block.observations.map((o) => ({
      validator: o.validator,
      height: block.height,
      key: o.key,
    })),
  ]);
  for (const event of relevant) {
    for (
      let q = Math.max(window.baseHeight + 1, event.height - 2);
      q <= Math.min(window.endHeight, event.height + 2);
      q++
    ) {
      const before = await stateAt(event.validator, q - 1, event.key);
      const after = await stateAt(event.validator, q, event.key);
      if (!before || !after) continue;
      if (before.startHeight !== after.startHeight) {
        issues.push({ candidateKey: event.key, reason: "unsupported_history" });
        continue;
      }
      if (compareExactTimestamps(before.jailedUntil, after.jailedUntil) < 0) {
        const bracket = {
          validator: event.validator,
          before: before.jailedUntil,
          after: after.jailedUntil,
          beforeQueryHeight: q - 1,
          afterQueryHeight: q,
          q,
        };
        retain(
          parseTransition({ ...bracket, key: transitionKey(bracket) }, window),
        );
      }
    }
  }
  const baseline = new Map(start.infos.map((info) => [info.address, info]));
  end.infos.forEach((info) => {
    const before = baseline.get(info.address);
    if (
      before &&
      compareExactTimestamps(before.jailedUntil, info.jailedUntil) < 0 &&
      !Array.from(transitions.values()).some(
        (t) =>
          t.validator === info.address &&
          compareExactTimestamps(t.after, info.jailedUntil) === 0,
      )
    )
      issues.push({
        candidateKey: `${window.networkId}:${info.address}:endpoint`,
        reason: "missing_evidence",
      });
  });
  events.check();
  signing.check();
  return finishPreparation(
    { ...options, startedAtMs },
    Array.from(transitions.values()),
    snapshots,
    blocks,
    signing.queryCount(),
    issues,
  );
};
