import { isDeepStrictEqual } from "node:util";

import { CATCHUP_LIMITS } from "./catchup-config";
import {
  AcceptedResolution,
  CanonicalSlash,
  CatchupValidationError,
  ConsumerDowntimeObservation,
  COSMOSHUB_NETWORK,
  EventEvidence,
  EventPosition,
  HeaderEvidence,
  parseAcceptedResolution,
  parseCanonicalSlash,
  parseConsensusAddress,
  parseInteger,
  parseTransition,
  parseWindowIdentity,
  Resolution,
  ResolutionFailure,
  Transition,
  WindowIdentity,
} from "./catchup-types";

export type EventProtocol = "tendermint37" | "comet38" | "comet1";
export interface VerificationIssue {
  readonly candidateKey: string;
  readonly reason: ResolutionFailure;
}
export interface CollectedBlock {
  readonly height: number;
  readonly sources: readonly EventPosition["section"][];
  readonly evidence: readonly EventEvidence[];
  readonly slashes: readonly CanonicalSlash[];
  readonly observations: readonly ConsumerDowntimeObservation[];
  readonly issues: readonly VerificationIssue[];
}

export class WindowResourceLimitError extends Error {
  constructor() {
    super("Catch-up window exceeds bounded payload/work size");
    this.name = "WindowResourceLimitError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export const wireObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CatchupValidationError("event/header envelope");
  return value as Record<string, unknown>;
};
const wireArray = (value: unknown): unknown[] => {
  // Explicit JSON null is the supported RPC encoding for an empty repeated field.
  if (value === null) return [];
  if (!Array.isArray(value))
    throw new CatchupValidationError("event/source array");
  return value;
};
const wireText = (value: unknown, max: number, empty = false): string => {
  if (
    typeof value !== "string" ||
    (!empty && !value.length) ||
    value.length > max
  )
    throw new CatchupValidationError("event attribute/type");
  return value;
};
const unsigned = (value: unknown, zero = false): string => {
  if (
    typeof value !== "string" ||
    !(zero ? /^(0|[1-9][0-9]{0,19})$/ : /^[1-9][0-9]{0,19}$/).test(value)
  )
    throw new CatchupValidationError("provider integer");
  return value;
};
const attribute = (event: EventEvidence, name: string): string => {
  const found = event.attributes.filter(({ key }) => key === name);
  // Even identical duplicate required attributes are not canonical SQL evidence.
  if (found.length !== 1)
    throw new CatchupValidationError("required event attribute");
  return found[0].value;
};

const decodeCanonical = (event: EventEvidence): CanonicalSlash => {
  const address = attribute(event, "address");
  const power = attribute(event, "power");
  if (!/^(0|-?[1-9][0-9]*)$/.test(power))
    throw new CatchupValidationError("slash power");
  return parseCanonicalSlash({
    key: `${COSMOSHUB_NETWORK}:${event.height}:${address}`,
    height: event.height,
    address,
    power: Number(power),
    reason: attribute(event, "reason"),
  });
};
const decodeConsumer = (event: EventEvidence): ConsumerDowntimeObservation => {
  if (
    event.type !== "execute_consumer_chain_slash" ||
    event.position.section !== "transaction" ||
    event.position.transactionCode !== 0 ||
    attribute(event, "module") !== "provider" ||
    attribute(event, "infraction_type") !== "INFRACTION_DOWNTIME"
  )
    throw new CatchupValidationError("consumer downtime evidence");
  const validator = parseConsensusAddress(
    attribute(event, "validator_address"),
  );
  unsigned(attribute(event, "infraction_height"));
  unsigned(attribute(event, "valset_update_id"));
  if (
    unsigned(attribute(event, "msg_index"), true) !==
    event.position.messageIndex
  )
    throw new CatchupValidationError("consumer message position");
  return {
    key: event.key,
    evidenceKey: event.key,
    validator,
    monetaryEffect: "not_established",
  };
};

/** Raw JSON-RPC result, deliberately BEFORE CosmJS supplies empty arrays/code=0.
 * Only explicit null/arrays are empty sources; absent mandatory sources fail. */
export const collectBlockEvents = (
  value: unknown,
  requestedHeight: number,
  protocol: EventProtocol,
): CollectedBlock => {
  parseInteger(requestedHeight, "block-results height");
  const row = wireObject(value);
  if (row.height !== String(requestedHeight))
    throw new CatchupValidationError("block-results height identity");
  const sections =
    protocol === "tendermint37"
      ? (["begin_block", "end_block"] as const)
      : (["finalize_block"] as const);
  const incompatible =
    protocol === "tendermint37"
      ? ["finalize_block"]
      : ["begin_block", "end_block"];
  if (incompatible.some((section) => row[`${section}_events`] !== undefined))
    throw new CatchupValidationError("block-results version/source");
  const evidence: EventEvidence[] = [];
  const slashes = new Map<string, CanonicalSlash>();
  const observations: ConsumerDowntimeObservation[] = [];
  const issues: VerificationIssue[] = [];
  const collect = (
    values: unknown,
    position:
      | Omit<
          Extract<EventPosition, { section: "transaction" }>,
          "eventIndex" | "messageIndex"
        >
      | { section: Exclude<EventPosition["section"], "transaction"> },
  ) => {
    wireArray(values).forEach((value, eventIndex) => {
      const event = wireObject(value);
      const type = wireText(event.type, Infinity);
      const attributes = wireArray(event.attributes).map((value) => {
        const attr = wireObject(value);
        return {
          key: wireText(attr.key, Infinity),
          value: wireText(attr.value, Infinity, true),
        };
      });
      // Unknown slash-like/provider infraction evidence is relevant, not empty.
      if (
        !type.includes("slash") &&
        !attributes.some(({ key }) => key === "infraction_type")
      )
        return;
      if (
        attributes.length > 1000 ||
        evidence.length >= CATCHUP_LIMITS.retainedItems
      )
        throw new WindowResourceLimitError();
      // The transport bounds the whole response. SQL field limits apply only
      // to retained evidence; unrelated IBC payloads can legitimately be larger.
      wireText(type, 256);
      attributes.forEach(({ key, value }) => {
        wireText(key, 256);
        wireText(value, 4096, true);
      });
      const messageValues = attributes.filter(({ key }) => key === "msg_index");
      const messageIndex =
        messageValues.length === 1 &&
        /^(0|[1-9][0-9]{0,19})$/.test(messageValues[0].value)
          ? messageValues[0].value
          : null;
      const originalPosition: EventPosition =
        position.section === "transaction"
          ? { ...position, eventIndex, messageIndex }
          : { ...position, eventIndex };
      const positions =
        position.section === "transaction"
          ? `transaction:${position.transactionIndex}:${eventIndex}`
          : `${position.section}:${eventIndex}`;
      let retained: EventEvidence = {
        key: `${COSMOSHUB_NETWORK}:${requestedHeight}:${positions}`,
        height: requestedHeight,
        position: originalPosition,
        type,
        attributes,
        canonicalSlashKey: null,
      };
      try {
        if (
          position.section === "transaction" &&
          position.transactionCode !== 0
        )
          throw new CatchupValidationError("failed relevant transaction");
        if (type === "slash") {
          const slash = decodeCanonical(retained);
          const existing = slashes.get(slash.key);
          if (existing && JSON.stringify(existing) !== JSON.stringify(slash))
            throw new CatchupValidationError("conflicting canonical slash");
          slashes.set(slash.key, slash);
          retained = { ...retained, canonicalSlashKey: slash.key };
        } else observations.push(decodeConsumer(retained));
      } catch (error) {
        if (!(error instanceof CatchupValidationError)) throw error;
        issues.push({
          candidateKey: retained.key,
          reason: "malformed_evidence",
        });
      }
      evidence.push(retained);
    });
  };
  sections.forEach((section) => collect(row[`${section}_events`], { section }));
  wireArray(row.txs_results).forEach((value, transactionIndex) => {
    const tx = wireObject(value);
    collect(tx.events, {
      section: "transaction",
      transactionIndex,
      transactionCode: parseInteger(tx.code, "transaction code", 0),
    });
  });
  return {
    height: requestedHeight,
    sources: [...sections, "transaction"],
    evidence,
    slashes: Array.from(slashes.values()),
    observations,
    issues,
  };
};

export const verificationHeights = (
  window: WindowIdentity,
  transitions: readonly Transition[],
): number[] => {
  parseWindowIdentity(window);
  const heights = new Set([window.baseHeight, window.endHeight]);
  transitions.forEach((value) => {
    const { q } = parseTransition(value, window);
    for (
      let height = Math.max(window.baseHeight, q - 2);
      height <= Math.min(window.endHeight, q + 2);
      height++
    )
      heights.add(height);
  });
  return Array.from(heights).sort((a, b) => a - b);
};

/** Supplied from an independently read preceding receipt/evidence page. SQL
 * checks the durable reference again. The event identity/attributes must match. */
export interface BoundaryResolution {
  readonly window: WindowIdentity;
  readonly resolution: AcceptedResolution;
  readonly evidence: EventEvidence;
  readonly observation: ConsumerDowntimeObservation;
  readonly header: HeaderEvidence;
}

export const resolveWindowEvents = (
  window: WindowIdentity,
  transitions: readonly Transition[],
  blocks: readonly CollectedBlock[],
  preceding: readonly BoundaryResolution[] = [],
) => {
  const candidates = transitions.map((value) => parseTransition(value, window));
  if (new Set(candidates.map(({ key }) => key)).size !== candidates.length)
    throw new CatchupValidationError("duplicate transitions");
  const evidence = blocks.flatMap((block) => block.evidence);
  const slashes = blocks.flatMap((block) => block.slashes);
  const observations = blocks.flatMap((block) => block.observations);
  const issues: VerificationIssue[] = blocks.flatMap((block) => block.issues);
  const slashLinks = new Map<string, string[]>();
  const observationLinks = new Map<string, string[]>();
  const ambiguous = new Set<string>();
  const boundaryResolutionRefs: {
    observationKey: string;
    windowId: string;
    transitionKey: string;
  }[] = [];
  const matching = (validator: string, height: number) =>
    candidates.filter(
      (t) => t.validator === validator && Math.abs(t.q - height) <= 2,
    );
  const link = (
    matches: readonly Transition[],
    key: string,
    links: Map<string, string[]>,
  ) => {
    if (matches.length > 1) {
      matches.forEach((t) => ambiguous.add(t.key));
      issues.push({ candidateKey: key, reason: "ambiguous_correlation" });
    } else if (matches.length === 1)
      links.set(matches[0].key, [...(links.get(matches[0].key) ?? []), key]);
  };
  slashes.forEach((slash) =>
    link(matching(slash.address, slash.height), slash.key, slashLinks),
  );
  observations.forEach((observation) => {
    const event = evidence.find(({ key }) => key === observation.evidenceKey)!;
    const matches = matching(observation.validator, event.height);
    const previous = preceding.filter((entry) => {
      if (
        event.height !== window.baseHeight ||
        entry.window.endHeight !== window.baseHeight
      )
        return false;
      parseWindowIdentity(entry.window);
      const resolution = parseAcceptedResolution(
        entry.resolution,
        entry.window,
      );
      const t = resolution.transition;
      const keys =
        resolution.kind === "supported_slash"
          ? resolution.consumerObservationKeys
          : resolution.observationKeys;
      return (
        t.validator === observation.validator &&
        Math.abs(t.q - event.height) <= 2 &&
        keys.includes(observation.key) &&
        isDeepStrictEqual(entry.evidence, event) &&
        isDeepStrictEqual(entry.observation, observation)
      );
    });
    if (previous.length && matches.length) {
      matches.forEach((t) => ambiguous.add(t.key));
      issues.push({ candidateKey: event.key, reason: "ambiguous_correlation" });
    } else if (!matches.length && previous.length === 1) {
      boundaryResolutionRefs.push({
        observationKey: observation.key,
        windowId: previous[0].window.id,
        transitionKey: previous[0].resolution.transition.key,
      });
    } else if (!matches.length) {
      issues.push({
        candidateKey: event.key,
        reason: previous.length
          ? "ambiguous_correlation"
          : event.height === window.baseHeight ||
            event.height === window.endHeight
          ? "unresolved_boundary"
          : "missing_evidence",
      });
    } else link(matches, observation.key, observationLinks);
  });
  const resolutions: Resolution[] = candidates.map((transition) => {
    if (ambiguous.has(transition.key))
      return {
        kind: "unresolved",
        candidateKey: transition.key,
        reason: "ambiguous_correlation",
      };
    const slashKeys = slashLinks.get(transition.key) ?? [];
    const observationKeys = observationLinks.get(transition.key) ?? [];
    if (issues.some(({ reason }) => reason === "malformed_evidence"))
      return {
        kind: "unresolved",
        candidateKey: transition.key,
        reason: "malformed_evidence",
      };
    if (slashKeys.length)
      return {
        kind: "supported_slash",
        transition,
        slashKeys,
        consumerObservationKeys: observationKeys,
      };
    if (observationKeys.length)
      return {
        kind: "consumer_downtime_observed",
        transition,
        observationKeys,
        monetaryEffect: "not_established",
      };
    return {
      kind: "unresolved",
      candidateKey: transition.key,
      reason: "missing_evidence",
    };
  });
  return {
    resolutions,
    issues,
    evidence,
    slashes,
    observations,
    boundaryResolutionRefs,
  };
};
