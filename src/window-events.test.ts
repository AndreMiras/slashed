import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";

import { toBech32 } from "@cosmjs/encoding";

import {
  CompletionPayload,
  ExactTimestamp,
  Transition,
  transitionKey,
  WindowIdentity,
} from "./catchup-types";
import { resetRpcPool } from "./clients";
import { RpcError } from "./rpc-errors";
import { resetRpcRequestPacing } from "./rpc-pacing";
import { SigningInfoQueries, SigningStateResult } from "./signing-info-queries";
import {
  createWindowEventQueries,
  prepareHeader,
  WindowEventQueries,
} from "./window-event-queries";
import {
  BoundaryResolution,
  collectBlockEvents,
  EventProtocol,
  resolveWindowEvents,
  verificationHeights,
  WindowResourceLimitError,
} from "./window-events";
import {
  prepareHeuristicWindow,
  prepareSequentialWindow,
  WindowPreparation,
} from "./window-preparation";
import { createWorkBudget } from "./work-budget";

// Every full envelope, original position, nanos supplement and unobserved empty
// source below is synthetic. Only observed.json fields are retained observations.
const observed = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures/cosmoshub-catchup/observed.json"),
    "utf8",
  ),
) as {
  validator: string;
  window: { baseHeight: number; endHeight: number };
  bracket: {
    before: { seconds: string };
    after: { seconds: string; height: number };
  };
  event: {
    type: string;
    attributes: { key: string; value: string }[];
    transactionEventCount: number;
  };
  header: { time: string };
};
const synthetic = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures/cosmoshub-catchup/reconstructed.json"),
    "utf8",
  ),
) as {
  ownerId: string;
  windowId: string;
  originalEventIndex: number;
  checkedHeights: number[];
};
const validator = observed.validator;
const addressAt = (index: number) => {
  const bytes = Buffer.alloc(20);
  bytes.writeUInt32BE(index, 16);
  return toBech32("cosmosvalcons", bytes);
};
const fence = { ownerId: synthetic.ownerId, generation: "1" };
const window: WindowIdentity = {
  id: synthetic.windowId,
  networkId: "cosmoshub-4",
  ...observed.window,
  mode: "heuristic",
  methodVersion: "cosmoshub-heuristic-v1",
  coverageClass: "heuristic_non_exhaustive",
};
const leaf: WindowIdentity = {
  ...window,
  baseHeight: 100,
  endHeight: 119,
  mode: "sequential",
  methodVersion: "cosmoshub-sequential-v1",
  coverageClass: "bounded_event_scan",
};
const makeTransition = (
  q = observed.bracket.after.height,
  address = validator,
  before: ExactTimestamp = {
    seconds: observed.bracket.before.seconds,
    nanos: 0,
  },
  after: ExactTimestamp = { seconds: observed.bracket.after.seconds, nanos: 0 },
): Transition => {
  const bracket = {
    validator: address,
    before,
    after,
    q,
    beforeQueryHeight: q - 1,
    afterQueryHeight: q,
  };
  return { ...bracket, key: transitionKey(bracket) };
};
const slash = (address = validator, power = "1415") => ({
  type: "slash",
  attributes: [
    { key: "address", value: address },
    { key: "power", value: power },
    { key: "reason", value: "missing_signature" },
  ],
});
const consumer = (address = validator) => ({
  type: observed.event.type,
  attributes: observed.event.attributes.map((a) => ({
    ...a,
    value: a.key === "validator_address" ? address : a.value,
  })),
});
const emptyEvent = () => ({
  type: "unrelated",
  attributes: [] as { key: string; value: string }[],
});
const rawBlock = (
  height: number,
  protocol: EventProtocol = "tendermint37",
): {
  height: string;
  txs_results: { code: number; events: ReturnType<typeof consumer>[] }[];
  begin_block_events?: ReturnType<typeof slash>[];
  end_block_events?: ReturnType<typeof slash>[];
  finalize_block_events?: ReturnType<typeof slash>[];
} => ({
  height: String(height),
  txs_results: [] as { code: number; events: ReturnType<typeof consumer>[] }[],
  ...(protocol === "tendermint37"
    ? {
        begin_block_events: [] as ReturnType<typeof slash>[],
        end_block_events: [] as ReturnType<typeof slash>[],
      }
    : { finalize_block_events: [] as ReturnType<typeof slash>[] }),
});
const withConsumer = (height: number, address = validator, code = 0) => {
  const row = rawBlock(height);
  const events = Array.from(
    { length: observed.event.transactionEventCount },
    emptyEvent,
  );
  events[synthetic.originalEventIndex] = consumer(address);
  row.txs_results = [{ code, events }];
  return row;
};
const rawHeader = (height: number, time = observed.header.time) => ({
  block_id: {
    hash: "AB".repeat(32),
    parts: { total: 1, hash: "CD".repeat(32) },
  },
  block: {
    header: {
      height: String(height),
      chain_id: "cosmoshub-4",
      time,
      version: { block: "11", app: "1" },
      last_block_id: {
        hash: "AB".repeat(32),
        parts: { total: 1, hash: "CD".repeat(32) },
      },
      last_commit_hash: "01",
      data_hash: "01",
      validators_hash: "01",
      next_validators_hash: "01",
      consensus_hash: "01",
      app_hash: "01",
      last_results_hash: "01",
      evidence_hash: "01",
      proposer_address: "01",
    },
    data: { txs: [] },
    evidence: { evidence: [] },
    last_commit: {
      height: String(height - 1),
      round: 0,
      signatures: [],
      block_id: {
        hash: "AB".repeat(32),
        parts: { total: 1, hash: "CD".repeat(32) },
      },
    },
  },
});
const manifests = (w: WindowIdentity) =>
  [w.baseHeight, w.endHeight].map((height) => ({
    height,
    total: 1,
    pages: 2,
    digest: "a".repeat(64),
  }));
