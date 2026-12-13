import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { basename, join } from "node:path";
import { mock } from "node:test";

import assert from "assert";

import {
  AcceptedResolution,
  CatchupValidationError,
  compareExactTimestamps,
  CompletionManifest,
  parseAcceptedResolution,
  parseCanonicalSlash,
  parseCompletionManifest,
  parseConsensusAddress,
  parseExactTimestamp,
  parseGeneration,
  parseTransition,
  Transition,
  transitionKey,
  WindowIdentity,
} from "./catchup-types";

const observed = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures/cosmoshub-catchup/observed.json"),
    "utf8",
  ),
);
const synthetic = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures/cosmoshub-catchup/reconstructed.json"),
    "utf8",
  ),
);
const window: WindowIdentity = {
  ...observed.window,
  id: synthetic.windowId,
  networkId: "cosmoshub-4",
  mode: "heuristic",
  methodVersion: "cosmoshub-heuristic-v1",
  coverageClass: "heuristic_non_exhaustive",
};
const bracket = {
  validator: observed.validator as string,
  before: {
    seconds: observed.bracket.before.seconds as string,
    nanos: synthetic.jailDateNanos as number,
  },
  after: {
    seconds: observed.bracket.after.seconds as string,
    nanos: synthetic.jailDateNanos as number,
  },
  beforeQueryHeight: observed.bracket.before.height as number,
  afterQueryHeight: observed.bracket.after.height as number,
  q: observed.bracket.after.height as number,
};
const transition: Transition = { ...bracket, key: transitionKey(bracket) };
const resolution: AcceptedResolution = {
  kind: "consumer_downtime_observed",
  transition,
  observationKeys: ["cosmoshub-4:29813627:transaction:0:7"],
  monetaryEffect: "not_established",
};
const manifest: CompletionManifest = {
  version: 1,
  window,
  transitions: [transition],
  resolutions: [resolution],
};

