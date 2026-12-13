import { toBech32 } from "@cosmjs/encoding";
import assert from "assert";

import { chainAlias, ChainMetadata, getChainInfo } from "./chain-metadata";
import supportedChains from "./chains";
import { fetchAllValidators } from "./validator-rest";

const chain: ChainMetadata = {
  chain_name: "fixture",
  chain_id: "fixture-1",
  bech32_prefix: "fixture",
};
const validator = (id: number) => ({
  operator_address: toBech32("fixturevaloper", new Uint8Array(20).fill(id)),
  consensus_pubkey: {
    "@type": "/cosmos.crypto.ed25519.PubKey",
    key: Buffer.alloc(32, id).toString("base64"),
  },
  description: { moniker: `validator ${id}` },
});
const json = (data: unknown) =>
  new Response(JSON.stringify(data), {
    headers: {
      "content-type": "application/json",
      "grpc-metadata-x-cosmos-block-height": "100",
    },
  });
const page = (
  ids: number[],
  next_key: string | null = null,
  total = ids.length,
) =>
  json({
    validators: ids.map(validator),
    pagination: { next_key, total: String(total) },
  });
const info = (network = chain.chain_id) =>
  json({ default_node_info: { network } });
const isInfo = (url: URL) => url.pathname.endsWith("/node_info");
const cursor = (url: URL) => url.searchParams.get("pagination.key") ?? "";
const defaults = { log: () => {}, sleep: async () => {} };
const waitForAbort = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });

// Every request is intercepted, including provider verification. No environment,
// public provider, production credential, or database is used by these tests.
const mockFetch =
  (
    fn: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  ): typeof fetch =>
  async (input, init) =>
    fn(new URL(String(input)), init);