const ready = (result: WindowPreparation): CompletionPayload => {
  assert.equal(result.kind, "ready", JSON.stringify(result));
  if (result.kind !== "ready") throw new Error("Expected ready preparation");
  return result.payload;
};
// These injected readers isolate pure preparation; transport/codec boundaries are
// exercised separately below and in signing-info-window.test.ts.
const eventReader = (
  w: WindowIdentity = window,
  getBlock: (height: number) => unknown = rawBlock,
) => {
  const blockReads: number[] = [];
  const headerReads: number[] = [];
  const queries: WindowEventQueries = {
    window: w,
    fence,
    check: () => {},
    now: () => 100,
    block: async (height) => {
      blockReads.push(height);
      return collectBlockEvents(getBlock(height), height, "tendermint37");
    },
    header: async (height) => {
      headerReads.push(height);
      return prepareHeader(rawHeader(height), height);
    },
    queryCount: () => blockReads.length + headerReads.length,
    dispose: () => {},
  };
  return { queries, blockReads, headerReads };
};
const prepareHeuristic = (
  events: WindowEventQueries,
  transitions: readonly Transition[] = [],
  preceding: readonly BoundaryResolution[] = [],
) =>
  prepareHeuristicWindow({
    events,
    transitions,
    endpointSnapshots: manifests(events.window),
    signingQueryCount: 0,
    preceding,
  });
const signingReader = (
  w: WindowIdentity,
  addresses: readonly string[],
  state: (height: number, address: string) => SigningStateResult,
) => {
  const reads: { height: number; address: string }[] = [];
  const snapshots: number[] = [];
  const queries: SigningInfoQueries = {
    window: w,
    fence,
    check: () => {},
    dispose: () => {},
    queryCount: () => reads.length + snapshots.length,
    single: async (address, height) => {
      reads.push({ height, address });
      return state(height, address);
    },
    snapshot: async (height) => {
      snapshots.push(height);
      const infos = addresses.flatMap((address) => {
        const result = state(height, address);
        return result.kind === "available" ? [result.info] : [];
      });
      return {
        networkId: w.networkId,
        height,
        infos,
        pageManifest: [],
        manifest: {
          height,
          total: infos.length,
          pages: Math.ceil(infos.length / 100) + 1,
          digest: "a".repeat(64),
        },
      };
    },
  };
  return { queries, reads, snapshots };
};
const state = (
  height: number,
  address: string,
  seconds = "100",
  nanos = 0,
): SigningStateResult => ({
  kind: "available",
  height,
  info: { address, startHeight: "1", jailedUntil: { seconds, nanos } },
});