describe("catch-up exact timestamps and accepted contracts", () => {
  it("retains nanos-only increases and round-trips JSON without bigint coercion", () => {
    const { before, after } = synthetic.nanosOnlyBracket;
    assert.strictEqual(compareExactTimestamps(before, after), -1);
    assert.strictEqual(compareExactTimestamps(after, before), 1);
    assert.strictEqual(compareExactTimestamps(after, after), 0);
    assert.strictEqual(
      compareExactTimestamps(
        { seconds: "1771281766", nanos: 999999999 },
        before,
      ),
      -1,
    );
    assert.deepStrictEqual(
      parseExactTimestamp(JSON.parse(JSON.stringify(after))),
      after,
    );
    assert.deepStrictEqual(
      parseCompletionManifest(JSON.parse(JSON.stringify(manifest))),
      manifest,
    );
  });

  it("validates protobuf civil ranges, decimal seconds and nanos without normalization", () => {
    assert.deepStrictEqual(
      parseExactTimestamp({ seconds: "-62135596800", nanos: 0 }),
      { seconds: "-62135596800", nanos: 0 },
    );
    assert.deepStrictEqual(
      parseExactTimestamp({ seconds: "253402300799", nanos: 999999999 }),
      { seconds: "253402300799", nanos: 999999999 },
    );
    for (const seconds of [
      "",
      "1.5",
      "01",
      "-0",
      "NaN",
      "253402300800",
      "-62135596801",
      1771281767,
      BigInt(1771281767),
    ])
      assert.throws(
        () => parseExactTimestamp({ seconds, nanos: 0 }),
        CatchupValidationError,
      );
    for (const nanos of [-1, 1000000000, 1.5, NaN, "0", undefined])
      assert.throws(
        () => parseExactTimestamp({ seconds: "0", nanos }),
        CatchupValidationError,
      );
  });

  it("keeps fencing generations exact beyond Number.MAX_SAFE_INTEGER", () => {
    assert.strictEqual(parseGeneration("9007199254740993"), "9007199254740993");
    assert.strictEqual(
      parseGeneration("9223372036854775807"),
      "9223372036854775807",
    );
    assert.throws(
      () => parseGeneration(9007199254740992),
      CatchupValidationError,
    );
    assert.throws(
      () => parseGeneration("9223372036854775808"),
      CatchupValidationError,
    );
    assert.throws(() => parseGeneration("-1"), CatchupValidationError);
  });

  it("requires exact consecutive increasing brackets and stable keys", () => {
    assert.deepStrictEqual(parseTransition(transition, window), transition);
    assert.throws(
      () =>
        parseTransition({ ...transition, ...synthetic.invalidBracket }, window),
      /bracket/,
    );
    assert.throws(
      () =>
        parseTransition({ ...transition, after: transition.before }, window),
      /bracket/,
    );
    assert.throws(
      () => parseTransition({ ...transition, key: "other" }, window),
      /key/,
    );
    assert.throws(
      () =>
        parseTransition(transition, {
          baseHeight: transition.q,
          endHeight: window.endHeight,
        }),
      /bracket/,
    );
    const nanosBracket = { ...bracket, ...synthetic.nanosOnlyBracket };
    assert.strictEqual(
      parseTransition(
        { ...nanosBracket, key: transitionKey(nanosBracket) },
        window,
      ).after.nanos,
      2,
    );
  });

  it("rejects unresolved, missing/duplicate resolutions and inconsistent method/network identity", () => {
    assert.throws(
      () =>
        parseCompletionManifest({
          ...manifest,
          resolutions: [
            {
              kind: "unresolved",
              candidateKey: transition.key,
              reason: "missing_evidence",
            },
          ],
        }),
      CatchupValidationError,
    );
    assert.throws(
      () => parseCompletionManifest({ ...manifest, resolutions: [] }),
      /key equality/,
    );
    assert.throws(
      () =>
        parseCompletionManifest({
          ...manifest,
          transitions: [transition, transition],
        }),
      /key equality/,
    );
    assert.throws(
      () =>
        parseCompletionManifest({
          ...manifest,
          resolutions: [resolution, resolution],
        }),
      /key equality/,
    );
    assert.throws(
      () => parseCompletionManifest({ ...manifest, version: 2 }),
      /version/,
    );
    assert.throws(
      () =>
        parseCompletionManifest({
          ...manifest,
          window: { ...window, networkId: "other-1" },
        }),
      /network/,
    );
    assert.throws(
      () =>
        parseCompletionManifest({
          ...manifest,
          window: { ...window, mode: "sequential" },
        }),
      /method/,
    );
    assert.throws(
      () => parseCompletionManifest({ ...manifest, chainId: 99 }),
      /manifest/,
    );
  });

  it("preserves supported slash plus consumer references and forbids invented economic classification", () => {
    const both = {
      kind: "supported_slash",
      transition,
      slashKeys: ["actual-slash"],
      consumerObservationKeys: resolution.observationKeys,
    };
    assert.deepStrictEqual(parseAcceptedResolution(both, window), both);
    assert.throws(
      () => parseAcceptedResolution({ ...both, slashKeys: [] }, window),
      /slash keys/,
    );
    assert.throws(
      () =>
        parseAcceptedResolution(
          { ...resolution, monetaryEffect: "none" },
          window,
        ),
      /kind/,
    );
    assert.throws(
      () =>
        parseAcceptedResolution(
          { ...resolution, power: 0, reason: "INFRACTION_DOWNTIME" },
          window,
        ),
      /resolution/,
    );
  });

  it("validates actual canonical SQL representations and consensus addresses", () => {
    const slash = {
      key: "real-slash",
      height: 29813627,
      address: observed.validator,
      power: 1415,
      reason: "missing_signature",
    };
    assert.deepStrictEqual(parseCanonicalSlash(slash), slash);
    for (const power of [NaN, Infinity, 1.5, 2147483648, -2147483649])
      assert.throws(() => parseCanonicalSlash({ ...slash, power }), /power/);
    assert.throws(
      () => parseCanonicalSlash({ ...slash, reason: "x".repeat(65) }),
      /reason/,
    );
    assert.throws(
      () =>
        parseConsensusAddress(
          observed.validator.replace("cosmosvalcons", "cosmos"),
        ),
      /address/,
    );
    assert.throws(
      () => parseConsensusAddress(observed.validator.slice(0, -1) + "x"),
      /address/,
    );
  });
});

