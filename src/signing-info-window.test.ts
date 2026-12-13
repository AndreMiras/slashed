import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { mock } from "node:test";

import { toBech32 } from "@cosmjs/encoding";
import { BinaryWriter } from "cosmjs-types/binary";
import {
  QuerySigningInfoRequest,
  QuerySigningInfoResponse,
  QuerySigningInfosRequest,
  QuerySigningInfosResponse,
} from "cosmjs-types/cosmos/slashing/v1beta1/query";
import { ValidatorSigningInfo } from "cosmjs-types/cosmos/slashing/v1beta1/slashing";

import { CATCHUP_LIMITS } from "./catchup-config";
import { ExactTimestamp, WindowIdentity } from "./catchup-types";
import { resetRpcPool } from "./clients";
import { RpcError } from "./rpc-errors";
import { resetRpcRequestPacing } from "./rpc-pacing";
import {
  createSigningInfoQueries,
  SIGNING_QUERY_LIMITS,
  SigningInfoQueries,
} from "./signing-info-queries";
import {
  discoverSigningInfoWindow,
  SigningStateUnavailableError,
} from "./signing-info-window";
import { retryWithRotation } from "./utils";
import { createWorkBudget, WorkBudget } from "./work-budget";

// Every RPC envelope, protobuf page, nanos value and unobserved history point in
// this harness is synthetic. Only observed.json facts have observed provenance.
const observed = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures/cosmoshub-catchup/observed.json"),
    "utf8",
  ),
) as {
  validator: string;
  window: { baseHeight: number };
  bracket: { before: { seconds: string } };
  comparison: {
    wholeChangedAddresses: string[];
    firstChangedAddresses: string[];
    secondChangedAddresses: string[];
  };
};
const reconstructed = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures/cosmoshub-catchup/reconstructed.json"),
    "utf8",
  ),
) as {
  ownerId: string;
  windowId: string;
  pagination: {
    valid: { offset: number; count: number; total: string; nextKey: string }[];
  };
  monotonicHistory: (ExactTimestamp & { fromHeight: number })[];
  nanosOnlyBracket: { before: ExactTimestamp; after: ExactTimestamp };
  invalidBracket: {
    beforeQueryHeight: number;
    afterQueryHeight: number;
    q: number;
  };
};
const urls = [
  "https://signing-a.fixture.test",
  "https://signing-b.fixture.test",
];
const validator = observed.validator;
const addressAt = (index: number) => {
  const bytes = Buffer.alloc(20);
  bytes.writeUInt32BE(index, 16);
  return toBech32("cosmosvalcons", bytes);
};
const info = (
  address = validator,
  seconds = "100",
  nanos = 0,
  startHeight = 1,
) =>
  ValidatorSigningInfo.fromPartial({
    address,
    startHeight: BigInt(startHeight),
    jailedUntil: { seconds: BigInt(seconds), nanos },
  });
const page = (infos: ValidatorSigningInfo[], total: number, nextKey = "") =>
  QuerySigningInfosResponse.encode({
    info: infos,
    pagination: {
      total: BigInt(total),
      nextKey: Buffer.from(nextKey, "base64"),
    },
  }).finish();
const single = (value: ValidatorSigningInfo) =>
  QuerySigningInfoResponse.encode({ valSigningInfo: value }).finish();
