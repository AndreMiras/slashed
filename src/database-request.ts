import { AsyncLocalStorage } from "node:async_hooks";

import { PostgrestError, PostgrestSingleResponse } from "@supabase/supabase-js";

import { classifyRpcError } from "./rpc-errors";
import { WorkBudgetError } from "./work-budget";

interface DatabaseFetchDetails {
  status?: number;
  requestId?: string;
  transportCause?: string;
}

export interface DatabaseRequestDetails {
  readonly operation: string;
  readonly elapsedMs: number;
  readonly status: number;
  readonly requestId?: string;
  readonly postgrestCode?: string;
  readonly statementTimeout?: true;
  readonly transportCause?: string;
  readonly abortReason?: WorkBudgetError["kind"] | "aborted";
}

// The SDK drops response headers and reduces fetch errors to text. Keep only
// safe diagnostics, scoped to a single query even when the client is shared.
const activeRequest = new AsyncLocalStorage<DatabaseFetchDetails>();

const transportCause = (error: unknown) => {
  const { kind, code } = classifyRpcError(error);
  return code ?? kind;
};

export const fetchWithDatabaseDiagnostics: typeof fetch = async (
  input,
  init,
) => {
  const request = activeRequest.getStore();
  if (!request) return fetch(input, init);
  try {
    const response = await fetch(input, init);
    const requestId = response.headers.get("sb-request-id");
    request.status = response.status;
    request.requestId =
      requestId && /^[a-zA-Z0-9_-]{1,128}$/.test(requestId)
        ? requestId
        : undefined;
    request.transportCause = undefined;
    return response;
  } catch (error) {
    request.status = undefined;
    request.requestId = undefined;
    request.transportCause = transportCause(error);
    throw error;
  }
};

export const isNoRowsError = (error?: PostgrestError | null): boolean =>
  error?.code === "PGRST116" && error.details === "The result contains 0 rows";

const abortReason = (
  signal?: AbortSignal,
): DatabaseRequestDetails["abortReason"] => {
  if (!signal?.aborted) return;
  return signal.reason instanceof WorkBudgetError
    ? signal.reason.kind
    : "aborted";
};

export const observeDatabaseRequest = async <T>(
  operation: string,
  send: () => PromiseLike<PostgrestSingleResponse<T>>,
  signal?: AbortSignal,
) => {
  const started = performance.now();
  const fetchDetails: DatabaseFetchDetails = {};
  let response: PostgrestSingleResponse<T> | undefined;
  try {
    response = await activeRequest.run(fetchDetails, async () => await send());
  } catch (error) {
    fetchDetails.transportCause ??= transportCause(error);
  }
  const code = response?.error?.code;
  const postgrestCode =
    typeof code === "string" && /^[A-Z0-9]{5,12}$/.test(code)
      ? code
      : undefined;
  const details: DatabaseRequestDetails = {
    operation,
    elapsedMs: Math.round(performance.now() - started),
    status: fetchDetails.status ?? response?.status ?? 0,
    requestId: fetchDetails.requestId,
    postgrestCode,
    statementTimeout:
      postgrestCode === "57014" &&
      response?.error?.message ===
        "canceling statement due to statement timeout"
        ? true
        : undefined,
    transportCause:
      fetchDetails.transportCause ??
      (response?.status === 0 && fetchDetails.status !== undefined
        ? "response_processing"
        : undefined),
    abortReason: abortReason(signal),
  };
  return { response, details };
};