describe("bounded Cosmoshub event collection and resolution (offline)", () => {
  beforeEach(() => {
    mock.method(globalThis, "fetch", async () => {
      throw new Error("Unexpected outbound request");
    });
  });
  afterEach(() => mock.restoreAll());

  it("retains begin/end/finalize and transaction sources with original positions", () => {
    const row = rawBlock(100);
    row.begin_block_events!.push(emptyEvent(), slash());
    row.end_block_events!.push(slash(addressAt(2)));
    row.txs_results.push({ code: 0, events: [emptyEvent(), consumer()] });
    const result = collectBlockEvents(row, 100, "tendermint37");
    assert.deepEqual(result.sources, [
      "begin_block",
      "end_block",
      "transaction",
    ]);
    assert.deepEqual(
      result.evidence.map((e) => e.position),
      [
        { section: "begin_block", eventIndex: 1 },
        { section: "end_block", eventIndex: 0 },
        {
          section: "transaction",
          transactionIndex: 0,
          transactionCode: 0,
          eventIndex: 1,
          messageIndex: "1",
        },
      ],
    );
    for (const protocol of ["comet38", "comet1"] as const) {
      const modern = rawBlock(100, protocol);
      modern.finalize_block_events!.push(emptyEvent(), slash());
      modern.txs_results.push({ code: 0, events: [slash(addressAt(2))] });
      const collected = collectBlockEvents(modern, 100, protocol);
      assert.deepEqual(collected.sources, ["finalize_block", "transaction"]);
      assert.equal(collected.evidence[0].position.eventIndex, 1);
      assert.equal(collected.slashes.length, 2);
    }
  });

  it("rejects absent sources/transaction codes and wrong heights instead of SDK-empty success", () => {
    assert.throws(() =>
      collectBlockEvents(
        { height: "100", txs_results: [], begin_block_events: [] },
        100,
        "tendermint37",
      ),
    );
    assert.throws(() =>
      collectBlockEvents(
        { height: "100", finalize_block_events: [] },
        100,
        "comet38",
      ),
    );
    assert.throws(() =>
      collectBlockEvents(
        { ...rawBlock(100), txs_results: [{ events: [] }] },
        100,
        "tendermint37",
      ),
    );
    assert.throws(() => collectBlockEvents(rawBlock(101), 100, "tendermint37"));
    assert.throws(() => collectBlockEvents(rawBlock(100), 100, "comet38"));
    assert.throws(() =>
      collectBlockEvents(
        { ...rawBlock(100), begin_block_events: {} },
        100,
        "tendermint37",
      ),
    );
    const explicitNull = collectBlockEvents(
      {
        height: "100",
        begin_block_events: null,
        end_block_events: null,
        txs_results: null,
      },
      100,
      "tendermint37",
    );
    assert.deepEqual(explicitNull.evidence, []);
  });

  it("resolves the observed consumer fixture across the entire check union and serializes provenance", async () => {
    const t = makeTransition();
    const reader = eventReader(window, (height) =>
      height === t.q ? withConsumer(height) : rawBlock(height),
    );
    const payload = ready(
      await prepareHeuristicWindow({
        events: reader.queries,
        transitions: [t],
        endpointSnapshots: manifests(window),
        signingQueryCount: 20,
        validators: [{ valcons: validator, moniker: "Observed validator" }],
      }),
    );
    const serialized: CompletionPayload = JSON.parse(JSON.stringify(payload));
    assert.deepEqual(reader.blockReads, synthetic.checkedHeights);
    assert.deepEqual(reader.headerReads, synthetic.checkedHeights);
    assert.deepEqual(payload.slashes, []);
    assert.equal(payload.resolutions[0].kind, "consumer_downtime_observed");
    assert.deepEqual(serialized.transitions, [t]);
    assert.deepEqual(
      serialized.evidence[0].attributes,
      observed.event.attributes,
    );
    assert.deepEqual(serialized.evidence[0].position, {
      section: "transaction",
      transactionIndex: 0,
      transactionCode: 0,
      eventIndex: synthetic.originalEventIndex,
      messageIndex: "1",
    });
    assert.equal(serialized.observations[0].monetaryEffect, "not_established");
    assert.equal(
      serialized.headers.find((h) => h.height === t.q)!.normalizedTime,
      observed.header.time,
    );
    assert.equal(serialized.metrics.queryCount, 34);
  });

  it("keeps wrong-address, failed and unsupported provider evidence unresolved", async () => {
    const t = makeTransition();
    const wrong = withConsumer(t.q, addressAt(2));
    const failed = withConsumer(t.q, validator, 9);
    const unknownInfraction = withConsumer(t.q);
    unknownInfraction.txs_results[0].events[7].attributes.find(
      (a) => a.key === "infraction_type",
    )!.value = "INFRACTION_DOUBLE_SIGN";
    const unknownModule = withConsumer(t.q);
    unknownModule.txs_results[0].events[7].attributes[0].value = "other";
    const duplicate = withConsumer(t.q);
    duplicate.txs_results[0].events[7].attributes.push({
      key: "validator_address",
      value: addressAt(2),
    });
    for (const input of [
      wrong,
      failed,
      unknownInfraction,
      unknownModule,
      duplicate,
    ]) {
      const reader = eventReader(window, (height) =>
        height === t.q ? input : rawBlock(height),
      );
      const result = await prepareHeuristic(reader.queries, [t]);
      assert.equal(result.kind, "unresolved");
      if (result.kind === "unresolved") {
        assert.equal(result.resolutions[0].kind, "unresolved");
        assert.equal(result.evidence.length, 1);
        if (input === failed)
          assert.equal(
            result.evidence[0].position.section === "transaction" &&
              result.evidence[0].position.transactionCode,
            9,
          );
      }
    }
  });

  it("retains actual canonical fields and a separate consumer observation together", async () => {
    const t = makeTransition();
    const row = withConsumer(t.q);
    row.end_block_events!.push(slash());
    const reader = eventReader(window, (height) =>
      height === t.q ? row : rawBlock(height),
    );
    const payload = ready(await prepareHeuristic(reader.queries, [t]));
    assert.deepEqual(payload.slashes[0], {
      key: `cosmoshub-4:${t.q}:${validator}`,
      height: t.q,
      address: validator,
      power: 1415,
      reason: "missing_signature",
    });
    assert.equal(payload.observations.length, 1);
    assert.equal(payload.resolutions[0].kind, "supported_slash");
    if (payload.resolutions[0].kind === "supported_slash")
      assert.deepEqual(payload.resolutions[0].consumerObservationKeys, [
        payload.observations[0].key,
      ]);
  });

  it("never masks malformed/unidentifiable canonical evidence with a consumer event", () => {
    const t = makeTransition();
    const row = withConsumer(t.q);
    row.begin_block_events!.push({
      type: "slash",
      attributes: [{ key: "jailed", value: validator }],
    });
    const result = resolveWindowEvents(
      window,
      [t],
      [collectBlockEvents(row, t.q, "tendermint37")],
    );
    assert.equal(result.resolutions[0].kind, "unresolved");
    assert.equal(result.issues[0].reason, "malformed_evidence");
  });

  it("rejects duplicate required attributes, integer overflow and conflicting canonical rows", () => {
    const duplicate = slash();
    duplicate.attributes.push({ key: "power", value: "1415" });
    for (const event of [
      duplicate,
      slash(validator, "2147483648"),
      slash(validator, "NaN"),
      slash(validator, "1.5"),
    ]) {
      const row = rawBlock(100);
      row.begin_block_events!.push(event);
      assert.equal(
        collectBlockEvents(row, 100, "tendermint37").issues[0].reason,
        "malformed_evidence",
      );
    }
    const row = rawBlock(100);
    row.begin_block_events!.push(slash(), slash(validator, "1"));
    assert.equal(collectBlockEvents(row, 100, "tendermint37").issues.length, 1);
  });

  it("retains duplicate optional attributes in original array order", () => {
    const event = slash();
    event.attributes.push(
      { key: "extra", value: "a" },
      { key: "extra", value: "b" },
    );
    const row = rawBlock(100);
    row.begin_block_events!.push(event);
    const collected = collectBlockEvents(row, 100, "tendermint37");
    assert.deepEqual(collected.evidence[0].attributes, event.attributes);
    assert.deepEqual(collected.issues, []);
  });

  it("another validator's slash is a direct result and cannot resolve this candidate", () => {
    const t = makeTransition();
    const row = rawBlock(t.q);
    row.begin_block_events!.push(slash(addressAt(2)));
    const result = resolveWindowEvents(
      window,
      [t],
      [collectBlockEvents(row, t.q, "tendermint37")],
    );
    assert.equal(result.resolutions[0].kind, "unresolved");
    assert.equal(result.slashes.length, 1);
  });

  it("does not reuse canonical/provider evidence across overlapping brackets", () => {
    const t = makeTransition();
    const next = makeTransition(t.q + 1, validator, t.after, {
      seconds: "1771282000",
      nanos: 0,
    });
    const row = withConsumer(t.q);
    row.begin_block_events!.push(slash());
    const result = resolveWindowEvents(
      window,
      [t, next],
      [collectBlockEvents(row, t.q, "tendermint37")],
    );
    assert.ok(
      result.resolutions.every(
        (r) => r.kind === "unresolved" && r.reason === "ambiguous_correlation",
      ),
    );
  });

  it("clamps endpoint neighborhoods, deduplicates shared reads and resolves delayed state visibility", async () => {
    const t = makeTransition(window.baseHeight + 1);
    const other = makeTransition(window.endHeight, addressAt(2));
    const shared = makeTransition(t.q, addressAt(3));
    const reader = eventReader(window, (height) => {
      if (height === window.baseHeight) return withConsumer(height);
      const row = rawBlock(height);
      if (height === t.q) row.begin_block_events!.push(slash(shared.validator));
      if (height === window.endHeight)
        row.end_block_events!.push(slash(other.validator));
      return row;
    });
    const payload = ready(
      await prepareHeuristic(reader.queries, [t, other, shared]),
    );
    assert.deepEqual(reader.blockReads, [
      window.baseHeight,
      window.baseHeight + 1,
      window.baseHeight + 2,
      window.baseHeight + 3,
      window.endHeight - 2,
      window.endHeight - 1,
      window.endHeight,
    ]);
    assert.equal(payload.resolutions.length, 3);
    assert.deepEqual(
      verificationHeights(window, [t, t]),
      verificationHeights(window, [t]),
    );
  });

  it("checks empty-candidate boundaries and retains direct boundary slashes", async () => {
    const reader = eventReader(window, (height) => {
      const row = rawBlock(height);
      row.end_block_events!.push(slash());
      return row;
    });
    const payload = ready(await prepareHeuristic(reader.queries));
    assert.deepEqual(reader.blockReads, [window.baseHeight, window.endHeight]);
    assert.deepEqual(reader.headerReads, reader.blockReads);
    assert.equal(payload.slashes.length, 2);
    assert.deepEqual(payload.resolutions, []);
  });

  it("requires an identical durable preceding bracket for an unbracketed shared-boundary consumer", async () => {
    const base = window.baseHeight;
    const event = collectBlockEvents(withConsumer(base), base, "tendermint37");
    const previousWindow: WindowIdentity = {
      ...window,
      id: "33333333-3333-4333-8333-333333333333",
      baseHeight: base - 9999,
      endHeight: base,
    };
    const t = makeTransition(base);
    const previous = resolveWindowEvents(previousWindow, [t], [event]);
    const resolution = previous.resolutions[0];
    assert.notEqual(resolution.kind, "unresolved");
    if (resolution.kind === "unresolved")
      throw new Error("Expected durable resolution");
    const preceding: BoundaryResolution = {
      window: previousWindow,
      resolution,
      evidence: event.evidence[0],
      observation: event.observations[0],
      header: prepareHeader(rawHeader(base), base),
    };
    const run = (references: readonly BoundaryResolution[]) =>
      prepareHeuristic(
        eventReader(window, (h) => (h === base ? withConsumer(h) : rawBlock(h)))
          .queries,
        [],
        references,
      );
    const missing = await run([]);
    assert.equal(missing.kind, "unresolved");
    if (missing.kind === "unresolved")
      assert.equal(missing.issues[0].reason, "unresolved_boundary");
    const payload = ready(await run([preceding]));
    assert.deepEqual(payload.boundaryResolutionRefs, [
      {
        observationKey: event.observations[0].key,
        windowId: previousWindow.id,
        transitionKey: t.key,
      },
    ]);
    const changed = {
      ...preceding,
      evidence: { ...preceding.evidence, attributes: [] },
    };
    assert.equal((await run([changed])).kind, "unresolved");
    const conflict = {
      ...preceding,
      header: { ...preceding.header, hash: "EF".repeat(32) },
    };
    await assert.rejects(run([conflict]), /conflicting header/);
  });

  it("preserves exact header nanos while flooring the canonical timestamp", () => {
    const h = prepareHeader(
      rawHeader(100, "2026-02-16T22:32:47.623456789Z"),
      100,
    );
    assert.deepEqual(h.time, { seconds: "1771281167", nanos: 623456789 });
    assert.equal(h.normalizedTime, "2026-02-16T22:32:47.623Z");
    assert.equal(h.rfc3339, "2026-02-16T22:32:47.623456789Z");
    assert.deepEqual(
      prepareHeader(rawHeader(100, "1969-12-31T23:59:59.999000001Z"), 100).time,
      { seconds: "-1", nanos: 999000001 },
    );
  });

  it("rejects wrong height/network, rolled-over or invalid time and bad hash", async () => {
    const network = rawHeader(100);
    network.block.header.chain_id = "other-1";
    const hash = rawHeader(100);
    hash.block_id.hash = "01";
    for (const input of [
      rawHeader(101),
      network,
      hash,
      rawHeader(100, "2026-02-30T00:00:00Z"),
      rawHeader(100, "invalid"),
      rawHeader(100, "2026-01-01T00:00:00.1234567891Z"),
    ])
      assert.throws(() => prepareHeader(input, 100));
    const reader = eventReader();
    const badHeader: WindowEventQueries = {
      ...reader.queries,
      header: async (height) => prepareHeader(rawHeader(height + 1), height),
    };
    await assert.rejects(prepareHeuristic(badHeader));
    assert.deepEqual(reader.blockReads, [window.baseHeight, window.endHeight]);
  });

  it("fails explicitly on oversize evidence without truncation", () => {
    const row = rawBlock(100);
    row.begin_block_events = Array.from({ length: 1001 }, () => slash());
    assert.throws(
      () => collectBlockEvents(row, 100, "tendermint37"),
      WindowResourceLimitError,
    );
  });

  it("retained evidence field limits and unrelated attribute structure remain strict", () => {
    const retained = withConsumer(100);
    retained.txs_results[0].events[7].attributes.push({
      key: "extra",
      value: "x".repeat(5774),
    });
    assert.throws(() => collectBlockEvents(retained, 100, "tendermint37"));
    assert.throws(() =>
      collectBlockEvents(
        {
          ...rawBlock(100),
          txs_results: [
            {
              code: 0,
              events: [
                {
                  type: "write_acknowledgement",
                  attributes: [{ key: "packet_ack", value: 123 }],
                },
              ],
            },
          ],
        },
        100,
        "tendermint37",
      ),
    );
  });

  it("rejects malformed provider positions/provenance and unknown relevant event types", () => {
    for (const key of ["infraction_height", "valset_update_id", "msg_index"]) {
      const row = withConsumer(110);
      row.txs_results[0].events[7].attributes.find(
        (a) => a.key === key,
      )!.value = "1.5";
      assert.equal(
        collectBlockEvents(row, 110, "tendermint37").issues[0].reason,
        "malformed_evidence",
      );
    }
    const row = withConsumer(110);
    row.txs_results[0].events[7].type = "unknown_consumer_slash";
    assert.equal(
      collectBlockEvents(row, 110, "tendermint37").issues[0].reason,
      "malformed_evidence",
    );
  });

  it("enforces the aggregate byte limit and stops before header work after cancellation", async () => {
    const events = eventReader(window, (height) => {
      const row = rawBlock(height);
      row.begin_block_events!.push({
        ...slash(),
        attributes: [
          ...slash().attributes,
          ...Array.from({ length: 600 }, () => ({
            key: "large",
            value: "x".repeat(4096),
          })),
        ],
      });
      return row;
    });
    await assert.rejects(
      prepareHeuristic(events.queries),
      WindowResourceLimitError,
    );
    assert.deepEqual(events.headerReads, []);
    const bounded = eventReader();
    let cancelled = false;
    const stopped: WindowEventQueries = {
      ...bounded.queries,
      check: () => {
        if (cancelled) throw new Error("cancelled");
      },
      block: async (height) => {
        const result = await bounded.queries.block(height);
        cancelled = true;
        return result;
      },
    };
    await assert.rejects(prepareHeuristic(stopped), /cancelled/);
    assert.deepEqual(bounded.blockReads, [window.baseHeight]);
    assert.deepEqual(bounded.headerReads, []);
  });
});

