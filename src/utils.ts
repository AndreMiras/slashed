/**
 * Generic utility functions.
 */
import { setTimeout as interruptibleSleep } from "node:timers/promises";

import { sha256 } from "@cosmjs/crypto";
import { fromBase64, fromBech32, toBech32 } from "@cosmjs/encoding";
import { CometClient } from "@cosmjs/tendermint-rpc";
import assert from "assert";

import {
  disconnectRpcClient,
  getTendermintClient,
  RpcClientOptions,
  selectRpcEndpoint,
} from "./clients";
import {
  classifyRpcError,
  getErrorStatus,
  isRateLimitError,
  isRetryableError,
  RpcError,
  RpcErrorContext,
} from "./rpc-errors";
import { getRpcMinIntervalMs } from "./rpc-pacing";

/**
 * Handles HTTP error response, raises an exception on non OK status.
 */
const handleHttpError = async (response: Response, consoleError = true) => {
  if (!response.ok) {
    const bodyText = await response.text();
    const errorMessage = `${response.status} ${response.statusText} (${response.url}): ${bodyText}`;
    if (consoleError) console.error(errorMessage);
    throw new Error(errorMessage);
  }
};

const retry = async <T>(fn: () => Promise<T>, retries = 3): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    console.error(error);
    if (retries > 0) {
      return await retry(fn, retries - 1);
    } else {
      throw error;
    }
  }
};

/**
 * Options for retry with rotation
 */
export interface RetryWithRotationOptions extends RpcClientOptions {
  readonly signal?: AbortSignal;
  maxRetries?: number;
  initialBackoffMs?: number;
  backoffMultiplier?: number;
  maxBackoffMs?: number;
  /** Shared by connection/version detection and the query, including bodies. */
  attemptTimeoutMs?: number;
  /** Includes all attempts and backoff. */
  totalTimeoutMs?: number;
  /** Shared per endpoint, including initialization and concurrent operations. */
  minRequestIntervalMs?: number;
  operation?: RpcErrorContext["operation"];
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Abort the real transport; the race also guards late SDK/client callbacks. */
const runRpcAttempt = async <T>(
  fn: (client: CometClient, signal: AbortSignal) => Promise<T>,
  url: string,
  timeoutMs: number,
  minRequestIntervalMs: number,
  onConnected: () => void,
  parentSignal: AbortSignal,
  clientOptions: RpcClientOptions,
): Promise<T> => {
  const controller = new AbortController();
  const deadlineError = new RpcError({ kind: "deadline", retryable: true });
  let client: CometClient | undefined;
  const timeout = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      {
        once: true,
      },
    );
  });
  const abort = () => controller.abort(parentSignal.reason);
  parentSignal.addEventListener("abort", abort, { once: true });
  if (parentSignal.aborted) abort();
  const timer = setTimeout(
    () => controller.abort(deadlineError),
    Math.ceil(timeoutMs),
  );
  const work = async () => {
    controller.signal.throwIfAborted();
    const acquired = await getTendermintClient(
      url,
      controller.signal,
      minRequestIntervalMs,
      clientOptions,
    );
    if (controller.signal.aborted) {
      // A late acquisition must never start another query or escape cleanup.
      disconnectRpcClient(acquired);
      throw deadlineError;
    }
    client = acquired;
    onConnected();
    return fn(client, controller.signal);
  };
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", abort);
    controller.abort();
    if (client) disconnectRpcClient(client);
  }
};

