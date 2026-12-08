import * as timers from "node:timers/promises";

import { RpcError } from "./rpc-errors";

interface EndpointQueue {
  previous: Promise<void>;
  lastStartedAt?: number;
}

const endpointQueues = new Map<string, EndpointQueue>();

const getRpcMinIntervalMs = (): number => {
  // Read after dotenv initialization, including when a client is used directly.
  const interval = Number(process.env.RPC_MIN_INTERVAL_MS ?? 0);
  if (!Number.isInteger(interval) || interval < 0 || interval > 2147483647)
    throw new RpcError({ kind: "configuration", retryable: false });
  return interval;
};

const waitForTurn = (previous: Promise<void>, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    });
    if (signal.aborted) abort();
  });

/** Space actual request starts across every client/retry using one endpoint. */
const paceRpcRequest = async <T>(
  url: string,
  intervalMs: number,
  signal: AbortSignal,
  request: () => Promise<T>,
): Promise<T> => {
  signal.throwIfAborted();
  if (intervalMs === 0) return request();

  const key = new URL(url);
  key.hash = "";
  const endpoint = key.toString();
  let queue = endpointQueues.get(endpoint);
  if (!queue) {
    queue = { previous: Promise.resolve() };
    endpointQueues.set(endpoint, queue);
  }
  const previous = queue.previous;
  let release!: () => void;
  queue.previous = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await waitForTurn(previous, signal);
    const wait =
      queue.lastStartedAt === undefined
        ? 0
        : queue.lastStartedAt + intervalMs - performance.now();
    if (wait > 0)
      await timers.setTimeout(Math.ceil(wait), undefined, { signal });
    signal.throwIfAborted();
    queue.lastStartedAt = performance.now();
    // Release the queue after dispatch, without waiting for the response/body.
    return request();
  } finally {
    // A canceled waiter must not let later requests overtake its predecessor.
    void previous.then(release);
  }
};

const resetRpcRequestPacing = (): void => endpointQueues.clear();

export { getRpcMinIntervalMs, paceRpcRequest, resetRpcRequestPacing };
