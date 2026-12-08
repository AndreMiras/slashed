import { createServer } from "node:http";
import { mock } from "node:test";
import { formatWithOptions } from "node:util";

import {
  Comet1Client,
  Comet38Client,
  CometClient,
  Tendermint37Client,
} from "@cosmjs/tendermint-rpc";
import assert from "assert";

import * as clients from "./clients";
import { RpcError } from "./rpc-errors";
import { resetRpcRequestPacing } from "./rpc-pacing";
import {
  getErrorStatus,
  isRateLimitError,
  isRetryableError,
  retryWithRotation,
} from "./utils";

const urls = [
  "https://a.fixture.test",
  "https://b.fixture.test",
  "https://c.fixture.test",
];
const fast = { initialBackoffMs: 0, sleep: async () => {} };
const httpError = (status: number) =>
  Object.assign(new Error("network fetch private-message"), {
    cause: { status, body: "private-body" },
  });
const clientFixture = (disconnect = () => {}) =>
  ({ disconnect }) as CometClient;
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const statusResult = (version = "0.37.5") => ({
  node_info: {
    id: "01",
    listen_addr: "tcp://fixture:26656",
    network: "fixture-1",
    version,
    channels: "",
    moniker: "fixture",
    other: {},
    protocol_version: { app: "1", block: "11", p2p: "8" },
  },
  sync_info: {
    latest_block_hash: "01",
    latest_app_hash: "02",
    latest_block_height: "10",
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
const rpcJson = (id: number | string, result: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id, result });
const fetchFixture = (
  fn: (
    url: string,
    request: { id: number; method: string },
    signal: AbortSignal,
  ) => Response | Promise<Response>,
) =>
  mock.method(globalThis, "fetch", async (input: string, init: RequestInit) =>
    fn(String(input), JSON.parse(String(init.body)), init.signal!),
  );

const withPacingClock = async (
  check: (advance: (ms: number) => Promise<void>) => Promise<void>,
) => {
  let clock = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
  mock.method(performance, "now", () => clock);
  try {
    await check(async (ms) => {
      clock += ms;
      mock.timers.tick(ms);
      await nextTurn();
    });
  } finally {
    mock.timers.reset();
  }
};

describe("RPC transient failures", () => {
  let logs: string[];
  let unhandled: unknown[];
  const onUnhandled = (error: unknown) => {
    unhandled.push(error);
  };
  beforeEach(() => {
    clients.resetRpcPool();
    resetRpcRequestPacing();
    logs = [];
    unhandled = [];
    process.on("unhandledRejection", onUnhandled);
    const record = (...args: unknown[]) => {
      logs.push(formatWithOptions({ depth: null }, ...args));
    };
    mock.method(console, "log", record);
    mock.method(console, "error", record);
  });
  afterEach(async () => {
    await nextTurn();
    process.removeListener("unhandledRejection", onUnhandled);
    mock.restoreAll();
    clients.resetRpcPool();
    resetRpcRequestPacing();
    assert.deepStrictEqual(
      unhandled,
      [],
      "no abandoned RPC promise may reject unhandled",
    );
  });

  it("classifies transient status/cause metadata before arbitrary message text", () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504])
      assert.strictEqual(isRetryableError(httpError(status)), true);
    for (const status of [400, 401, 403, 404, 410, 501])
      assert.strictEqual(isRetryableError(httpError(status)), false);
    assert.strictEqual(getErrorStatus(httpError(502)), 502);
    assert.strictEqual(isRateLimitError(httpError(429)), true);
    const network = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "UND_ERR_BODY_TIMEOUT" },
    });
    assert.strictEqual(isRetryableError(network), true);
    assert.strictEqual(
      isRetryableError({ cause: { cause: { code: "ECONNRESET" } } }),
      true,
    );
    assert.strictEqual(isRetryableError({ code: "EAI_AGAIN" }), true);
    assert.strictEqual(
      isRetryableError(
        Object.assign(new Error("fetch failed"), {
          cause: { code: "CERT_HAS_EXPIRED" },
        }),
      ),
      false,
    );
    assert.strictEqual(
      isRetryableError(new Error("height pruned; cannot fetch network state")),
      false,
    );
    assert.strictEqual(
      isRetryableError({
        code: -32603,
        message: "network timeout fetching pruned height",
      }),
      false,
    );
  });

  it("rotates a connection 502, blacklists its selected endpoint, and cleans up both SDK clients", async () => {
    const requested: string[] = [];
    const disconnected = mock.method(
      Tendermint37Client.prototype,
      "disconnect",
    );
    fetchFixture((url, request) => {
      requested.push(url);
      return url === urls[0]
        ? new Response("private-body", { status: 502 })
        : new Response(rpcJson(request.id, statusResult()));
    });
    const result = await retryWithRotation(
      (client) => client.status(),
      urls.slice(0, 2),
      fast,
    );
    assert.strictEqual(result.syncInfo.latestBlockHeight, 10);
    assert.deepStrictEqual(requested, [urls[0], urls[1], urls[1]]);
    assert.strictEqual(disconnected.mock.callCount(), 2);
    assert.strictEqual(clients.selectRpcEndpoint().url, urls[1]);
    assert.ok(
      logs.some((log) =>
        /connection rpc-1 attempt 1\/4: HTTP 502; retrying/.test(log),
      ),
    );
    assert.ok(logs.includes("Marked RPC endpoint rpc-1 as failed"));
  });

  it("cleans up an operation failure and rotates to a successful query", async () => {
    const disconnected: string[] = [];
    const connected: string[] = [];
    mock.method(clients, "getTendermintClient", async (url: string) => {
      connected.push(url);
      return clientFixture(() => {
        disconnected.push(url);
      });
    });
    let queries = 0;
    const result = await retryWithRotation(
      async () => {
        if (++queries === 1) throw httpError(503);
        return "ok";
      },
      urls,
      { ...fast, operation: "blockResults" },
    );
    assert.strictEqual(result, "ok");
    assert.deepStrictEqual(connected, urls.slice(0, 2));
    assert.deepStrictEqual(disconnected, connected);
    assert.ok(
      logs.some((log) => /blockResults operation rpc-1.*HTTP 503/.test(log)),
    );
    assert.strictEqual(clients.selectRpcEndpoint().url, urls[2]);
    assert.strictEqual(clients.selectRpcEndpoint().url, urls[1]);
  });

  it("does not retry or hide permanent failures when cleanup also throws", async () => {
    const connection = mock.method(clients, "getTendermintClient", async () =>
      clientFixture(() => {
        throw new Error("private-cleanup");
      }),
    );
    await assert.rejects(
      retryWithRotation(
        async () => {
          throw httpError(401);
        },
        urls,
        fast,
      ),
      (error: RpcError) => {
        assert.strictEqual(error.failure.status, 401);
        assert.match(
          error.message,
          /operation rpc-1 attempt 1\/4.*permanent failure/,
        );
        assert.doesNotMatch(
          formatWithOptions({ depth: null }, error),
          /private-/,
        );
        return true;
      },
    );
    assert.strictEqual(connection.mock.callCount(), 1);
    assert.ok(!logs.some((log) => log.includes("Marked RPC endpoint")));
    assert.strictEqual(
      await retryWithRotation(async () => "completed", urls, fast),
      "completed",
    );
    assert.strictEqual(connection.mock.callCount(), 2);
  });

  it("stops immediately on a structured JSON-RPC pruned-height error without leaking its message or data", async () => {
    const requests: string[] = [];
    fetchFixture((_url, request) => {
      requests.push(request.method);
      return new Response(
        request.method === "status"
          ? rpcJson(request.id, statusResult())
          : JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: {
                code: -32603,
                message: "private-message: network fetch pruned height",
                data: "private-body",
              },
            }),
      );
    });
    await assert.rejects(
      retryWithRotation<unknown>(
        (client) => client.blockResults(1),
        urls,
        fast,
      ),
      (error: RpcError) => {
        assert.strictEqual(error.failure.rpcCode, -32603);
        assert.match(error.message, /RPC code -32603; permanent failure/);
        assert.doesNotMatch(
          formatWithOptions({ depth: null }, error),
          /private-/,
        );
        return true;
      },
    );
    assert.deepStrictEqual(requests, ["status", "block_results"]);
  });

  it("retries interrupted successful response bodies using the structured network cause", async () => {
    const requested: string[] = [];
    const disconnected = mock.method(
      Tendermint37Client.prototype,
      "disconnect",
    );
    fetchFixture((url, request) => {
      requested.push(`${url}:${request.method}`);
      if (request.method === "status")
        return new Response(rpcJson(request.id, statusResult()));
      if (url === urls[0])
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(
                Object.assign(new TypeError("private-body"), {
                  cause: { code: "UND_ERR_SOCKET" },
                }),
              );
            },
          }),
        );
      return new Response(
        rpcJson(request.id, {
          response: { code: 0, height: "10", value: "AQ==" },
        }),
      );
    });
    const result = await retryWithRotation(
      (client) =>
        client.abciQuery({ path: "/fixture.read", data: new Uint8Array() }),
      urls,
      fast,
    );
    assert.deepStrictEqual(result.value, new Uint8Array([1]));
    assert.deepStrictEqual(requested, [
      `${urls[0]}:status`,
      `${urls[0]}:abci_query`,
      `${urls[1]}:status`,
      `${urls[1]}:abci_query`,
    ]);
    assert.strictEqual(disconnected.mock.callCount(), 2);
    assert.match(logs.join(" "), /operation rpc-1.*network UND_ERR_SOCKET/);
    assert.doesNotMatch(logs.join(" "), /private-/);
  });

  it("attributes concurrent and later connection failures to their own endpoints", async () => {
    const first = deferred<CometClient>();
    const second = deferred<CometClient>();
    const connected: string[] = [];
    mock.method(clients, "getTendermintClient", (url: string) => {
      connected.push(url);
      if (connected.length === 1) return first.promise;
      if (connected.length === 2) return second.promise;
      return Promise.resolve(clientFixture());
    });
    const a = retryWithRotation(async () => "a", urls, fast);
    const b = retryWithRotation(async () => "b", urls, fast);
    second.reject(httpError(502));
    assert.strictEqual(await b, "b");
    first.reject(httpError(503));
    assert.strictEqual(await a, "a");
    assert.deepStrictEqual(connected, [urls[0], urls[1], urls[2], urls[2]]);
    assert.deepStrictEqual(
      logs.filter((log) => log.startsWith("Marked RPC endpoint")),
      [
        "Marked RPC endpoint rpc-2 as failed",
        "Marked RPC endpoint rpc-1 as failed",
      ],
    );
    assert.strictEqual(clients.selectRpcEndpoint().url, urls[2]);
  });

  it("does not blacklist a stale earlier client when its next connection fails", async () => {
    const connected: string[] = [];
    mock.method(clients, "getTendermintClient", async (url: string) => {
      connected.push(url);
      if (connected.length === 2) throw httpError(502);
      return clientFixture();
    });
    let queries = 0;
    assert.strictEqual(
      await retryWithRotation(
        async () => {
          if (++queries === 1) throw httpError(504);
          return "ok";
        },
        urls,
        fast,
      ),
      "ok",
    );
    assert.deepStrictEqual(connected, urls);
    assert.deepStrictEqual(
      logs.filter((log) => log.startsWith("Marked RPC endpoint")),
      [
        "Marked RPC endpoint rpc-1 as failed",
        "Marked RPC endpoint rpc-2 as failed",
      ],
    );
  });

  it("exhausts four attempts with 1s/2s/4s backoff and resets a full blacklist", async () => {
    const delays: number[] = [];
    const connected: string[] = [];
    mock.method(clients, "getTendermintClient", async (url: string) => {
      connected.push(url);
      throw httpError(502);
    });
    await assert.rejects(
      retryWithRotation(async () => {}, urls.slice(0, 2), {
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
      /connection rpc-2 attempt 4\/4: HTTP 502; retries exhausted/,
    );
    assert.deepStrictEqual(delays, [1000, 2000, 4000]);
    assert.deepStrictEqual(connected, [urls[0], urls[1], urls[0], urls[1]]);
    assert.strictEqual(clients.selectRpcEndpoint().url, urls[0]);
    assert.strictEqual(clients.selectRpcEndpoint().url, urls[1]);
  });

  it("caps exponential backoff and counts delays against the total budget", async () => {
    let clock = 0;
    const delays: number[] = [];
    const connection = mock.method(clients, "getTendermintClient", async () => {
      throw httpError(429);
    });
    await assert.rejects(
      retryWithRotation(async () => {}, [urls[0]], {
        maxRetries: 10,
        initialBackoffMs: 10,
        maxBackoffMs: 15,
        totalTimeoutMs: 45,
        now: () => clock,
        sleep: async (ms) => {
          delays.push(ms);
          clock += ms;
        },
      }),
      /HTTP 429; backoff exceeds total budget/,
    );
    assert.deepStrictEqual(delays, [10, 15, 15]);
    assert.strictEqual(connection.mock.callCount(), 4);
  });

  it("starts no connection after backoff consumes the remaining total budget", async () => {
    let clock = 0;
    const connection = mock.method(clients, "getTendermintClient", async () => {
      throw httpError(502);
    });
    await assert.rejects(
      retryWithRotation(async () => {}, urls, {
        totalTimeoutMs: 100,
        initialBackoffMs: 10,
        now: () => clock,
        sleep: async () => {
          clock = 101;
        },
      }),
      /HTTP 502; total deadline exceeded/,
    );
    assert.strictEqual(connection.mock.callCount(), 1);
  });

  it("preserves SDK version selection, URL prefixes, and query credentials on requests", async () => {
    const endpoint =
      "https://user:private-password@fixture.test/private-path/?token=private-query";
    let version = "0.38.1";
    fetchFixture((url, request) => {
      assert.strictEqual(url, endpoint);
      return new Response(rpcJson(request.id, statusResult(version)));
    });
    assert.strictEqual(
      await retryWithRotation(
        async (client) => client instanceof Comet38Client,
        [endpoint],
        fast,
      ),
      true,
    );
    version = "1.0.0";
    assert.strictEqual(
      await retryWithRotation(
        async (client) => client instanceof Comet1Client,
        [endpoint],
        fast,
      ),
      true,
    );
    assert.doesNotMatch(logs.join(" "), /private-|user:|fixture\.test/);
  });

  it("renders private transport causes safely through the top-level console.error path", async () => {
    const secretUrl =
      "https://private-user:private-password@fixture.test/private-path?token=private-query";
    mock.method(clients, "getTendermintClient", async () => {
      throw Object.assign(new Error(secretUrl + " private-message"), {
        cause: {
          status: 502,
          body: "private-body",
          cause: new Error(secretUrl),
        },
      });
    });
    await assert.rejects(
      retryWithRotation(async () => {}, [secretUrl], fast),
      (error: RpcError) => {
        console.error(error); // Exactly how indexer.ts renders its final failure.
        assert.strictEqual(getErrorStatus(error), 502);
        assert.strictEqual(isRetryableError(error), true);
        assert.doesNotMatch(JSON.stringify(error), /private-|fixture\.test/);
        return true;
      },
    );
    assert.match(
      logs.join(" "),
      /connection rpc-1 attempt 4\/4: HTTP 502; retries exhausted/,
    );
    assert.doesNotMatch(logs.join(" "), /private-|fixture\.test/);
  });

  it("disposes a late acquired client without starting a query or leaking a late rejection", async () => {
    const late = deferred<CometClient>();
    const disconnected = mock.fn();
    const query = mock.fn(async () => {});
    let signal!: AbortSignal;
    const connection = mock.method(
      clients,
      "getTendermintClient",
      (_url: string, attemptSignal: AbortSignal) => {
        signal = attemptSignal;
        return late.promise;
      },
    );
    await assert.rejects(
      retryWithRotation(query, urls, {
        ...fast,
        maxRetries: 0,
        attemptTimeoutMs: 5,
      }),
      /connection.*attempt deadline exceeded; retries exhausted/,
    );
    assert.strictEqual(signal.aborted, true);
    late.resolve(clientFixture(disconnected));
    await nextTurn();
    assert.strictEqual(disconnected.mock.callCount(), 1);
    assert.strictEqual(query.mock.callCount(), 0);

    const rejection = deferred<CometClient>();
    connection.mock.mockImplementation(() => rejection.promise);
    await assert.rejects(
      retryWithRotation(query, urls, {
        ...fast,
        maxRetries: 0,
        attemptTimeoutMs: 5,
      }),
      /attempt deadline exceeded/,
    );
    rejection.reject(new Error("private-late-rejection"));
    await nextTurn();
  });

  it("shares one deadline between connection and operation instead of restarting its timer", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const disconnected = mock.fn();
    const pending = deferred<void>();
    let signal!: AbortSignal;
    let queried = false;
    mock.method(
      clients,
      "getTendermintClient",
      async (_url: string, attemptSignal: AbortSignal) => {
        signal = attemptSignal;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return clientFixture(disconnected);
      },
    );
    try {
      const result = assert.rejects(
        retryWithRotation(
          async () => {
            queried = true;
            return pending.promise;
          },
          urls,
          { ...fast, maxRetries: 0, attemptTimeoutMs: 80 },
        ),
        /operation.*attempt deadline exceeded/,
      );
      mock.timers.tick(40);
      await nextTurn();
      assert.strictEqual(queried, true);
      mock.timers.tick(40);
      await result;
      assert.strictEqual(signal.aborted, true);
      assert.strictEqual(disconnected.mock.callCount(), 1);
      pending.reject(new Error("private-late-operation"));
      await nextTurn();
    } finally {
      mock.timers.reset();
    }
  });

  it("paces initialization and concurrent operations through one shared endpoint budget", async () => {
    await withPacingClock(async (advance) => {
      const starts: number[] = [];
      fetchFixture((_url, request) => {
        const now = performance.now();
        const tooSoon = starts.length > 0 && now - starts.at(-1)! < 50;
        starts.push(now);
        return tooSoon
          ? new Response(null, { status: 429 })
          : new Response(rpcJson(request.id, statusResult()));
      });
      const results = Promise.all([
        retryWithRotation((client) => client.status(), [urls[0]], {
          ...fast,
          minRequestIntervalMs: 50,
        }),
        retryWithRotation((client) => client.status(), [urls[0]], {
          ...fast,
          minRequestIntervalMs: 50,
        }),
      ]);
      await nextTurn();
      assert.deepStrictEqual(starts, [0]);
      await advance(50);
      await advance(50);
      await advance(50);
      assert.ok(
        (await results).every(
          (status) => status.syncInfo.latestBlockHeight === 10,
        ),
      );
      assert.deepStrictEqual(starts, [0, 50, 100, 150]);
      assert.ok(!logs.some((log) => log.includes("429")));
    });
  });

  it("paces separate endpoints independently", async () => {
    await withPacingClock(async (advance) => {
      const starts: Record<string, number[]> = {};
      fetchFixture((url, request) => {
        (starts[url] ??= []).push(performance.now());
        return new Response(rpcJson(request.id, statusResult()));
      });
      const a = await clients.getTendermintClient(
        urls[0],
        new AbortController().signal,
        50,
      );
      const b = await clients.getTendermintClient(
        urls[1],
        new AbortController().signal,
        50,
      );
      const queries = Promise.all([a.status(), b.status()]);
      await nextTurn();
      assert.deepStrictEqual(starts, { [urls[0]]: [0], [urls[1]]: [0] });
      await advance(50);
      await queries;
      assert.deepStrictEqual(starts, {
        [urls[0]]: [0, 50],
        [urls[1]]: [0, 50],
      });
      a.disconnect();
      b.disconnect();
    });
  });

  it("retains endpoint spacing after a failed connection and blacklist reset", async () => {
    await withPacingClock(async (advance) => {
      const starts: number[] = [];
      fetchFixture((_url, request) => {
        starts.push(performance.now());
        return starts.length === 1
          ? new Response(null, { status: 502 })
          : new Response(rpcJson(request.id, statusResult()));
      });
      const result = retryWithRotation((client) => client.status(), [urls[0]], {
        ...fast,
        minRequestIntervalMs: 50,
      });
      await nextTurn();
      await advance(50);
      await advance(50);
      assert.strictEqual((await result).syncInfo.latestBlockHeight, 10);
      assert.deepStrictEqual(starts, [0, 50, 100]);
    });
  });

  it("cancels a queued client without consuming a slot or overtaking an earlier request", async () => {
    await withPacingClock(async (advance) => {
      const starts: number[] = [];
      fetchFixture((_url, request) => {
        starts.push(performance.now());
        return new Response(rpcJson(request.id, statusResult()));
      });
      const first = await clients.getTendermintClient(
        urls[0],
        new AbortController().signal,
        50,
      );
      const active = first.status();
      const controller = new AbortController();
      const canceled = assert.rejects(
        clients.getTendermintClient(urls[0], controller.signal, 50),
        RpcError,
      );
      await nextTurn();
      controller.abort();
      await canceled;
      const following = clients.getTendermintClient(
        urls[0],
        new AbortController().signal,
        50,
      );
      await advance(49);
      assert.deepStrictEqual(starts, [0]);
      await advance(1);
      await active;
      assert.deepStrictEqual(starts, [0, 50]);
      await advance(50);
      const last = await following;
      assert.deepStrictEqual(starts, [0, 50, 100]);
      first.disconnect();
      last.disconnect();
    });
  });

  it("counts pacing waits against the total RPC deadline and starts no late request", async () => {
    await withPacingClock(async (advance) => {
      const starts: number[] = [];
      fetchFixture((_url, request) => {
        starts.push(performance.now());
        return new Response(rpcJson(request.id, statusResult()));
      });
      const first = await clients.getTendermintClient(
        urls[0],
        new AbortController().signal,
        50,
      );
      const rejected = assert.rejects(
        retryWithRotation((client) => client.status(), [urls[0]], {
          ...fast,
          maxRetries: 0,
          attemptTimeoutMs: 100,
          totalTimeoutMs: 20,
          minRequestIntervalMs: 50,
        }),
        /connection.*total deadline exceeded/,
      );
      await nextTurn();
      await advance(20);
      await rejected;
      await advance(100);
      assert.deepStrictEqual(starts, [0]);
      first.disconnect();
    });
  });

  const assertStalledTransport = async (
    stage: "initialization" | "request" | "body" | "error-body",
    totalOnly = false,
  ) => {
    let stalled = 0;
    let closed = 0;
    const requestedPaths: string[] = [];
    const disconnected = mock.method(
      Tendermint37Client.prototype,
      "disconnect",
    );
    const server = createServer((request, response) => {
      requestedPaths.push(request.url ?? "");
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const rpc = JSON.parse(body);
        if (
          stage !== "initialization" &&
          stage !== "error-body" &&
          rpc.method === "status"
        ) {
          response.end(rpcJson(rpc.id, statusResult()));
          return;
        }
        stalled++;
        response.on("close", () => {
          closed++;
        });
        if (stage === "body" || stage === "error-body") {
          response.writeHead(stage === "body" ? 200 : 502, {
            "Content-Type": "application/json",
          });
          response.write('{"jsonrpc":"2.0","result":');
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const started = performance.now();
    try {
      await assert.rejects(
        retryWithRotation(
          (client) =>
            client.abciQuery({
              path: "/fixture.read",
              data: new Uint8Array(),
              prove: false,
              height: 10,
            }),
          [
            `http://127.0.0.1:${address.port}/private-prefix?token=private-query`,
          ],
          {
            ...fast,
            maxRetries: 1,
            attemptTimeoutMs: totalOnly ? 1000 : 80,
            totalTimeoutMs: totalOnly ? 80 : 1000,
            operation: "abciQuery",
          },
        ),
        totalOnly
          ? /connection.*total deadline exceeded/
          : stage === "error-body"
          ? /connection.*attempt 2\/2: HTTP 502; retries exhausted/
          : new RegExp(
              `${
                stage === "initialization" ? "connection" : "operation"
              }.*attempt 2/2: attempt deadline exceeded; retries exhausted`,
            ),
      );
      assert.ok(performance.now() - started < 900);
      for (let turn = 0; closed < stalled && turn < 40; turn++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert.strictEqual(stalled, totalOnly ? 1 : 2);
      assert.strictEqual(
        closed,
        stalled,
        "native fetch must close every stalled request/body",
      );
      assert.strictEqual(disconnected.mock.callCount(), stalled);
      assert.ok(
        requestedPaths.every(
          (path) => path === "/private-prefix?token=private-query",
        ),
      );
      assert.doesNotMatch(logs.join(" "), /private-/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  };

  it("aborts stalled SDK initialization on every bounded attempt", async () => {
    await assertStalledTransport("initialization");
  });
  it("aborts stalled operation headers and disconnects every acquired client", async () => {
    await assertStalledTransport("request");
  });
  it("aborts real stalled response bodies, without abandoned network requests", async () => {
    await assertStalledTransport("body");
  });
  it("cancels stalled error bodies immediately while preserving the HTTP status", async () => {
    await assertStalledTransport("error-body");
  });
  it("clips a stalled attempt to the total-call deadline", async () => {
    await assertStalledTransport("initialization", true);
  });
});
