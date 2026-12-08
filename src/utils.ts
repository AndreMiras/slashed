/**
 * Generic utility functions.
 */
import { sha256 } from "@cosmjs/crypto";
import { fromBase64, fromBech32, toBech32 } from "@cosmjs/encoding";
import { CometClient } from "@cosmjs/tendermint-rpc";
import assert from "assert";

import {
  disconnectRpcClient,
  getTendermintClient,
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
interface RetryWithRotationOptions {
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
  sleep?: (ms: number) => Promise<void>;
}

/** Abort the real transport; the race also guards late SDK/client callbacks. */
const runRpcAttempt = async <T>(
  fn: (client: CometClient) => Promise<T>,
  url: string,
  timeoutMs: number,
  minRequestIntervalMs: number,
  onConnected: () => void,
): Promise<T> => {
  const controller = new AbortController();
  const deadlineError = new RpcError({ kind: "deadline", retryable: true });
  let client: CometClient | undefined;
  const timeout = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(deadlineError), {
      once: true,
    });
  });
  const timer = setTimeout(
    () => controller.abort(deadlineError),
    Math.ceil(timeoutMs),
  );
  const work = async () => {
    const acquired = await getTendermintClient(
      url,
      controller.signal,
      minRequestIntervalMs,
    );
    if (controller.signal.aborted) {
      // A late acquisition must never start another query or escape cleanup.
      disconnectRpcClient(acquired);
      throw deadlineError;
    }
    client = acquired;
    onConnected();
    return fn(client);
  };
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (client) disconnectRpcClient(client);
  }
};

/** Bounded retries for existing read-only RPC calls, with attempt-local URLs. */
const retryWithRotation = async <T>(
  fn: (client: CometClient) => Promise<T>,
  rpcUrls: string[],
  options: RetryWithRotationOptions = {},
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
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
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

  const deadline = now() + totalTimeoutMs;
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
    if (now() >= deadline) {
      throw new RpcError(lastError.failure, {
        ...lastError.context!,
        reason: "total deadline exceeded",
      });
    }
    let endpoint: ReturnType<typeof selectRpcEndpoint> | undefined;
    let phase: RpcErrorContext["phase"] = "selection";
    try {
      endpoint = selectRpcEndpoint(attempt === 1 ? rpcUrls : undefined);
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
      );
      // Timers cannot interrupt synchronous SDK decoding or a blocked event loop.
      if (now() >= attemptDeadline)
        throw new RpcError({ kind: "deadline", retryable: true });
      return result;
    } catch (error) {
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
      await sleep(backoffMs);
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
