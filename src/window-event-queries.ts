import {
  fromRfc3339WithNanoseconds,
  toRfc3339WithNanoseconds,
} from "@cosmjs/tendermint-rpc";

import { CATCHUP_DEFAULTS } from "./catchup-config";
import {
  CatchupValidationError,
  COSMOSHUB_NETWORK,
  Fence,
  HeaderEvidence,
  parseExactTimestamp,
  parseGeneration,
  parseInteger,
  parseUuid,
  parseWindowIdentity,
  WindowIdentity,
} from "./catchup-types";
import { RpcError } from "./rpc-errors";
import { retryWithRotation, RetryWithRotationOptions } from "./utils";
import {
  collectBlockEvents,
  CollectedBlock,
  EventProtocol,
  WindowResourceLimitError,
  wireObject,
} from "./window-events";
import { WorkBudget } from "./work-budget";

export const WINDOW_QUERY_LIMITS = Object.freeze({
  responseBytes: 4 * 1024 * 1024,
  queries: 1000,
  retries: 3,
});

/** Floor public timestamps to milliseconds; keep all nine fractional digits in
 * audit. Round-trip validation rejects JS date rollover and truncated precision. */
export const prepareHeader = (
  value: unknown,
  requestedHeight: number,
): HeaderEvidence => {
  parseInteger(requestedHeight, "header height");
  const row = wireObject(value);
  const header = wireObject(wireObject(row.block).header);
  const hash = wireObject(row.block_id).hash;
  if (
    header.height !== String(requestedHeight) ||
    header.chain_id !== COSMOSHUB_NETWORK ||
    typeof header.time !== "string" ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/.test(
      header.time,
    ) ||
    !(
      hash === null ||
      hash === "" ||
      (typeof hash === "string" && /^[a-fA-F0-9]{64}$/.test(hash))
    )
  )
    throw new CatchupValidationError("header identity/time/hash");
  try {
    const date = fromRfc3339WithNanoseconds(header.time);
    const seconds = Math.floor(date.getTime() / 1000);
    const time = parseExactTimestamp({
      seconds: String(seconds),
      nanos:
        (date.getTime() - seconds * 1000) * 1000000 + (date.nanoseconds ?? 0),
    });
    const rfc3339 = toRfc3339WithNanoseconds(date);
    const fraction = header.time.match(/\.([0-9]+)Z$/)?.[1] ?? "";
    if (rfc3339 !== `${header.time.slice(0, 19)}.${fraction.padEnd(9, "0")}Z`)
      throw new CatchupValidationError("header time round trip");
    return {
      height: requestedHeight,
      networkId: COSMOSHUB_NETWORK,
      time,
      rfc3339,
      normalizedTime: date.toISOString(),
      hash: hash ? hash.toUpperCase() : null,
    };
  } catch {
    throw new CatchupValidationError("header timestamp");
  }
};

export const assertConsistentHeader = (
  actual: HeaderEvidence,
  previous: HeaderEvidence,
): void => {
  if (
    actual.height !== previous.height ||
    actual.networkId !== previous.networkId ||
    actual.time.seconds !== previous.time.seconds ||
    actual.time.nanos !== previous.time.nanos ||
    actual.normalizedTime !== previous.normalizedTime ||
    (actual.hash !== null &&
      previous.hash !== null &&
      actual.hash.toUpperCase() !== previous.hash.toUpperCase())
  )
    throw new CatchupValidationError("conflicting header identity/time");
};

export interface WindowEventQueries {
  readonly window: WindowIdentity;
  readonly fence: Fence;
  readonly block: (height: number) => Promise<CollectedBlock>;
  readonly header: (height: number) => Promise<HeaderEvidence>;
  readonly check: () => void;
  readonly now: () => number;
  readonly queryCount: () => number;
  readonly dispose: () => void;
}

interface WindowQueryOptions {
  readonly window: WindowIdentity;
  readonly fence: Fence;
  readonly budget: WorkBudget;
  readonly rpcUrls: string[];
  readonly rpc?: Pick<
    RetryWithRotationOptions,
    | "maxRetries"
    | "initialBackoffMs"
    | "attemptTimeoutMs"
    | "totalTimeoutMs"
    | "minRequestIntervalMs"
  >;
}