const status = (version: string, network = "cosmoshub-4") => ({
  node_info: {
    id: "01",
    listen_addr: "tcp://fixture:26656",
    network,
    version,
    channels: "",
    moniker: "synthetic",
    other: {},
    protocol_version: { app: "1", block: "11", p2p: "8" },
  },
  sync_info: {
    latest_block_hash: "01",
    latest_app_hash: "02",
    latest_block_height: "1000",
    latest_block_time: "2026-12-01T00:00:00Z",
    catching_up: false,
  },
  validator_info: {
    address: "01",
    voting_power: "1",
    pub_key: {
      type: "tendermint/PubKeyEd25519",
      value: Buffer.alloc(32).toString("base64"),
    },
  },
});

describe("strict event/header queries through the CosmJS transport (offline)", () => {
  const url = "https://events.fixture.test";
  const budgets: ReturnType<typeof createWorkBudget>[] = [];
  const sessions: WindowEventQueries[] = [];
  let version: string;
  let network: string;
  let calls: string[];
  let result: (method: string, height: number) => unknown;
  let unhandled: unknown[];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  const session = () => {
    const budget = createWorkBudget({ durationMs: 10000 });
    budgets.push(budget);
    const queries = createWindowEventQueries({
      window: leaf,
      fence,
      budget,
      rpcUrls: [url],
      rpc: { maxRetries: 0, minRequestIntervalMs: 0 },
    });
    sessions.push(queries);
    return queries;
  };
  beforeEach(() => {
    resetRpcPool();
    resetRpcRequestPacing();
    calls = [];
    unhandled = [];
    version = "0.37.5";
    network = "cosmoshub-4";
    result = (method, height) =>
      method === "block"
        ? rawHeader(height)
        : rawBlock(
            height,
            version.startsWith("0.37") ? "tendermint37" : "comet38",
          );
    process.on("unhandledRejection", onUnhandled);
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
    mock.method(
      globalThis,
      "fetch",
      async (input: string, init: RequestInit) => {
        assert.equal(String(input), url, "unexpected outbound request");
        const request = JSON.parse(String(init.body)) as {
          id: number;
          method: string;
          params: { height: string };
        };
        calls.push(request.method);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result:
              request.method === "status"
                ? status(version, network)
                : result(request.method, Number(request.params.height)),
          }),
        );
      },
    );
  });
  afterEach(async () => {
    sessions.splice(0).forEach((s) => s.dispose());
    budgets.splice(0).forEach((b) => b.dispose());
    await new Promise<void>((resolve) => setImmediate(resolve));
    process.removeListener("unhandledRejection", onUnhandled);
    mock.restoreAll();
    resetRpcPool();
    resetRpcRequestPacing();
    assert.deepEqual(unhandled, []);
  });

  it("validates raw sources for 0.37, 0.38 and 1.x and returns exact bounded headers", async () => {
    for (const v of ["0.37.5", "0.38.17", "1.0.1"]) {
      version = v;
      const queries = session();
      const block = await queries.block(110);
      assert.deepEqual(
        block.sources,
        v.startsWith("0.37")
          ? ["begin_block", "end_block", "transaction"]
          : ["finalize_block", "transaction"],
      );
      assert.equal(
        (await queries.header(110)).normalizedTime,
        observed.header.time,
      );
      assert.equal(queries.queryCount(), 2);
    }
  });

  it("accepts large unrelated IBC attributes and preserves relevant original positions", async () => {
    // The live failure at 29,812,919 was an unrelated acknowledgement value
    // of 5,774 characters. Contents/envelopes/positions here are synthetic.
    version = "0.38.26";
    result = (_method, height) => ({
      ...rawBlock(height, "comet38"),
      txs_results: [
        {
          code: 0,
          events: [
            {
              type: "write_acknowledgement",
              attributes: [{ key: "packet_ack", value: "x".repeat(5774) }],
            },
            consumer(),
          ],
        },
      ],
    });
    const block = await session().block(110);
    assert.deepEqual(block.issues, []);
    assert.equal(block.evidence.length, 1);
    assert.equal(block.observations.length, 1);
    assert.deepEqual(block.evidence[0].position, {
      section: "transaction",
      transactionIndex: 0,
      transactionCode: 0,
      eventIndex: 1,
      messageIndex: "1",
    });
  });

  it("rejects missing raw event sections and missing transaction code before SDK defaults", async () => {
    result = () => ({ height: "110", begin_block_events: [], txs_results: [] });
    await assert.rejects(
      session().block(110),
      (e: unknown) =>
        e instanceof RpcError && e.failure.kind === "invalid-response",
    );
    result = () => ({ ...rawBlock(110), txs_results: [{ events: [] }] });
    await assert.rejects(session().block(110), RpcError);
    result = () => rawBlock(111);
    await assert.rejects(session().block(110), RpcError);
  });

  it("retains typed work-size pressure through RPC sanitization", async () => {
    result = () => ({
      ...rawBlock(110),
      begin_block_events: Array.from({ length: 1001 }, () => slash()),
    });
    await assert.rejects(session().block(110), WindowResourceLimitError);
  });

  it("refuses rotated network/version mismatches and never dispatches out-of-bounds work", async () => {
    network = "other-1";
    await assert.rejects(session().block(110), RpcError);
    assert.deepEqual(calls, ["status"]);
    network = "cosmoshub-4";
    version = "0.34.27";
    await assert.rejects(session().block(110), RpcError);
    assert.deepEqual(calls, ["status", "status"]);
    const queries = session();
    await assert.rejects(queries.header(99));
    await assert.rejects(queries.block(120));
    assert.equal(calls.length, 2);
  });

  it("abort/disposal cancels a real in-flight fetch and forbids later work", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let aborted = false;
    mock.restoreAll();
    mock.method(console, "log", () => {});
    mock.method(
      globalThis,
      "fetch",
      async (input: string, init: RequestInit) => {
        assert.equal(String(input), url);
        started();
        return new Promise<Response>((_, reject) => {
          init.signal!.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(init.signal!.reason);
            },
            { once: true },
          );
        });
      },
    );
    const queries = session();
    const work = assert.rejects(queries.header(110));
    await ready;
    budgets[0].abort();
    await work;
    assert.equal(aborted, true);
    queries.dispose();
    await assert.rejects(queries.block(110));
  });
});

