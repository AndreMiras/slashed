import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  CompletionPayload,
  COSMOSHUB_NETWORK,
  Transition,
  transitionKey,
  WindowIdentity,
} from "../../src/catchup-types";

export const validator = "cosmosvalcons1xde5ku0a70qnen8s3fctnypg4gj206p8um2u7s";
export const makeWindow = (
  baseHeight = 29810420,
  endHeight = baseHeight + 9999,
): WindowIdentity => ({
  id: randomUUID(),
  networkId: COSMOSHUB_NETWORK,
  baseHeight,
  endHeight,
  ...(endHeight - baseHeight + 1 <= 100
    ? ({
        mode: "sequential",
        methodVersion: "cosmoshub-sequential-v1",
        coverageClass: "bounded_event_scan",
      } as const)
    : ({
        mode: "heuristic",
        methodVersion: "cosmoshub-heuristic-v1",
        coverageClass: "heuristic_non_exhaustive",
      } as const)),
});
export const makeTransition = (q: number): Transition => {
  const t = {
    validator,
    before: { seconds: "1771179621", nanos: 0 },
    after: { seconds: "1771281767", nanos: 0 },
    beforeQueryHeight: q - 1,
    afterQueryHeight: q,
    q,
  };
  return { ...t, key: transitionKey(t) };
};
export const emptyPayload = (
  window: WindowIdentity,
  extraHeights: number[] = [],
): CompletionPayload => {
  const heights =
    window.mode === "sequential"
      ? Array.from(
          { length: window.endHeight - window.baseHeight + 1 },
          (_, i) => window.baseHeight + i,
        )
      : Array.from(
          new Set([window.baseHeight, window.endHeight, ...extraHeights]),
        ).sort((a, b) => a - b);
  return {
    version: 1,
    window,
    transitions: [],
    resolutions: [],
    validators: [],
    slashes: [],
    evidence: [],
    observations: [],
    headers: heights.map((height) => ({
      height,
      networkId: COSMOSHUB_NETWORK,
      time: { seconds: "1771281167", nanos: 623000000 },
      rfc3339: "2026-02-16T22:32:47.623Z",
      normalizedTime: "2026-02-16T22:32:47.623Z",
      hash: null,
    })),
    checkedBlocks: heights.map((height) => ({
      height,
      sources: ["begin_block", "end_block", "transaction"],
    })),
    endpointSnapshots: [window.baseHeight, window.endHeight].map((height) => ({
      height,
      total: 1,
      pages: 2,
      digest: "a".repeat(64),
    })),
    metrics: { elapsedMs: 100, queryCount: heights.length + 4 },
  };
};
/** All envelopes, hashes/positions/nanos and unobserved empties are synthetic. */
export const resolvedPayload = (
  window: WindowIdentity,
  transitions: readonly Transition[],
  consumer = false,
): CompletionPayload => {
  const heights = transitions
    .flatMap(({ q }) => Array.from({ length: 5 }, (_, i) => q - 2 + i))
    .filter((h) => h >= window.baseHeight && h <= window.endHeight);
  const base = emptyPayload(window, heights);
  const evidence = transitions.map((t, i) => {
    const height = t.q;
    const key = `${COSMOSHUB_NETWORK}:${height}:${
      consumer ? "transaction:0:" : "begin_block:"
    }${i + 7}`;
    const canonicalSlashKey = `${COSMOSHUB_NETWORK}:${height}:${t.validator}`;
    return {
      key,
      height,
      position: consumer
        ? {
            section: "transaction" as const,
            transactionIndex: 0,
            transactionCode: 0,
            messageIndex: "1",
            eventIndex: i + 7,
          }
        : { section: "begin_block" as const, eventIndex: i + 7 },
      type: consumer ? "execute_consumer_chain_slash" : "slash",
      attributes: consumer
        ? [
            { key: "module", value: "provider" },
            { key: "validator_address", value: t.validator },
            { key: "infraction_type", value: "INFRACTION_DOWNTIME" },
            { key: "infraction_height", value: "29813401" },
            { key: "valset_update_id", value: "5985621" },
            { key: "msg_index", value: "1" },
          ]
        : [
            { key: "address", value: t.validator },
            { key: "power", value: "1415" },
            { key: "reason", value: "missing_signature" },
          ],
      canonicalSlashKey: consumer ? null : canonicalSlashKey,
    };
  });
  return {
    ...base,
    transitions,
    validators: [{ valcons: validator, moniker: "Synthetic validator" }],
    evidence,
    slashes: consumer
      ? []
      : transitions.map((t) => ({
          key: `${COSMOSHUB_NETWORK}:${t.q}:${t.validator}`,
          height: t.q,
          address: t.validator,
          power: 1415,
          reason: "missing_signature",
        })),
    observations: consumer
      ? evidence.map((e) => ({
          key: e.key,
          evidenceKey: e.key,
          validator,
          monetaryEffect: "not_established" as const,
        }))
      : [],
    resolutions: transitions.map((transition, i) =>
      consumer
        ? {
            kind: "consumer_downtime_observed" as const,
            transition,
            observationKeys: [evidence[i].key],
            monetaryEffect: "not_established" as const,
          }
        : {
            kind: "supported_slash" as const,
            transition,
            slashKeys: [evidence[i].canonicalSlashKey!],
            consumerObservationKeys: [],
          },
    ),
  };
};

export const consumerRegression = (window: WindowIdentity) => {
  const observed = JSON.parse(
    readFileSync(
      resolve(__dirname, "../../src/fixtures/cosmoshub-catchup/observed.json"),
      "utf8",
    ),
  );
  const reconstructed = JSON.parse(
    readFileSync(
      resolve(
        __dirname,
        "../../src/fixtures/cosmoshub-catchup/reconstructed.json",
      ),
      "utf8",
    ),
  );
  const transition = makeTransition(observed.bracket.after.height);
  const payload = resolvedPayload(window, [transition], true);
  if (
    payload.evidence[0].position.eventIndex !== reconstructed.originalEventIndex
  )
    throw new Error("Synthetic event position differs from reviewed fixture");
  return payload;
};