/** One window/fence/deadline session. Raw validation runs in the real bounded,
 * cancellable transport, not after SDK defaults have erased missing sources. */
export const createWindowEventQueries = (
  options: WindowQueryOptions,
): WindowEventQueries => {
  const window = Object.freeze(parseWindowIdentity(options.window));
  const fence = Object.freeze({
    ownerId: parseUuid(options.fence.ownerId, "event query owner"),
    generation: parseGeneration(options.fence.generation),
  });
  const maxRetries = parseInteger(
    options.rpc?.maxRetries ?? WINDOW_QUERY_LIMITS.retries,
    "event retries",
    0,
    WINDOW_QUERY_LIMITS.retries,
  );
  const lifetime = new AbortController();
  const abort = () => lifetime.abort();
  options.budget.signal.addEventListener("abort", abort, { once: true });
  if (options.budget.signal.aborted) abort();
  const rpcUrls = [...options.rpcUrls];
  let queries = 0;
  const check = () => {
    options.budget.check();
    if (lifetime.signal.aborted)
      throw new RpcError({ kind: "cancelled", retryable: false });
  };
  const query = async <T>(
    height: number,
    method: "block" | "block_results",
    decode: (value: unknown, protocol: EventProtocol) => T,
  ): Promise<T> => {
    check();
    parseInteger(
      height,
      "bounded event/header height",
      window.baseHeight,
      window.endHeight,
    );
    let result: T | undefined;
    let protocol: EventProtocol | undefined;
    let resourceError: WindowResourceLimitError | undefined;
    try {
      await retryWithRotation(
        async (client, signal) => {
          check();
          signal.throwIfAborted();
          result = undefined;
          if (++queries > WINDOW_QUERY_LIMITS.queries)
            throw new RpcError({ kind: "invalid-response", retryable: false });
          if (method === "block") await client.block(height);
          else await client.blockResults(height);
          check();
          signal.throwIfAborted();
        },
        rpcUrls,
        {
          ...options.rpc,
          maxRetries,
          minRequestIntervalMs:
            options.rpc?.minRequestIntervalMs ??
            CATCHUP_DEFAULTS.RPC_MIN_INTERVAL_MS,
          operation: method === "block" ? "block" : "blockResults",
          expectedNetwork: window.networkId,
          signal: lifetime.signal,
          deadlineMs: options.budget.deadlineMs,
          now: options.budget.now,
          maxResponseBytes: WINDOW_QUERY_LIMITS.responseBytes,
          validateResponse: (responseMethod, value) => {
            check();
            if (responseMethod === "status") {
              const version = wireObject(wireObject(value).node_info).version;
              protocol =
                typeof version === "string" && version.startsWith("0.37.")
                  ? "tendermint37"
                  : typeof version === "string" && version.startsWith("0.38.")
                  ? "comet38"
                  : typeof version === "string" && version.startsWith("1.")
                  ? "comet1"
                  : undefined;
              if (!protocol)
                throw new RpcError({
                  kind: "invalid-response",
                  retryable: false,
                });
            } else if (responseMethod === method) {
              if (!protocol)
                throw new RpcError({
                  kind: "invalid-response",
                  retryable: false,
                });
              try {
                result = decode(value, protocol);
              } catch (error) {
                if (error instanceof WindowResourceLimitError)
                  resourceError = error;
                if (error instanceof CatchupValidationError)
                  throw new RpcError({
                    kind: "invalid-response",
                    retryable: false,
                  });
                throw error;
              }
            }
            check();
          },
        },
      );
    } catch (error) {
      check();
      if (resourceError) throw resourceError;
      throw error;
    }
    check();
    if (result === undefined)
      throw new RpcError({ kind: "invalid-response", retryable: false });
    return result;
  };
  return {
    window,
    fence,
    check,
    now: options.budget.now,
    block: (height) =>
      query(height, "block_results", (value, protocol) =>
        collectBlockEvents(value, height, protocol),
      ),
    header: (height) =>
      query(height, "block", (value) => prepareHeader(value, height)),
    queryCount: () => queries,
    dispose: () => {
      options.budget.signal.removeEventListener("abort", abort);
      lifetime.abort();
    },
  };
};