describe("validator REST", () => {
  it("has verified identity metadata for every deployed chain, including Nois and Gravity", () => {
    for (const name of supportedChains) {
      const metadata = getChainInfo(chainAlias(name));
      assert.ok(
        metadata?.chain_id &&
          metadata.bech32_prefix &&
          metadata.apis?.rest?.length,
      );
    }
    assert.strictEqual(getChainInfo("nois")?.chain_id, "nois-1");
    assert.strictEqual(getChainInfo("nois")?.bech32_prefix, "nois");
    assert.strictEqual(
      getChainInfo(chainAlias("gravity"))?.chain_id,
      "gravity-bridge-3",
    );
  });

  [410, 429].forEach((status) => {
    it(`preserves HTTP ${status} without a competing or failing body read`, async () => {
      let reads = 0;
      const response = new Response("private body marker", { status });
      response.json = async () => {
        reads++;
        throw new Error("body already read");
      };
      response.text = async () => {
        reads++;
        throw new Error("body already read");
      };
      const logs: string[] = [];
      await assert.rejects(
        fetchAllValidators(
          chain,
          ["https://provider.test/private-path?key=private-query"],
          {
            ...defaults,
            maxAttempts: 1,
            log: (message) => logs.push(message),
            fetch: mockFetch((url) => (isInfo(url) ? info() : response)),
          },
        ),
        (error: Error) => {
          assert.match(error.message, new RegExp(`HTTP ${status}`));
          assert.match(
            error.message,
            /fixture https:\/\/provider.test validators/,
          );
          assert.doesNotMatch(error.message, /private-|body already read/);
          return true;
        },
      );
      assert.strictEqual(reads, 0);
      assert.doesNotMatch(logs.join(" "), /private-|body already read/);
    });
  });

  const invalidResponses = [
    [
      "HTML",
      () =>
        new Response("<!DOCTYPE html>private body", {
          headers: { "content-type": "text/html" },
        }),
      /expected JSON content type/,
    ],
    [
      "malformed JSON",
      () =>
        new Response("<private body>", {
          headers: { "content-type": "application/json" },
        }),
      /malformed JSON response/,
    ],
    [
      "missing validators",
      () => json({ pagination: { next_key: null } }),
      /invalid validators\/pagination envelope/,
    ],
    [
      "missing pagination",
      () => json({ validators: [validator(1)] }),
      /invalid validators\/pagination envelope/,
    ],
    [
      "invalid validator",
      () => json({ validators: [{}], pagination: { next_key: null } }),
      /invalid validator metadata/,
    ],
    [
      "wrong address prefix",
      () =>
        json({
          validators: [
            {
              ...validator(1),
              operator_address: toBech32("othervaloper", new Uint8Array(20)),
            },
          ],
          pagination: { next_key: null },
        }),
      /invalid validator metadata/,
    ],
    ["empty enumeration", () => page([]), /empty validator enumeration/],
  ] as const;
  invalidResponses.forEach(([label, response, expected]) => {
    it(`rejects ${label}`, async () => {
      await assert.rejects(
        fetchAllValidators(chain, ["https://provider.test"], {
          ...defaults,
          fetch: mockFetch((url) => (isInfo(url) ? info() : response())),
        }),
        expected,
      );
    });
  });

  it("preserves base URL configuration and follows cursors at the first page's block height", async () => {
    const calls: URL[] = [];
    const result = await fetchAllValidators(
      chain,
      ["https://provider.test/proxy/fixture/?token=fixture-only"],
      {
        ...defaults,
        fetch: mockFetch((url, init) => {
          calls.push(url);
          assert.ok(url.pathname.startsWith("/proxy/fixture/cosmos/"));
          assert.strictEqual(url.searchParams.get("token"), "fixture-only");
          if (isInfo(url)) return info();
          const height = new Headers(init?.headers).get(
            "x-cosmos-block-height",
          );
          assert.strictEqual(height, cursor(url) ? "100" : null);
          assert.strictEqual(url.searchParams.has("pagination.offset"), false);
          assert.strictEqual(
            url.searchParams.get("pagination.count_total"),
            "false",
          );
          // Cosmos cursor pages report total=0 even though the snapshot total is 2.
          return cursor(url) ? page([2], null, 0) : page([1], "a+/=", 2);
        }),
      },
    );
    assert.strictEqual(result.length, 2);
    assert.deepStrictEqual(calls.filter((url) => !isInfo(url)).map(cursor), [
      "",
      "a+/=",
    ]);
  });

  it("does not require stable totals when a provider omits the block height", async () => {
    const result = await fetchAllValidators(chain, ["https://a.test"], {
      ...defaults,
      fetch: mockFetch((url, init) => {
        if (isInfo(url)) return info();
        assert.strictEqual(
          new Headers(init?.headers).has("x-cosmos-block-height"),
          false,
        );
        const response = cursor(url)
          ? page([2, 3], null, 3)
          : page([1], "next", 2);
        response.headers.delete("grpc-metadata-x-cosmos-block-height");
        return response;
      }),
    });
    assert.deepStrictEqual(result, [validator(1), validator(2), validator(3)]);
  });

  it("rejects a provider that changes the pinned block height", async () => {
    await assert.rejects(
      fetchAllValidators(chain, ["https://a.test"], {
        ...defaults,
        fetch: mockFetch((url) => {
          if (isInfo(url)) return info();
          const response = cursor(url)
            ? page([2], null, 0)
            : page([1], "next", 2);
          if (cursor(url))
            response.headers.set("grpc-metadata-x-cosmos-block-height", "101");
          return response;
        }),
      }),
      /block height changed or missing/,
    );
  });

  it("retries interrupted successful response bodies with bounded backoff", async () => {
    let attempts = 0;
    const delays: number[] = [];
    const result = await fetchAllValidators(chain, ["https://a.test"], {
      ...defaults,
      sleep: async (ms) => {
        delays.push(ms);
      },
      fetch: mockFetch((url) => {
        if (isInfo(url)) return info();
        attempts++;
        return attempts === 1
          ? new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new TypeError("fixture disconnect"));
                },
              }),
            )
          : page([1]);
      }),
    });
    assert.strictEqual(result.length, 1);
    assert.strictEqual(attempts, 2);
    assert.deepStrictEqual(delays, [1000]);
  });

  [
    { header: "2", delay: 2000 },
    { header: "Tue, 01 Dec 2026 20:00:02 GMT", delay: 2000 },
    { header: "not-a-date", delay: 1000 },
  ].forEach(({ header, delay }) => {
    it(`retries only the throttled page with Retry-After ${header}`, async () => {
      const cursors: string[] = [];
      const delays: number[] = [];
      let throttled = false;
      await fetchAllValidators(chain, ["https://provider.test"], {
        ...defaults,
        now: () => Date.parse("2026-12-01T20:00:00Z"),
        sleep: async (ms) => {
          delays.push(ms);
        },
        fetch: mockFetch((url) => {
          if (isInfo(url)) return info();
          const current = Number(cursor(url));
          cursors.push(cursor(url));
          if (current === 1 && !throttled) {
            throttled = true;
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": header },
            });
          }
          return page(
            [current + 1],
            current < 2 ? String(current + 1) : null,
            3,
          );
        }),
      });
      assert.deepStrictEqual(cursors, ["", "1", "1", "2"]);
      assert.deepStrictEqual(delays, [delay]);
    });
  });

  it("leaves a long Retry-After provider without retrying early, and re-verifies failover", async () => {
    const calls: string[] = [];
    const result = await fetchAllValidators(
      chain,
      ["https://a.test", "https://wrong.test", "https://b.test"],
      {
        ...defaults,
        sleep: async () => {
          assert.fail("must not shorten Retry-After");
        },
        fetch: mockFetch((url) => {
          calls.push(url.host + (isInfo(url) ? ":verify" : ":validators"));
          if (isInfo(url))
            return info(
              url.host === "wrong.test" ? "another-chain" : chain.chain_id,
            );
          return url.host === "a.test"
            ? new Response(null, {
                status: 429,
                headers: { "retry-after": "3600" },
              })
            : page([2]);
        }),
      },
    );
    assert.strictEqual(
      result[0].operator_address,
      validator(2).operator_address,
    );
    assert.deepStrictEqual(calls, [
      "a.test:verify",
      "a.test:validators",
      "wrong.test:verify",
      "b.test:verify",
      "b.test:validators",
    ]);
  });

  it("bounds transient attempts with exponential backoff and discards partial pages on failover", async () => {
    const calls: string[] = [];
    const delays: number[] = [];
    const result = await fetchAllValidators(
      chain,
      ["https://a.test", "https://b.test"],
      {
        ...defaults,
        sleep: async (ms) => {
          delays.push(ms);
        },
        fetch: mockFetch((url, init) => {
          calls.push(`${url.host}:${isInfo(url) ? "verify" : cursor(url)}`);
          if (isInfo(url)) return info();
          if (url.host === "b.test") {
            assert.strictEqual(
              new Headers(init?.headers).has("x-cosmos-block-height"),
              false,
            );
            const response = page([9]);
            response.headers.set("grpc-metadata-x-cosmos-block-height", "200");
            return response;
          }
          return !cursor(url)
            ? page([1], "next", 2)
            : new Response(null, { status: 503 });
        }),
      },
    );
    assert.deepStrictEqual(delays, [1000, 2000]);
    assert.deepStrictEqual(calls, [
      "a.test:verify",
      "a.test:",
      "a.test:next",
      "a.test:next",
      "a.test:next",
      "b.test:verify",
      "b.test:",
    ]);
    assert.deepStrictEqual(
      result.map((v) => v.operator_address),
      [validator(9).operator_address],
    );
  });

  it("bounds transport failures and excludes raw transport credentials from diagnostics", async () => {
    let attempts = 0;
    await assert.rejects(
      fetchAllValidators(chain, ["https://a.test/secret-path?secret-query"], {
        ...defaults,
        fetch: mockFetch(() => {
          attempts++;
          throw new Error(
            "https://user:password@a.test/secret-path?secret-query",
          );
        }),
      }),
      (error: Error) => {
        assert.match(error.message, /transport\/body failure/);
        assert.doesNotMatch(error.message, /password|secret-|user:/);
        return true;
      },
    );
    assert.strictEqual(attempts, 3);
  });

  const stalledResponses = [
    { stage: "headers", respond: waitForAbort },
    {
      stage: "body",
      respond: (signal: AbortSignal) => {
        const response = json({});
        response.json = () => waitForAbort(signal);
        return response;
      },
    },
  ];
  stalledResponses.forEach(({ stage, respond }) => {
    it(`bounds stalled ${stage} and aborts each attempt`, async () => {
      const signals: AbortSignal[] = [];
      await assert.rejects(
        fetchAllValidators(chain, ["https://a.test"], {
          ...defaults,
          requestTimeoutMs: 5,
          maxAttempts: 2,
          fetch: mockFetch((_url, init) => {
            const signal = init!.signal!;
            signals.push(signal);
            return respond(signal);
          }),
        }),
        /request deadline exceeded/,
      );
      assert.strictEqual(signals.length, 2);
      assert.ok(signals.every((signal) => signal.aborted));
    });
  });

  [
    { stage: "verification", stalls: isInfo },
    { stage: "pagination", stalls: (url: URL) => Boolean(cursor(url)) },
  ].forEach(({ stage, stalls }) => {
    it(`reaches a healthy fallback when ${stage} stalls`, async () => {
      const signals: AbortSignal[] = [];
      const result = await fetchAllValidators(
        chain,
        ["https://stalled.test", "https://healthy.test"],
        {
          ...defaults,
          operationTimeoutMs: 300,
          requestTimeoutMs: 1000,
          fetch: mockFetch((url, init) => {
            if (url.host === "healthy.test") {
              assert.strictEqual(cursor(url), "");
              assert.strictEqual(
                new Headers(init?.headers).has("x-cosmos-block-height"),
                false,
              );
              return isInfo(url) ? info() : page([9]);
            }
            if (stalls(url)) {
              signals.push(init!.signal!);
              return waitForAbort(init!.signal!);
            }
            return isInfo(url) ? info() : page([1], "next", 2);
          }),
        },
      );
      assert.deepStrictEqual(result, [validator(9)]);
      assert.strictEqual(signals.length, 1);
      assert.ok(signals[0].aborted);
    });
  });

  it("honors the overall deadline and does not start another provider after it", async () => {
    let clock = 0;
    const hosts: string[] = [];
    await assert.rejects(
      fetchAllValidators(chain, ["https://a.test", "https://b.test"], {
        ...defaults,
        operationTimeoutMs: 100,
        now: () => clock,
        fetch: mockFetch((url) => {
          hosts.push(url.host);
          clock = 101;
          return new Response(null, { status: 503 });
        }),
      }),
      /HTTP 503/,
    );
    assert.deepStrictEqual(hosts, ["a.test"]);
  });

  it("parent cancellation aborts actual startup headers/body and interruptible retry waits", async () => {
    for (const phase of ["headers", "body", "backoff"]) {
      const stop = new AbortController();
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let actualSignal: AbortSignal | undefined;
      const work = fetchAllValidators(chain, ["https://a.test"], {
        ...defaults,
        signal: stop.signal,
        sleep: async (_ms, signal) => {
          actualSignal = signal;
          entered();
          return waitForAbort(signal!);
        },
        fetch: mockFetch((_url, init) => {
          actualSignal = init!.signal!;
          if (phase === "backoff") return new Response(null, { status: 503 });
          if (phase === "headers") {
            entered();
            return waitForAbort(actualSignal);
          }
          const response = info();
          response.json = async () => {
            entered();
            return waitForAbort(actualSignal!);
          };
          return response;
        }),
      });
      const rejected = assert.rejects(work, /parent cancelled or expired/);
      await started;
      stop.abort();
      await rejected;
      assert.equal(actualSignal?.aborted, true);
    }
  });

  it("clips startup to a monotonic parent and charges synchronous decoding before another page", async () => {
    let clock = 0;
    let reads = 0;
    await assert.rejects(
      fetchAllValidators(chain, ["https://a.test"], {
        ...defaults,
        deadlineMs: 100,
        now: () => clock,
        fetch: mockFetch((url) => {
          reads++;
          if (isInfo(url)) return info();
          const response = page([1], "next");
          const decode = response.json.bind(response);
          response.json = async () => {
            const data = await decode();
            clock = 101;
            return data;
          };
          return response;
        }),
      }),
      /parent cancelled or expired/,
    );
    assert.equal(reads, 2);
  });

  it("accepts fractional monotonic deadlines and aborts stalled startup IO", async () => {
    let actualSignal: AbortSignal | undefined;
    const started = performance.now();
    await assert.rejects(
      fetchAllValidators(chain, ["https://a.test"], {
        ...defaults,
        now: () => performance.now(),
        deadlineMs: started + 25.5,
        fetch: mockFetch((_url, init) => {
          actualSignal = init!.signal!;
          return waitForAbort(actualSignal);
        }),
      }),
    );
    assert.ok(actualSignal?.aborted);
    assert.ok(performance.now() - started < 250);
  });

  const invalidPages = [
    {
      name: "duplicate validator",
      pages: () => [page([1], "next"), page([1])],
      expected: /duplicate validator/,
    },
    {
      name: "repeated cursor",
      pages: () => [page([1], "same"), page([2], "same")],
      expected: /pagination did not advance/,
    },
    {
      name: "too many pages",
      pages: () => [page([1], "next"), page([2], "more")],
      expected: /page limit exceeded/,
    },
  ];
  invalidPages.forEach(({ name, pages, expected }) => {
    it(`rejects ${name}`, async () => {
      const responses = pages();
      await assert.rejects(
        fetchAllValidators(chain, ["https://a.test"], {
          ...defaults,
          maxPages: 2,
          fetch: mockFetch((url) => {
            if (isInfo(url)) return info();
            return responses.shift()!;
          }),
        }),
        expected,
      );
    });
  });
});