const wrap = (
  value: Uint8Array,
  height: number,
  extra: Record<string, unknown> = {},
) => ({
  response: {
    code: 0,
    height: String(height),
    value: Buffer.from(value).toString("base64"),
    ...extra,
  },
});
interface Request {
  id: number;
  method: string;
  params: { path: string; data: string; height: string; prove: boolean };
}
const status = (network = "cosmoshub-4") => ({
  node_info: {
    id: "01",
    listen_addr: "tcp://fixture:26656",
    network,
    version: "0.37.5",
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
const json = (request: Request, result: unknown) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
const pagination = (request: Request) => {
  assert.equal(request.method, "abci_query");
  assert.equal(
    request.params.path,
    "/cosmos.slashing.v1beta1.Query/SigningInfos",
  );
  assert.equal(request.params.prove, false);
  const decoded = QuerySigningInfosRequest.decode(
    Buffer.from(request.params.data, "hex"),
  ).pagination!;
  assert.equal(decoded.limit, BigInt(100));
  assert.equal(decoded.countTotal, true);
  assert.equal(decoded.key.length, 0);
  return Number(decoded.offset);
};
const window: WindowIdentity = {
  id: reconstructed.windowId,
  networkId: "cosmoshub-4",
  baseHeight: 100,
  endHeight: 1000,
  mode: "heuristic",
  methodVersion: "cosmoshub-heuristic-v1",
  coverageClass: "heuristic_non_exhaustive",
};
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const nativeFetch = globalThis.fetch;
const referenceHash = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

describe("strict historical signing queries and window discovery (offline)", () => {
  let handler: (
    request: Request,
    url: string,
    signal: AbortSignal,
  ) => Response | Promise<Response>;
  let calls: { url: string; request: Request }[];
  let sessions: SigningInfoQueries[];
  let budgets: WorkBudget[];
  let unhandled: unknown[];
  let unexpected: string[];
  let allowedLoopback: string | undefined;
  const onUnhandled = (error: unknown) => unhandled.push(error);
  const session = (
    overrides: Partial<Parameters<typeof createSigningInfoQueries>[0]> = {},
  ) => {
    const budget = overrides.budget ?? createWorkBudget({ durationMs: 10000 });
    budgets.push(budget);
    const queries = createSigningInfoQueries({
      window,
      fence: {
        ownerId: reconstructed.ownerId,
        generation: "1",
      },
      rpcUrls: urls,
      budget,
      rpc: { maxRetries: 0, minRequestIntervalMs: 0 },
      ...overrides,
    });
    sessions.push(queries);
    return queries;
  };
  const servePages = (
    getPage: (offset: number, height: number) => Uint8Array,
  ) => {
    handler = (request) =>
      json(
        request,
        wrap(
          getPage(pagination(request), Number(request.params.height)),
          Number(request.params.height),
        ),
      );
  };
  const serveHistory = (
    history: (height: number, address: string) => ValidatorSigningInfo,
    addresses = [validator],
  ) => {
    handler = (request) => {
      const height = Number(request.params.height);
      if (request.params.path.endsWith("/SigningInfos")) {
        const offset = pagination(request);
        return json(
          request,
          wrap(
            page(
              offset
                ? []
                : addresses.map((address) => history(height, address)),
              addresses.length,
            ),
            height,
          ),
        );
      }
      assert.equal(
        request.params.path,
        "/cosmos.slashing.v1beta1.Query/SigningInfo",
      );
      const { consAddress } = QuerySigningInfoRequest.decode(
        Buffer.from(request.params.data, "hex"),
      );
      assert.ok(addresses.includes(consAddress));
      return json(request, wrap(single(history(height, consAddress)), height));
    };
  };
  const invalidResponse = (error: unknown) =>
    error instanceof RpcError && error.failure.kind === "invalid-response";

  beforeEach(() => {
    resetRpcPool();
    resetRpcRequestPacing();
    calls = [];
    sessions = [];
    budgets = [];
    unhandled = [];
    unexpected = [];
    allowedLoopback = undefined;
    process.on("unhandledRejection", onUnhandled);
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
    handler = () => {
      throw new Error("Unexpected synthetic RPC operation");
    };
    mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
      const url = String(input);
      if (allowedLoopback && url === allowedLoopback)
        return nativeFetch(input, init);
      if (!urls.includes(url)) {
        unexpected.push(url);
        throw new Error("Unexpected outbound request");
      }
      const request: Request = JSON.parse(String(init.body));
      calls.push({ url, request });
      return Promise.resolve(
        request.method === "status"
          ? json(request, status())
          : handler(request, url, init.signal!),
      );
    });
  });
  afterEach(async () => {
    sessions.forEach((queries) => queries.dispose());
    budgets.forEach((budget) => budget.dispose());
    await nextTurn();
    process.removeListener("unhandledRejection", onUnhandled);
    mock.restoreAll();
    resetRpcPool();
    resetRpcRequestPacing();
    assert.deepEqual(unhandled, []);
    assert.deepEqual(
      unexpected,
      [],
      "tests must reject all unexpected outbound IO",
    );
  });

  it("retains short pages, exact timestamps and explicit empty termination in its manifest", async () => {
    const entries = [info(), info(addressAt(2), "100", 123456789)];
    // Expected manifests come from the supplied wire bytes and fixture protocol,
    // independently of the returned manifest or production digest helpers.
    const rawPages = [
      page([entries[0]], 2, "AQ=="),
      page([entries[1]], 2),
      page([], 2),
    ];
    const expectedPages = reconstructed.pagination.valid.map((item, index) => ({
      offset: item.offset,
      count: item.count,
      total: Number(item.total),
      nextKey: item.nextKey,
      digest: referenceHash(rawPages[index]),
    }));
    servePages((offset) => rawPages[offset]);
    const queries = session();
    const result = await queries.snapshot(100);
    assert.deepEqual(result.pageManifest, expectedPages);
    assert.deepEqual(result.infos[1].jailedUntil, {
      seconds: "100",
      nanos: 123456789,
    });
    assert.deepEqual(result.manifest, {
      height: 100,
      total: 2,
      pages: 3,
      digest: referenceHash(
        JSON.stringify({
          networkId: "cosmoshub-4",
          height: 100,
          pages: expectedPages,
        }),
      ),
    });
    assert.equal(result.networkId, "cosmoshub-4");
    assert.equal(result.height, 100);
    assert.equal(await queries.snapshot(100), result);
    assert.equal((await queries.single(validator, 100)).kind, "available");
    assert.equal(queries.queryCount(), 3);
  });

  it("binds otherwise ignored protobuf fields to raw page hashes", async () => {
    const original = page([info()], 1);
    // Synthetic future protobuf field: the decoded signing state is unchanged.
    const extended = Buffer.concat([original, new Uint8Array([24, 1])]);
    servePages((offset, height) =>
      offset ? page([], 1) : height === 100 ? original : extended,
    );
    const queries = session();
    const before = await queries.snapshot(100);
    const after = await queries.snapshot(1000);
    assert.deepEqual(before.infos, after.infos);
    assert.equal(before.pageManifest[0].digest, referenceHash(original));
    assert.equal(after.pageManifest[0].digest, referenceHash(extended));
    assert.notEqual(
      before.pageManifest[0].digest,
      after.pageManifest[0].digest,
    );
  });

  it("accepts nineteen full pages plus a twentieth empty terminal page", async () => {
    servePages((offset) =>
      page(
        Array.from({ length: Math.min(100, 1900 - offset) }, (_, index) =>
          info(addressAt(offset + index)),
        ),
        1900,
        offset + 100 < 1900
          ? Buffer.from(String(offset)).toString("base64")
          : "",
      ),
    );
    const queries = session();
    const result = await queries.snapshot(100);
    assert.equal(result.infos.length, 1900);
    assert.equal(result.manifest.pages, 20);
    assert.equal(result.pageManifest[19].offset, 1900);
    assert.equal(result.pageManifest[19].count, 0);
  });

  it("rejects an empty base without moving discovery forward", async () => {
    servePages(() => page([], 0));
    await assert.rejects(discoverSigningInfoWindow(session()), invalidResponse);
    assert.deepEqual(
      calls
        .filter(({ request }) => request.method === "abci_query")
        .map(({ request }) => request.params.height),
      ["100"],
    );
  });

  it("rejects nonzero or absent ABCI success codes before decoding", async () => {
    handler = (request) =>
      json(request, wrap(page([info()], 1), 100, { code: 9, log: "private" }));
    const queries = session();
    await assert.rejects(queries.snapshot(100), invalidResponse);
    handler = (request) =>
      json(request, wrap(page([info()], 1), 100, { code: undefined }));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects wrong or missing returned height", async () => {
    const queries = session();
    handler = (request) => json(request, wrap(page([info()], 1), 101));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    handler = (request) =>
      json(request, wrap(page([info()], 1), 100, { height: undefined }));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects empty values and malformed/truncated protobuf rather than a default snapshot", async () => {
    const queries = session();
    servePages(() => new Uint8Array());
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => new Uint8Array([10, 255, 255]));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    // Unknown wire tag zero must not be interpreted as an empty message.
    servePages(() => new Uint8Array([0]));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects missing/wrong-prefix addresses and omitted jail timestamps", async () => {
    const queries = session();
    servePages(() => page([info("")], 1));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() =>
      page([info(toBech32("osmovalcons", Buffer.alloc(20)))], 1),
    );
    await assert.rejects(queries.snapshot(100), invalidResponse);
    const noTimestamp = {
      ...info(),
      jailedUntil: undefined,
    } as unknown as ValidatorSigningInfo;
    servePages(() => page([noTimestamp], 1));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects out-of-range timestamp seconds and nanos", async () => {
    const queries = session();
    servePages(() => page([info(validator, "253402300800")], 1));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => page([info(validator, "100", 1000000000)], 1));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => page([info(validator, "100", -1)], 1));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects overflowing and truncated timestamp wire integers before SDK coercion", async () => {
    const rawPage = (timestamp: Uint8Array) =>
      BinaryWriter.create()
        .uint32(10)
        .bytes(
          BinaryWriter.create()
            .uint32(10)
            .string(validator)
            .uint32(34)
            .bytes(timestamp)
            .finish(),
        )
        .uint32(18)
        .bytes(new Uint8Array([16, 1]))
        .finish();
    const queries = session();
    // The SDK's int32 reader otherwise truncates 2^32 nanos to zero.
    servePages(() =>
      rawPage(
        BinaryWriter.create()
          .uint32(8)
          .int64(100)
          .uint32(16)
          .uint64("4294967296")
          .finish(),
      ),
    );
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => rawPage(new Uint8Array([8])));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("requires single-query address equality and propagates transport/pruned-history errors", async () => {
    const queries = session();
    handler = (request) => json(request, wrap(single(info(addressAt(1))), 500));
    await assert.rejects(queries.single(validator, 500), invalidResponse);
    handler = (request) =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32603, message: "private pruned history" },
        }),
      );
    await assert.rejects(
      queries.single(validator, 500),
      (error: RpcError) => error.failure.rpcCode === -32603,
    );
  });

  it("returns typed unavailable only for a valid nonempty single envelope missing its info", async () => {
    // Unknown future field, no val_signing_info. Empty ABCI values remain errors.
    handler = (request) => json(request, wrap(new Uint8Array([16, 1]), 500));
    const queries = session();
    assert.deepEqual(await queries.single(validator, 500), {
      kind: "unavailable",
      address: validator,
      height: 500,
    });
    handler = (request) => json(request, wrap(single(info()), 500));
    assert.equal(
      (await queries.single(validator, 500)).kind,
      "available",
      "unavailable results must not poison the cache",
    );
  });

  it("propagates unavailable midpoint data instead of accepting empty candidates", async () => {
    serveHistory((height) => info(validator, height < 500 ? "100" : "200"));
    const historicalHandler = handler;
    handler = (request, url, signal) =>
      request.params.path.endsWith("/SigningInfo")
        ? json(
            request,
            wrap(new Uint8Array([16, 1]), Number(request.params.height)),
          )
        : historicalHandler(request, url, signal);
    await assert.rejects(
      discoverSigningInfoWindow(session()),
      SigningStateUnavailableError,
    );
    assert.equal(
      calls.filter(
        ({ request }) => request.params?.path?.endsWith("/SigningInfo"),
      ).length,
      1,
    );
  });

  it("rejects inconsistent totals on subsequent pages", async () => {
    servePages((offset) =>
      page([info(addressAt(offset))], offset ? 3 : 2, "AQ=="),
    );
    await assert.rejects(session().snapshot(100), invalidResponse);
  });

  it("rejects early empty pages and counts beyond the total", async () => {
    const queries = session();
    servePages((offset) => page(offset ? [] : [info()], 2, "AQ=="));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => page([info(), info(addressAt(2))], 1));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects absent pagination, omitted total and duplicate pagination envelopes", async () => {
    const queries = session();
    servePages(() =>
      QuerySigningInfosResponse.encode({ info: [info()] }).finish(),
    );
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => page([info()], 0));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    const valid = page([info()], 1);
    servePages(() => Buffer.concat([valid, new Uint8Array([18, 2, 16, 1])]));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects repeated pages and duplicate validators across different pages", async () => {
    const queries = session();
    servePages((offset) => page([info()], 3, offset ? "Ag==" : "AQ=="));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages((offset) =>
      page(
        offset ? [info(addressAt(2)), info()] : [info()],
        3,
        offset ? "" : "AQ==",
      ),
    );
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("rejects repeated next keys and contradictory termination indications", async () => {
    const queries = session();
    servePages((offset) => page([info(addressAt(offset))], 3, "AQ=="));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => page([info()], 2));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => page([info()], 1, "AQ=="));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("does not credit a full last data page if the deliberate terminal page is missing", async () => {
    servePages(() => page([info()], 1));
    const queries = session();
    await assert.rejects(queries.snapshot(100), invalidResponse);
    assert.equal(queries.queryCount(), 2);
  });

  it("rejects changed historical height midway through pagination", async () => {
    handler = (request) => {
      const offset = pagination(request);
      return json(
        request,
        wrap(page(offset ? [] : [info()], 1), offset ? 101 : 100),
      );
    };
    await assert.rejects(session().snapshot(100), invalidResponse);
  });

  it("rejects page-limit exhaustion even when short pages make progress", async () => {
    servePages((offset) =>
      page(
        [info(addressAt(offset))],
        21,
        Buffer.from(String(offset)).toString("base64"),
      ),
    );
    const queries = session();
    await assert.rejects(queries.snapshot(100), invalidResponse);
    assert.equal(queries.queryCount(), CATCHUP_LIMITS.signingPages);
  });

  it("enforces bounded totals, page entries, key length and protobuf response bytes", async () => {
    assert.deepEqual(
      SIGNING_QUERY_LIMITS,
      {
        protobufBytes: 262144,
        responseBytes: 524288,
        nextKeyBytes: 256,
        queries: 2048,
        retries: 3,
      },
      "documented hard limits must not drift silently",
    );
    const queries = session();
    servePages(() => page([info()], 1901, "AQ=="));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() =>
      page(
        Array.from({ length: 101 }, (_, index) => info(addressAt(index))),
        101,
      ),
    );
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => page([info()], 2, Buffer.alloc(257).toString("base64")));
    await assert.rejects(queries.snapshot(100), invalidResponse);
    servePages(() => Buffer.alloc(SIGNING_QUERY_LIMITS.protobufBytes + 1));
    await assert.rejects(queries.snapshot(100), invalidResponse);
  });

  it("bounds actual streamed JSON response consumption and cancels an oversized body", async () => {
    let cancelled = false;
    handler = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              Buffer.alloc(SIGNING_QUERY_LIMITS.responseBytes + 1),
            );
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    await assert.rejects(session().snapshot(100), invalidResponse);
    assert.equal(cancelled, true);
  });

  it("restarts an entire snapshot on failover, without caching partial pages", async () => {
    handler = (request, url) => {
      const offset = pagination(request);
      if (url === urls[0] && offset) return new Response(null, { status: 503 });
      const entries = url === urls[0] ? [info(addressAt(99))] : [info()];
      return json(request, wrap(page(offset ? [] : entries, 1), 100));
    };
    const queries = session({
      rpc: { maxRetries: 1, initialBackoffMs: 0, minRequestIntervalMs: 0 },
    });
    const result = await queries.snapshot(100);
    assert.deepEqual(
      result.infos.map(({ address }) => address),
      [validator],
    );
    assert.deepEqual(
      calls
        .filter(({ request }) => request.method === "abci_query")
        .map(({ url, request }) => [url, pagination(request)]),
      [
        [urls[0], 0],
        [urls[0], 1],
        [urls[1], 0],
        [urls[1], 1],
      ],
    );
    assert.equal(queries.queryCount(), 4);
    const expectedPages = [
      {
        offset: 0,
        count: 1,
        total: 1,
        nextKey: "",
        digest: referenceHash(page([info()], 1)),
      },
      {
        offset: 1,
        count: 0,
        total: 1,
        nextKey: "",
        digest: referenceHash(page([], 1)),
      },
    ];
    assert.deepEqual(
      result.pageManifest,
      expectedPages,
      "discard the failed endpoint's page audit too",
    );
    assert.deepEqual(result.manifest, {
      height: 100,
      total: 1,
      pages: 2,
      digest: referenceHash(
        JSON.stringify({
          networkId: "cosmoshub-4",
          height: 100,
          pages: expectedPages,
        }),
      ),
    });
  });

  it("validates the expected network on every rotated endpoint before queries", async () => {
    const currentFetch = globalThis.fetch;
    mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
      const request: Request = JSON.parse(String(init.body));
      if (String(input) === urls[1] && request.method === "status") {
        calls.push({ url: String(input), request });
        return Promise.resolve(json(request, status("wrong-network-private")));
      }
      return currentFetch(input, init);
    });
    handler = () => new Response(null, { status: 502 });
    const queries = session({
      rpc: { maxRetries: 1, initialBackoffMs: 0, minRequestIntervalMs: 0 },
    });
    await assert.rejects(queries.snapshot(100), invalidResponse);
    assert.deepEqual(
      calls.map(({ request }) => request.method),
      ["status", "abci_query", "status"],
    );
  });

  it("reconstructs all three retained dates with exact brackets and decreasing search bounds", async () => {
    serveHistory((height) => {
      const state = reconstructed.monotonicHistory
        .filter(({ fromHeight }) => fromHeight <= height)
        .at(-1)!;
      return info(validator, state.seconds, state.nanos);
    });
    const queries = session({
      window: {
        ...window,
        baseHeight: observed.window.baseHeight,
        endHeight: 29910419,
      },
    });
    const result = await discoverSigningInfoWindow(queries);
    assert.equal(result.kind, "admitted");
    if (result.kind !== "admitted") assert.fail();
    assert.deepEqual(
      result.transitions.map(({ q, beforeQueryHeight, afterQueryHeight }) => [
        q,
        beforeQueryHeight,
        afterQueryHeight,
      ]),
      [
        [29880000, 29879999, 29880000],
        [29840000, 29839999, 29840000],
        [29813627, 29813626, 29813627],
      ],
    );
    assert.deepEqual(
      result.transitions.map(({ after }) => after.seconds),
      ["1771788177", "1771484501", "1771281767"],
    );
    assert.equal(
      result.transitions[2].before.seconds,
      observed.bracket.before.seconds,
    );
    assert.deepEqual(
      result.searches.map(({ rightHeight }) => rightHeight),
      [29910419, 29879999, 29839999],
    );
    assert.ok(
      result.searches.every(
        ({ iterations, maxIterations }) => iterations <= maxIterations,
      ),
    );
    assert.ok(
      result.queryCount <=
        4 +
          result.searches.reduce(
            (sum, search) => sum + search.maxIterations + 2,
            0,
          ),
    );
    assert.ok(
      calls
        .filter(({ request }) => request.method === "abci_query")
        .every(
          ({ request }) =>
            Number(request.params.height) >= observed.window.baseHeight &&
            Number(request.params.height) <= 29910419,
        ),
    );
    assert.equal(observed.comparison.wholeChangedAddresses.length, 14);
    assert.equal(
      observed.comparison.firstChangedAddresses.length +
        observed.comparison.secondChangedAddresses.length,
      15,
    );
  });

  it("rejects a malformed bracket probe without returning admitted or fallback candidates", async () => {
    serveHistory((height) =>
      info(
        validator,
        height < reconstructed.invalidBracket.q ? "1771179621" : "1771281767",
      ),
    );
    const historicalHandler = handler;
    handler = (request, url, signal) =>
      Number(request.params.height) === reconstructed.invalidBracket.q - 1
        ? json(
            request,
            wrap(
              single(info(validator, "1771179621")),
              reconstructed.invalidBracket.beforeQueryHeight,
            ),
          )
        : historicalHandler(request, url, signal);
    const queries = session({
      window: {
        ...window,
        baseHeight: observed.window.baseHeight,
        endHeight: 29820419,
      },
    });
    await assert.rejects(discoverSigningInfoWindow(queries), invalidResponse);
  });

  it("retains nanos-only increases and transitions at both possible extreme brackets", async () => {
    const { before, after } = reconstructed.nanosOnlyBracket;
    serveHistory((height) =>
      info(
        validator,
        before.seconds,
        height === 100 ? before.nanos : height === 1000 ? 3 : after.nanos,
      ),
    );
    const result = await discoverSigningInfoWindow(session());
    assert.equal(result.kind, "admitted");
    if (result.kind !== "admitted") assert.fail();
    assert.deepEqual(
      result.transitions.map(({ q, before, after }) => [
        q,
        before.nanos,
        after.nanos,
      ]),
      [
        [1000, 2, 3],
        [101, 1, 2],
      ],
    );
    assert.notEqual(result.transitions[0].key, result.transitions[1].key);
  });

  it("admits an empty candidate set only after two valid nonempty snapshots", async () => {
    serveHistory(() => info());
    const result = await discoverSigningInfoWindow(session());
    assert.equal(result.kind, "admitted");
    if (result.kind !== "admitted") assert.fail();
    assert.deepEqual(result.transitions, []);
    assert.equal(result.endpointSnapshots.length, 2);
    assert.equal(result.queryCount, 4);
  });

  it("reports endpoint-union new and missing validators without assuming a zero baseline", async () => {
    servePages((offset, height) =>
      page(offset ? [] : [info(height === 100 ? validator : addressAt(2))], 1),
    );
    const result = await discoverSigningInfoWindow(session());
    assert.equal(result.kind, "requires_fallback");
    if (result.kind !== "requires_fallback") assert.fail();
    assert.equal(result.action, "subdivide");
    assert.deepEqual(result.anomalies.map(({ kind }) => kind).sort(), [
      "missing_at_end",
      "new_validator",
    ]);
    assert.equal(result.queryCount, 4);
  });

  it("reports decreasing endpoint dates and changed signing start height as history anomalies", async () => {
    serveHistory((height) => info(validator, height === 100 ? "200" : "100"));
    const decreased = await discoverSigningInfoWindow(session());
    assert.equal(decreased.kind, "requires_fallback");
    if (decreased.kind !== "requires_fallback") assert.fail();
    assert.equal(decreased.anomalies[0].kind, "decreased_date");
    serveHistory((height) =>
      info(validator, "100", 0, height === 100 ? 1 : 50),
    );
    const reset = await discoverSigningInfoWindow(session());
    assert.equal(reset.kind, "requires_fallback");
    if (reset.kind !== "requires_fallback") assert.fail();
    assert.equal(reset.anomalies[0].kind, "reset");
  });

  it("detects sampled non-monotone state instead of manufacturing a bracket", async () => {
    serveHistory((height) =>
      info(validator, height === 100 ? "100" : height === 1000 ? "200" : "300"),
    );
    const result = await discoverSigningInfoWindow(session());
    assert.equal(result.kind, "requires_fallback");
    if (result.kind !== "requires_fallback") assert.fail();
    assert.equal(result.reason, "unsupported_history");
    assert.equal(result.anomalies[0].kind, "non_monotone");
    assert.deepEqual(result.witnesses, []);
  });

  it("retains established witnesses if a later backward search reveals a history violation", async () => {
    // Latest 300 transition is sound. Height 450 is only probed during the
    // second search and its 50 date violates the already observed C=100.
    serveHistory((height) =>
      info(
        validator,
        height === 450
          ? "50"
          : height >= 800
          ? "300"
          : height >= 500
          ? "200"
          : "100",
      ),
    );
    const result = await discoverSigningInfoWindow(session());
    assert.equal(result.kind, "requires_fallback");
    if (result.kind !== "requires_fallback") assert.fail();
    assert.equal(result.reason, "unsupported_history");
    assert.equal(result.anomalies[0].kind, "non_monotone");
    assert.deepEqual(
      result.witnesses.map(({ q }) => q),
      [800],
    );
  });

  it("admits eight transitions for one validator", async () => {
    serveHistory((height) =>
      info(
        validator,
        String(100 + Math.min(8, Math.floor((height - 100) / 100))),
      ),
    );
    const result = await discoverSigningInfoWindow(session());
    assert.equal(result.kind, "admitted");
    if (result.kind !== "admitted") assert.fail();
    assert.equal(result.transitions.length, 8);
    assert.equal(
      new Set(result.transitions.map(({ validator }) => validator)).size,
      1,
    );
  });

  it("stops immediately on a ninth transition and retains it for audited subdivision", async () => {
    // Ten actual transitions: discovering nine must stop before searching ten.
    serveHistory((height) =>
      info(
        validator,
        String(100 + Math.min(10, Math.floor((height - 100) / 80))),
      ),
    );
    const result = await discoverSigningInfoWindow(session());
    assert.equal(result.kind, "requires_fallback");
    if (result.kind !== "requires_fallback") assert.fail();
    assert.equal(result.reason, "heuristic_density");
    assert.equal(result.action, "subdivide");
    assert.equal(result.witnesses.length, 9);
    assert.equal(result.searches.length, 9);
    assert.deepEqual(
      result.witnesses.map(({ after }) => after.seconds),
      ["110", "109", "108", "107", "106", "105", "104", "103", "102"],
    );
    assert.ok(
      !("transitions" in result),
      "fallback cannot masquerade as partial admitted candidates",
    );
  });

  it("honors a configured admission cap while counting repeated transitions", async () => {
    serveHistory((height) =>
      info(
        validator,
        String(100 + Math.min(3, Math.floor((height - 100) / 100))),
      ),
    );
    const result = await discoverSigningInfoWindow(session(), 2);
    assert.equal(result.kind, "requires_fallback");
    if (result.kind !== "requires_fallback") assert.fail();
    assert.equal(result.reason, "heuristic_density");
    assert.equal(result.witnesses.length, 3);
  });

  it("uses sequential fallback for a small unsupported history and sorts validator traversal", async () => {
    const addresses = [validator, addressAt(2)].sort().reverse();
    serveHistory(
      (height, address) => info(address, height === 100 ? "100" : "200"),
      addresses,
    );
    const queries = session({ window: { ...window, endHeight: 110 } });
    const result = await discoverSigningInfoWindow(queries);
    assert.equal(result.kind, "admitted");
    if (result.kind !== "admitted") assert.fail();
    assert.deepEqual(
      result.transitions.map(({ validator }) => validator),
      [...addresses].sort(),
    );
    queries.dispose();
    serveHistory((height) => info(validator, height === 100 ? "200" : "100"));
    const anomaly = await discoverSigningInfoWindow(
      session({ window: { ...window, endHeight: 110 } }),
    );
    assert.equal(anomaly.kind, "requires_fallback");
    if (anomaly.kind !== "requires_fallback") assert.fail();
    assert.equal(anomaly.action, "sequential");
  });

  it("isolates caches by owner/window and rejects out-of-window or disposed work", async () => {
    serveHistory(() => info());
    const first = session();
    await first.snapshot(100);
    first.dispose();
    await assert.rejects(first.snapshot(100), /cancelled/);
    const second = session({
      fence: {
        ownerId: "33333333-3333-4333-8333-333333333333",
        generation: "2",
      },
    });
    await second.snapshot(100);
    assert.equal(second.queryCount(), 2);
    const before = calls.length;
    await assert.rejects(second.single(validator, 99));
    await assert.rejects(second.snapshot(1001));
    assert.equal(calls.length, before);
  });

  it("caps aggregate window queries, counting unavailable attempts without caching them", async function () {
    this.timeout(10000);
    handler = (request) => json(request, wrap(new Uint8Array([16, 1]), 500));
    const queries = session();
    for (let index = 0; index < SIGNING_QUERY_LIMITS.queries; index++) {
      assert.equal((await queries.single(validator, 500)).kind, "unavailable");
    }
    await assert.rejects(queries.single(validator, 500), invalidResponse);
    assert.equal(queries.queryCount(), SIGNING_QUERY_LIMITS.queries);
    assert.equal(
      calls.filter(({ request }) => request.method === "abci_query").length,
      SIGNING_QUERY_LIMITS.queries,
    );
  });

  it("rejects an already expired parent deadline before any initialization IO", async () => {
    await assert.rejects(
      retryWithRotation((client) => client.status(), urls, {
        deadlineMs: performance.now() - 1,
      }),
      /deadline/,
    );
    assert.equal(calls.length, 0);
  });

  it("charges decoding time to the parent deadline before issuing any new page", async () => {
    let clock = 0;
    const budget = createWorkBudget({ durationMs: 100, now: () => clock });
    const decode = QuerySigningInfosResponse.decode;
    mock.method(
      QuerySigningInfosResponse,
      "decode",
      (...args: Parameters<typeof decode>) => {
        const decoded = decode(...args);
        clock = 101;
        return decoded;
      },
    );
    servePages(() => page([info()], 1));
    const queries = session({ budget });
    await assert.rejects(queries.snapshot(100));
    assert.equal(queries.queryCount(), 1);
  });

  it("aborts an actual retry backoff when the parent is cancelled, without a late retry", async () => {
    const parent = new AbortController();
    handler = () => new Response(null, { status: 503 });
    const waiting = new Promise<void>((resolve) => {
      mock.method(console, "log", (message: string) => {
        if (message.includes("waiting")) resolve();
      });
    });
    mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
      assert.equal(String(input), urls[0]);
      calls.push({
        url: String(input),
        request: JSON.parse(String(init.body)),
      });
      return Promise.resolve(new Response(null, { status: 503 }));
    });
    const work = assert.rejects(
      retryWithRotation((client) => client.status(), urls, {
        signal: parent.signal,
        expectedNetwork: "cosmoshub-4",
        minRequestIntervalMs: 0,
        initialBackoffMs: 10000,
        totalTimeoutMs: 20000,
      }),
      /cancelled/,
    );
    await waiting;
    parent.abort();
    await work;
    await nextTurn();
    assert.equal(calls.length, 1);
  });

  it("cancels the pacing wait through the parent and never dispatches a late request", async () => {
    const parent = new AbortController();
    let initialized!: () => void;
    const ready = new Promise<void>((resolve) => {
      initialized = resolve;
    });
    const currentFetch = globalThis.fetch;
    mock.method(
      globalThis,
      "fetch",
      async (input: string, init: RequestInit) => {
        const result = await currentFetch(input, init);
        initialized();
        return result;
      },
    );
    const work = assert.rejects(
      retryWithRotation((client) => client.status(), [urls[0]], {
        signal: parent.signal,
        minRequestIntervalMs: 10000,
      }),
      /cancelled/,
    );
    await ready;
    await nextTurn();
    parent.abort();
    await work;
    await nextTurn();
    assert.deepEqual(
      calls.map(({ request }) => request.method),
      ["status"],
    );
  });

  const assertParentClosesTransport = async (
    stage: "initialization" | "body",
    useDeadline = false,
  ) => {
    const parent = new AbortController();
    let stalled!: () => void;
    const ready = new Promise<void>((resolve) => {
      stalled = resolve;
    });
    let closed!: () => void;
    const closeObserved = new Promise<void>((resolve) => {
      closed = resolve;
    });
    let requests = 0;
    const server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        requests++;
        const rpc: Request = JSON.parse(body);
        if (stage === "body" && rpc.method === "status") {
          response.end(
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: status() }),
          );
          return;
        }
        response.on("close", closed);
        if (stage === "body") response.write('{"jsonrpc":"2.0","result":');
        stalled();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    allowedLoopback = `http://127.0.0.1:${address.port}`;
    try {
      const work = assert.rejects(
        retryWithRotation(
          (client) =>
            client.abciQuery({
              path: "/synthetic",
              data: new Uint8Array(),
              height: 100,
            }),
          [allowedLoopback],
          {
            signal: parent.signal,
            deadlineMs: performance.now() + (useDeadline ? 100 : 10000),
            expectedNetwork: "cosmoshub-4",
            minRequestIntervalMs: 0,
          },
        ),
        useDeadline ? /deadline/ : /cancelled/,
      );
      await ready;
      if (!useDeadline) parent.abort(new Error("private-parent-reason"));
      await work;
      await closeObserved;
      assert.equal(
        requests,
        stage === "body" ? 2 : 1,
        "parent stop must prevent rotation/retries",
      );
    } finally {
      parent.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  it("parent cancellation closes real stalled initialization IO", async () => {
    await assertParentClosesTransport("initialization");
  });
  it("parent cancellation closes real stalled body IO", async () => {
    await assertParentClosesTransport("body");
  });
  it("an absolute parent deadline clips real stalled body IO across the full call", async () => {
    await assertParentClosesTransport("body", true);
  });
});
