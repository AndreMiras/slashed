/** Only allowlisted metadata crosses the RPC error/logging boundary. */
interface RpcFailure {
  kind:
    | "http"
    | "network"
    | "deadline"
    | "cancelled"
    | "rpc"
    | "configuration"
    | "invalid-response"
    | "unknown";
  retryable: boolean;
  status?: number;
  code?: string;
  rpcCode?: number;
}

interface RpcErrorContext {
  operation: "status" | "block" | "blockResults" | "abciQuery" | "query";
  phase: "selection" | "connection" | "operation";
  endpoint: string;
  attempt: number;
  maxAttempts: number;
  reason:
    | "retrying"
    | "permanent failure"
    | "retries exhausted"
    | "total deadline exceeded"
    | "backoff exceeds total budget";
}

const describeFailure = (failure: RpcFailure): string => {
  if (failure.status !== undefined) return `HTTP ${failure.status}`;
  if (failure.code) return `network ${failure.code}`;
  if (failure.rpcCode !== undefined) return `RPC code ${failure.rpcCode}`;
  return failure.kind === "deadline"
    ? "attempt deadline exceeded"
    : failure.kind;
};

class RpcError extends Error {
  constructor(
    readonly failure: RpcFailure,
    readonly context?: RpcErrorContext,
  ) {
    const detail = describeFailure(failure);
    super(
      context
        ? `RPC ${context.operation} ${context.phase} ${context.endpoint} attempt ${context.attempt}/${context.maxAttempts}: ${detail}; ${context.reason}`
        : `RPC ${detail}`,
    );
    this.name = "RpcError";
    Object.setPrototypeOf(this, new.target.prototype);
    // Deliberately do not retain the original error, stack, body, or cause.
  }
}

const errorChain = (error: unknown): Record<string, unknown>[] => {
  const chain: Record<string, unknown>[] = [];
  let current = error;
  while (typeof current === "object" && current !== null && chain.length < 8) {
    const record = current as Record<string, unknown>;
    if (chain.includes(record)) break;
    chain.push(record);
    current = record.cause;
  }
  return chain;
};

const getErrorStatus = (error: unknown): number | null => {
  if (error instanceof RpcError) return error.failure.status ?? null;
  const status = errorChain(error).find(
    ({ status }) =>
      Number.isInteger(status) &&
      Number(status) >= 100 &&
      Number(status) <= 599,
  )?.status;
  return typeof status === "number" ? status : null;
};

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const PERMANENT_NETWORK_CODES = new Set([
  "ENOTFOUND",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
  "ERR_INVALID_URL",
]);

const classifyRpcError = (error: unknown): RpcFailure => {
  if (error instanceof RpcError) return error.failure;
  const status = getErrorStatus(error);
  // HTTP status wins over body/message text, including permanent 4xx responses.
  if (status !== null) {
    return {
      kind: "http",
      status,
      // Match the REST policy for request timeout and Too Early as well as 5xx.
      retryable: [408, 425, 429, 500, 502, 503, 504].includes(status),
    };
  }
  const chain = errorChain(error);
  const rpcCode = chain.find(({ code }) => typeof code === "number")?.code;
  if (typeof rpcCode === "number" && Number.isFinite(rpcCode))
    return { kind: "rpc", rpcCode, retryable: false };
  const code = chain.find(({ code }) => typeof code === "string")?.code;
  if (typeof code === "string") {
    return TRANSIENT_NETWORK_CODES.has(code)
      ? { kind: "network", code, retryable: true }
      : PERMANENT_NETWORK_CODES.has(code)
      ? { kind: "configuration", code, retryable: false }
      : { kind: "configuration", retryable: false };
  }
  if (chain.some(({ name }) => name === "TimeoutError"))
    return { kind: "deadline", retryable: true };
  // Narrow compatibility fallback for transports without structured causes.
  // Never search arbitrary RPC messages/bodies for words like "fetch".
  if (
    error instanceof Error &&
    /^(fetch failed|network error|network request failed|socket hang up)$/i.test(
      error.message,
    )
  )
    return { kind: "network", retryable: true };
  return { kind: "unknown", retryable: false };
};

const isRateLimitError = (error: unknown): boolean =>
  getErrorStatus(error) === 429;
const isRetryableError = (error: unknown): boolean =>
  classifyRpcError(error).retryable;

export {
  classifyRpcError,
  getErrorStatus,
  isRateLimitError,
  isRetryableError,
  RpcError,
};
export type { RpcErrorContext };
