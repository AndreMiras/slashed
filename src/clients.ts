/**
 * RPC endpoint selection and cancellable Tendermint client setup.
 */
import { isJsonRpcErrorResponse, parseJsonRpcResponse } from "@cosmjs/json-rpc";
import {
  Comet1Client,
  Comet38Client,
  CometClient,
  RpcClient,
  Tendermint37Client,
} from "@cosmjs/tendermint-rpc";

import { classifyRpcError, RpcError } from "./rpc-errors";
import { getRpcMinIntervalMs, paceRpcRequest } from "./rpc-pacing";

/**
 * Pool of RPC endpoints with round-robin rotation
 */
interface RpcClientPool {
  urls: string[];
  currentIndex: number;
  failedInCurrentRound: Set<string>;
}

/**
 * Global RPC client pool state
 */
let rpcPool: RpcClientPool | null = null;

/**
 * Initialize the RPC client pool with URLs from config
 */
const initializeRpcPool = (urls: string[]): RpcClientPool => {
  return {
    urls,
    currentIndex: 0,
    failedInCurrentRound: new Set(),
  };
};

/**
 * Get the next available RPC URL using round-robin strategy.
 * Skips URLs that have failed in the current round.
 * Resets failed set if all URLs have been tried.
 */
const getNextRpcUrl = (pool: RpcClientPool): string | null => {
  const availableUrls = pool.urls.filter(
    (url) => !pool.failedInCurrentRound.has(url),
  );

  // If all URLs failed, reset and try again
  if (availableUrls.length === 0) {
    console.log("All RPC URLs failed in this round, resetting blacklist");
    pool.failedInCurrentRound.clear();
    pool.currentIndex = 0;
  }

  // Find next available URL using round-robin
  let attempts = 0;
  while (attempts < pool.urls.length) {
    const url = pool.urls[pool.currentIndex];
    pool.currentIndex = (pool.currentIndex + 1) % pool.urls.length;

    if (!pool.failedInCurrentRound.has(url)) {
      return url;
    }

    attempts++;
  }

  return null;
};

/**
 * Mark an RPC URL as failed (temporarily blacklisted for this round)
 */
const markRpcUrlFailed = (pool: RpcClientPool, url: string): void => {
  pool.failedInCurrentRound.add(url);
  console.log(
    `Marked RPC endpoint rpc-${pool.urls.indexOf(url) + 1} as failed`,
  );
  console.log(
    `Remaining available URLs: ${
      pool.urls.length - pool.failedInCurrentRound.size
    }`,
  );
};

/**
 * Select synchronously, before connection, and capture this pool/URL per attempt.
 * A concurrent selection or pool reset cannot change the failure attribution.
 */
const selectRpcEndpoint = (urls?: string[]) => {
  // Initialize pool if needed
  if (!rpcPool && urls) {
    rpcPool = initializeRpcPool(urls);
  }

  if (!rpcPool) {
    throw new Error("RPC pool not initialized");
  }

  const pool = rpcPool;
  const url = getNextRpcUrl(pool);
  if (!url) {
    throw new Error("No available RPC URLs");
  }

  const label = `rpc-${pool.urls.indexOf(url) + 1}`;
  console.log(`Connecting to RPC endpoint ${label}`);
  return { url, label, markFailed: () => markRpcUrlFailed(pool, url) };
};

/**
 * CosmJS 0.38's connectComet/HttpClient cannot take an external abort signal.
 * Use the SDK's RpcClient extension point so one attempt signal covers version
 * detection, requests, and response consumption. No error bodies are read.
 */
const createRpcTransport = (
  url: string,
  signal: AbortSignal,
  minRequestIntervalMs: number,
): RpcClient => {
  try {
    if (!["http:", "https:"].includes(new URL(url).protocol)) throw new Error();
  } catch {
    throw new RpcError({ kind: "configuration", retryable: false });
  }
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const requestSignal = controller.signal;
  return {
    disconnect: () => {
      signal.removeEventListener("abort", abort);
      controller.abort();
    },
    execute: async (request) => {
      requestSignal.throwIfAborted();
      const response = await paceRpcRequest(
        url,
        minRequestIntervalMs,
        requestSignal,
        () =>
          fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(request),
            signal: requestSignal,
          }),
      );
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new RpcError(classifyRpcError({ status: response.status }));
      }
      let data: unknown;
      try {
        data = await response.json();
      } catch (error) {
        if (requestSignal.aborted) throw requestSignal.reason;
        if (error instanceof SyntaxError)
          throw new RpcError({ kind: "invalid-response", retryable: false });
        throw error;
      }
      let parsed;
      try {
        parsed = parseJsonRpcResponse(data);
      } catch {
        throw new RpcError({ kind: "invalid-response", retryable: false });
      }
      if (isJsonRpcErrorResponse(parsed)) {
        throw new RpcError({
          kind: "rpc",
          rpcCode: parsed.error.code,
          retryable: false,
        });
      }
      return parsed;
    },
  };
};

const disconnectRpcClient = (client: CometClient): void => {
  try {
    client.disconnect();
  } catch {
    // Cleanup cannot replace an operation failure or retry a successful query.
    console.error("RPC client cleanup failed");
  }
};

const getTendermintClient = async (
  url: string,
  signal: AbortSignal,
  minRequestIntervalMs = getRpcMinIntervalMs(),
): Promise<CometClient> => {
  const transport = createRpcTransport(url, signal, minRequestIntervalMs);
  const provisional = Tendermint37Client.create(transport);
  try {
    const version = (await provisional.status()).nodeInfo.version;
    signal.throwIfAborted();
    // Match connectComet's version selection. The new facade takes ownership of
    // the same transport; disconnecting the provisional facade would abort it.
    if (version.startsWith("0.38.")) return Comet38Client.create(transport);
    if (version.startsWith("1.")) return Comet1Client.create(transport);
    return provisional;
  } catch (error) {
    disconnectRpcClient(provisional);
    throw new RpcError(classifyRpcError(error));
  }
};

/**
 * Reset the RPC pool (useful for testing)
 */
const resetRpcPool = (): void => {
  rpcPool = null;
};

export {
  disconnectRpcClient,
  getTendermintClient,
  resetRpcPool,
  selectRpcEndpoint,
};