describe("offline Cosmoshub fixture provenance", () => {
  beforeEach(() => {
    const unexpected = () => {
      throw new Error("Unexpected outbound request in offline fixture test");
    };
    mock.method(globalThis, "fetch", unexpected);
    mock.method(http, "request", unexpected);
    mock.method(http, "get", unexpected);
    mock.method(https, "request", unexpected);
    mock.method(https, "get", unexpected);
  });
  afterEach(() => mock.restoreAll());

  it("retains all three source hashes and honest precision/original-position gaps", () => {
    assert.strictEqual(observed.provenance, "observed_summary");
    assert.strictEqual(observed.sources.length, 3);
    assert.ok(
      observed.sources.every((source: { sha256: string }) =>
        /^[a-f0-9]{64}$/.test(source.sha256),
      ),
    );
    assert.strictEqual(observed.bracket.before.nanos, null);
    assert.strictEqual(observed.bracket.after.nanos, null);
    assert.strictEqual(observed.event.originalEventIndex, null);
    assert.strictEqual(observed.header.originalNanos, null);
    assert.strictEqual(observed.header.hash, null);
    assert.strictEqual(observed.header.transactionHash, null);
    assert.ok(
      observed.repeatedValidatorSnapshots.every(
        ({ nanos }: { nanos: unknown }) => nanos === null,
      ),
    );
    assert.strictEqual(observed.discoveryProbe.completedWindow, false);
    assert.strictEqual(
      observed.discoveryProbe.fatalKind,
      "probe_validation_or_budget",
    );
    assert.strictEqual(observed.followupProbe.reusedPriorDiscovery, true);
    assert.strictEqual(observed.followupProbe.discoveryElapsedMs, 0);
    assert.deepStrictEqual(observed.coverageLimitations, {
      fullProtobufSnapshotsRetained: false,
      fullRawBlockResponsesRetained: false,
      allVerificationAndBoundaryTransactionSourcesChecked: false,
      databaseReceipt: null,
    });
    assert.strictEqual(synthetic.provenance, "synthetic_supplement");
    assert.notStrictEqual(synthetic.originalEventIndex, 0);
    assert.ok(
      synthetic.originalEventIndex < observed.event.transactionEventCount,
    );
    assert.deepStrictEqual(
      synthetic.checkedHeights,
      [29810420, 29813625, 29813626, 29813627, 29813628, 29813629, 29820419],
    );
  });

  it("keeps the documented source inventory consistent with fixture metadata", () => {
    const readme = readFileSync(
      join(__dirname, "fixtures/cosmoshub-catchup/README.md"),
      "utf8",
    );
    const rows = readme
      .split("\n")
      .filter((line) => /^\|\s*`cosmoshub-/.test(line))
      .map((line) =>
        line
          .split("|")
          .slice(1, -1)
          .map((cell) => cell.trim().replace(/`/g, "")),
      );
    assert.deepStrictEqual(
      rows,
      observed.sources.map(
        (source: { path: string; collectedAt: string; sha256: string }) => [
          basename(source.path),
          source.collectedAt,
          source.sha256,
        ],
      ),
    );
  });

  it("keeps every reconstructed height and nanos provenance label tied to retained facts", () => {
    const history: {
      fromHeight: number;
      heightProvenance: string;
      nanosProvenance: string;
      nanos: number;
    }[] = synthetic.monotonicHistory;
    assert.deepStrictEqual(
      history.map(({ fromHeight, heightProvenance, nanosProvenance }) => ({
        fromHeight,
        heightProvenance,
        nanosProvenance,
      })),
      [
        {
          fromHeight: observed.window.baseHeight,
          heightProvenance: "observed_baseline",
          nanosProvenance: "synthetic",
        },
        {
          fromHeight: observed.bracket.after.height,
          heightProvenance: "observed_bracket",
          nanosProvenance: "synthetic",
        },
        {
          fromHeight: 29840000,
          heightProvenance: "synthetic",
          nanosProvenance: "synthetic",
        },
        {
          fromHeight: 29880000,
          heightProvenance: "synthetic",
          nanosProvenance: "synthetic",
        },
      ],
    );
    assert.strictEqual(
      observed.bracket.before.height + 1,
      observed.bracket.after.height,
    );
    assert.ok(history.every(({ nanos }) => nanos === synthetic.jailDateNanos));
    // Later reconstructed transitions sit between the preceding and following
    // observations. Their observed dates do not make those heights observed.
    assert.ok(
      history[2].fromHeight > observed.repeatedValidatorSnapshots[1].height,
    );
    assert.ok(
      history[2].fromHeight < observed.repeatedValidatorSnapshots[2].height,
    );
    assert.ok(
      history[3].fromHeight > observed.repeatedValidatorSnapshots[2].height,
    );
    assert.ok(
      history[3].fromHeight < observed.repeatedValidatorSnapshots[3].height,
    );
    assert.strictEqual(synthetic.originalEventIndex, 7);
    assert.strictEqual(synthetic.headerNanos, 623000000);
    assert.strictEqual(observed.header.time, "2026-02-16T22:32:47.623Z");
  });

  it("demonstrates 14 versus 9+6 changed entries without claiming three observed slash events", () => {
    const {
      wholeChangedAddresses: whole,
      firstChangedAddresses: first,
      secondChangedAddresses: second,
    } = observed.comparison;
    assert.deepStrictEqual(
      [whole.length, first.length, second.length],
      [14, 9, 6],
    );
    assert.strictEqual(new Set([...first, ...second]).size, 14);
    assert.deepStrictEqual(
      first.filter((address: string) => second.includes(address)),
      [observed.validator],
    );
    const history: {
      fromHeight: number;
      seconds: string;
      nanos: number;
      heightProvenance: string;
    }[] = synthetic.monotonicHistory;
    assert.deepStrictEqual(
      history.map(({ seconds }) => seconds),
      observed.repeatedValidatorSnapshots.map(
        ({ seconds }: { seconds: string }) => seconds,
      ),
    );
    assert.deepStrictEqual(
      history.slice(2).map(({ heightProvenance }) => heightProvenance),
      ["synthetic", "synthetic"],
    );
    const dates = history.map(({ seconds, nanos }) => ({ seconds, nanos }));
    const increases = history
      .slice(1)
      .filter(
        (_, index) =>
          compareExactTimestamps(dates[index], dates[index + 1]) < 0,
      );
    assert.strictEqual(increases.length, 3);
    assert.strictEqual(
      increases.filter(
        ({ heightProvenance }) => heightProvenance === "observed_bracket",
      ).length,
      1,
    );
    for (const snapshot of observed.repeatedValidatorSnapshots) {
      const entry = history
        .filter(({ fromHeight }) => fromHeight <= snapshot.height)
        .at(-1)!;
      assert.strictEqual(entry.seconds, snapshot.seconds);
    }
    assert.strictEqual(resolution.kind, "consumer_downtime_observed");
    assert.strictEqual(resolution.monetaryEffect, "not_established");
    assert.ok(!("power" in observed.event) && !("reason" in observed.event));
  });
});