describe("bounded sequential leaf preparation (offline)", () => {
  beforeEach(() =>
    mock.method(globalThis, "fetch", async () => {
      throw new Error("Unexpected outbound request");
    }),
  );
  afterEach(() => mock.restoreAll());

  it("resolves more than eight transitions and scans every height exactly once", async () => {
    const addresses = Array.from({ length: 9 }, (_, i) => addressAt(i + 1));
    const events = eventReader(leaf, (height) => {
      const row = rawBlock(height);
      if (height === 110)
        row.begin_block_events!.push(...addresses.map((a) => slash(a)));
      return row;
    });
    const signing = signingReader(leaf, addresses, (height, address) =>
      state(height, address, height < 110 ? "100" : "101"),
    );
    const payload = ready(
      await prepareSequentialWindow({
        events: events.queries,
        signing: signing.queries,
      }),
    );
    assert.equal(payload.resolutions.length, 9);
    assert.equal(payload.slashes.length, 9);
    assert.deepEqual(
      events.blockReads,
      Array.from({ length: 20 }, (_, i) => 100 + i),
    );
    assert.deepEqual(events.headerReads, events.blockReads);
    assert.equal(new Set(events.blockReads).size, 20);
    assert.equal(signing.reads.length, 54);
    assert.ok(
      signing.reads.every(({ height }) => height >= 107 && height <= 112),
    );
    assert.equal(payload.window.coverageClass, "bounded_event_scan");
  });

  it("a 1,900-validator snapshot with one event probes only its six relevant heights", async () => {
    const addresses = Array.from({ length: 1900 }, (_, i) => addressAt(i + 1));
    const relevant = addresses[0];
    const events = eventReader(leaf, (height) =>
      height === 110 ? withConsumer(height, relevant) : rawBlock(height),
    );
    const signing = signingReader(leaf, addresses, (height, address) =>
      state(
        height,
        address,
        address === relevant && height >= 110 ? "101" : "100",
      ),
    );
    const payload = ready(
      await prepareSequentialWindow({
        events: events.queries,
        signing: signing.queries,
      }),
    );
    assert.equal(payload.resolutions.length, 1);
    assert.equal(signing.reads.length, 6);
    assert.ok(signing.reads.every(({ address }) => address === relevant));
    assert.deepEqual(signing.snapshots, [100, 119]);
    assert.equal(payload.endpointSnapshots[0].total, 1900);
  });

  it("resolves nine separate exact-nanos increases for one validator without a heuristic admission cap", async () => {
    const range: WindowIdentity = { ...leaf, endHeight: 199 };
    const jailHeights = Array.from({ length: 9 }, (_, i) => 108 + i * 10);
    const events = eventReader(range, (height) =>
      jailHeights.includes(height) ? withConsumer(height) : rawBlock(height),
    );
    const signing = signingReader(range, [validator], (height, address) =>
      state(
        height,
        address,
        "100",
        jailHeights.filter((q) => q <= height).length,
      ),
    );
    const obligation = makeTransition(
      108,
      validator,
      { seconds: "100", nanos: 0 },
      { seconds: "100", nanos: 1 },
    );
    const payload = ready(
      await prepareSequentialWindow({
        events: events.queries,
        signing: signing.queries,
        obligations: [obligation],
      }),
    );
    assert.equal(payload.resolutions.length, 9);
    assert.deepEqual(
      payload.transitions.map((t) => t.q),
      jailHeights,
    );
    assert.equal(payload.observations.length, 9);
    assert.equal(events.blockReads.length, 100);
    assert.equal(signing.reads.length, 54);
  });

  it("a dense ambiguous smallest leaf remains unresolved instead of completing a partial scan", async () => {
    const events = eventReader(leaf, (height) =>
      height === 110 ? withConsumer(height) : rawBlock(height),
    );
    const signing = signingReader(leaf, [validator], (height, address) =>
      state(
        height,
        address,
        height < 110 ? "100" : height === 110 ? "101" : "102",
      ),
    );
    const result = await prepareSequentialWindow({
      events: events.queries,
      signing: signing.queries,
    });
    assert.equal(result.kind, "unresolved");
    if (result.kind === "unresolved")
      assert.ok(
        result.resolutions.every(
          (r) =>
            r.kind === "unresolved" && r.reason === "ambiguous_correlation",
        ),
      );
    assert.equal(events.blockReads.length, 20);
  });

  it("revalidates inherited exact nanos brackets and does not erase obligations after a reset", async () => {
    const t = makeTransition(
      110,
      validator,
      { seconds: "100", nanos: 1 },
      { seconds: "100", nanos: 2 },
    );
    const events = eventReader(leaf);
    const signing = signingReader(leaf, [validator], (height, address) =>
      state(height, address, "0"),
    );
    const result = await prepareSequentialWindow({
      events: events.queries,
      signing: signing.queries,
      obligations: [t],
    });
    assert.equal(result.kind, "unresolved");
    if (result.kind === "unresolved") {
      assert.deepEqual(result.resolutions, [
        {
          kind: "unresolved",
          candidateKey: t.key,
          reason: "unsupported_history",
        },
      ]);
    }
    assert.deepEqual(
      signing.reads.map((r) => r.height),
      [109, 110],
    );
    assert.equal(events.blockReads.length, 20);
  });

  it("retains an inherited obligation even when absent from the end snapshot", async () => {
    const t = makeTransition(
      110,
      validator,
      { seconds: "100", nanos: 0 },
      { seconds: "101", nanos: 0 },
    );
    const signing = signingReader(
      leaf,
      [validator, addressAt(2)],
      (height, address) =>
        address === validator && height === 119
          ? { kind: "unavailable", height, address }
          : state(height, address, height < 110 ? "100" : "101"),
    );
    const result = await prepareSequentialWindow({
      events: eventReader(leaf).queries,
      signing: signing.queries,
      obligations: [t],
    });
    assert.equal(result.kind, "unresolved");
    if (result.kind === "unresolved")
      assert.deepEqual(result.resolutions, [
        { kind: "unresolved", candidateKey: t.key, reason: "missing_evidence" },
      ]);
  });

  it("does not credit a changed endpoint without matching event evidence", async () => {
    const signing = signingReader(leaf, [validator], (height, address) =>
      state(height, address, height < 110 ? "100" : "101"),
    );
    const result = await prepareSequentialWindow({
      events: eventReader(leaf).queries,
      signing: signing.queries,
    });
    assert.equal(result.kind, "unresolved");
    assert.equal(signing.reads.length, 0);
    if (result.kind === "unresolved")
      assert.equal(result.issues[0].reason, "missing_evidence");
  });

  it("required unavailable probes and transport failures cannot become empty success", async () => {
    const events = eventReader(leaf, (height) =>
      height === 110 ? withConsumer(height) : rawBlock(height),
    );
    const signing = signingReader(leaf, [validator], (height, address) =>
      height === 109
        ? { kind: "unavailable", height, address }
        : state(height, address, height < 110 ? "100" : "101"),
    );
    const result = await prepareSequentialWindow({
      events: events.queries,
      signing: signing.queries,
    });
    assert.equal(result.kind, "unresolved");
    if (result.kind === "unresolved")
      assert.ok(
        result.issues.some((i) => i.reason === "unavailable_signing_state"),
      );
    const broken: SigningInfoQueries = {
      ...signing.queries,
      single: async () => {
        throw new RpcError({ kind: "rpc", retryable: false });
      },
    };
    await assert.rejects(
      prepareSequentialWindow({ events: events.queries, signing: broken }),
      RpcError,
    );
  });

  it("rejects mismatched owner/window sessions and missing endpoint manifests", async () => {
    const signing = signingReader(leaf, [validator], (height, address) =>
      state(height, address),
    );
    await assert.rejects(
      prepareSequentialWindow({
        events: eventReader(leaf).queries,
        signing: { ...signing.queries, fence: { ...fence, generation: "2" } },
      }),
    );
    await assert.rejects(
      prepareHeuristicWindow({
        events: eventReader().queries,
        transitions: [],
        endpointSnapshots: [],
        signingQueryCount: 0,
      }),
    );
  });
});