/** Bounded retries for existing read-only RPC calls, with attempt-local URLs. */
const retryWithRotation = async <T>(
  fn: (client: CometClient, signal: AbortSignal) => Promise<T>,
  rpcUrls: string[],
  options: RetryWithRotationOptions = {},
): Promise<T> => {
  const now = options.now ?? (() => performance.now());
  if (options.deadlineMs !== undefined && !Number.isFinite(options.deadlineMs))
    throw new RpcError({ kind: "configuration", retryable: false });
  const controller = new AbortController();
  const abort = () =>
    controller.abort(new RpcError({ kind: "cancelled", retryable: false }));
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const deadlineMs = Math.min(
    now() + (options.totalTimeoutMs ?? 360000),
    options.deadlineMs ?? Infinity,
  );
  const timer =
    options.deadlineMs === undefined
      ? undefined
      : setTimeout(
          () =>
            controller.abort(
              new RpcError({ kind: "deadline", retryable: false }),
            ),
          Math.min(2147483647, Math.max(0, Math.ceil(deadlineMs - now()))),
        );
  try {
    return await retryRpcCalls(fn, rpcUrls, {
      ...options,
      now,
      deadlineMs,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    controller.abort();
  }
};

const waitForRpcRetry = async (
  ms: number,
  signal: AbortSignal,
  sleep: NonNullable<RetryWithRotationOptions["sleep"]>,
) => {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([sleep(ms, signal), cancelled]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", abort);
  }
};

const retryRpcCalls = async <T>(
  fn: (client: CometClient, signal: AbortSignal) => Promise<T>,
  rpcUrls: string[],
  options: RetryWithRotationOptions & {
    signal: AbortSignal;
    deadlineMs: number;
  },
): Promise<T> => {
  const {
    maxRetries = 3,
    initialBackoffMs = 1000,
    backoffMultiplier = 2,
    maxBackoffMs = 30000,
    attemptTimeoutMs = 90000,
    totalTimeoutMs = 360000,
    minRequestIntervalMs = getRpcMinIntervalMs(),
    operation = "query",
    now = () => performance.now(),
    sleep = async (ms, signal) => {
      await interruptibleSleep(ms, undefined, { signal });
    },
  } = options;

  if (
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    !Number.isInteger(minRequestIntervalMs) ||
    minRequestIntervalMs < 0 ||
    minRequestIntervalMs > 2147483647 ||
    ![initialBackoffMs, maxBackoffMs].every(
      (ms) => Number.isFinite(ms) && ms >= 0,
    ) ||
    ![attemptTimeoutMs, totalTimeoutMs].every(
      (ms) => Number.isFinite(ms) && ms > 0 && ms <= 2147483647,
    ) ||
    !Number.isFinite(backoffMultiplier) ||
    backoffMultiplier < 1
  )
    throw new RpcError({ kind: "configuration", retryable: false });

  const deadline = options.deadlineMs;
  let backoffMs = Math.min(initialBackoffMs, maxBackoffMs);
  let lastError = new RpcError(
    { kind: "deadline", retryable: true },
    {
      operation,
      phase: "selection",
      endpoint: "unselected",
      attempt: 0,
      maxAttempts: maxRetries + 1,
      reason: "total deadline exceeded",
    },
  );

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    options.signal.throwIfAborted();
    if (now() >= deadline) {
      throw new RpcError(lastError.failure, {
        ...lastError.context!,
        reason: "total deadline exceeded",
      });
    }
    let endpoint: ReturnType<typeof selectRpcEndpoint> | undefined;
    let phase: RpcErrorContext["phase"] = "selection";
    try {
      endpoint = selectRpcEndpoint(rpcUrls);
      phase = "connection";
      const attemptDeadline = Math.min(now() + attemptTimeoutMs, deadline);
      const remaining = attemptDeadline - now();
      if (remaining <= 0)
        throw new RpcError({ kind: "deadline", retryable: true });
      const result = await runRpcAttempt(
        fn,
        endpoint.url,
        remaining,
        minRequestIntervalMs,
        () => {
          if (now() >= attemptDeadline)
            throw new RpcError({ kind: "deadline", retryable: true });
          phase = "operation";
        },
        options.signal,
        { ...options, deadlineMs: attemptDeadline },
      );
      // Timers cannot interrupt synchronous SDK decoding or a blocked event loop.
      options.signal.throwIfAborted();
      if (now() >= attemptDeadline)
        throw new RpcError({ kind: "deadline", retryable: true });
      return result;
    } catch (error) {
      options.signal.throwIfAborted();
      const failure = classifyRpcError(error);
      if (failure.retryable) endpoint?.markFailed();
      const remaining = deadline - now();
      const reason: RpcErrorContext["reason"] = !failure.retryable
        ? "permanent failure"
        : remaining <= 0
        ? "total deadline exceeded"
        : attempt > maxRetries
        ? "retries exhausted"
        : backoffMs >= remaining
        ? "backoff exceeds total budget"
        : "retrying";
      lastError = new RpcError(failure, {
        operation,
        phase,
        endpoint: endpoint?.label ?? "unselected",
        attempt,
        maxAttempts: maxRetries + 1,
        reason,
      });
      console.error(lastError.message);
      if (reason !== "retrying") throw lastError;
      console.log(`RPC ${operation}: waiting ${backoffMs}ms before retry`);
      await waitForRpcRetry(backoffMs, options.signal, sleep);
      backoffMs = Math.min(backoffMs * backoffMultiplier, maxBackoffMs);
    }
  }
  throw lastError;
};

const pubKeyToSha256 = (pubKey: string): Uint8Array => {
  const ed25519PubkeyRaw = fromBase64(pubKey);
  return sha256(ed25519PubkeyRaw).slice(0, 20);
};

const pubKeyToBench32 = (prefix: string, pubKey: string): string => {
  const addressData = pubKeyToSha256(pubKey);
  const bech32Address = toBech32(prefix, addressData);
  return bech32Address;
};

const operatorAddressToAccount = (address: string): string => {
  const { prefix, data } = fromBech32(address);
  const subPrefix = prefix.replace("valoper", "");
  return toBech32(subPrefix, data);
};

/**
 * Helper function to get an environment variable.
 * Asserts that the variable is defined and returns its value.
 *
 * @param {string} varName - The name of the environment variable.
 * @returns {string} - The value of the environment variable.
 */
const getEnvVariable = (varName: string): string => {
  const value = process.env[varName];
  assert.ok(value, `${varName} environment variable is required.`);
  return value;
};

/**
 * Format milliseconds into a human-readable duration string.
 */
const formatDuration = (ms: number): string => {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
};

/**
 * Calculate and format ETA based on elapsed time and progress.
 */
const formatEta = (
  elapsedMs: number,
  completed: number,
  total: number,
): string => {
  if (completed === 0) return "calculating...";
  const msPerItem = elapsedMs / completed;
  const remaining = total - completed;
  const etaMs = msPerItem * remaining;
  return formatDuration(etaMs);
};

export {
  formatDuration,
  formatEta,
  getEnvVariable,
  getErrorStatus,
  handleHttpError,
  isRateLimitError,
  isRetryableError,
  operatorAddressToAccount,
  pubKeyToBench32,
  pubKeyToSha256,
  retry,
  retryWithRotation,
};
