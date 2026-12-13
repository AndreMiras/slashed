import { setTimeout as sleep } from "node:timers/promises";

import { fromBase64, fromBech32 } from "@cosmjs/encoding";

import { linkAbortSignals } from "./abort-signal";
import { ChainMetadata } from "./chain-metadata";
import { CosmosValidator } from "./types";

const VALIDATORS_ROUTE = "/cosmos/staking/v1beta1/validators";
const NODE_INFO_ROUTE = "/cosmos/base/tendermint/v1beta1/node_info";
const BLOCK_HEIGHT_HEADER = "x-cosmos-block-height";

const DEFAULT_OPTIONS = {
  requestTimeoutMs: 8000,
  operationTimeoutMs: 120000,
  maxAttempts: 3,
  maxPages: 200,
  fetch,
  sleep: async (ms: number, signal?: AbortSignal) => {
    await sleep(ms, undefined, { signal });
  },
  now: Date.now,
  log: console.log,
};
type ValidatorRestOptions = typeof DEFAULT_OPTIONS & {
  readonly signal?: AbortSignal;
  /** Absolute deadline on the supplied now() clock. */
  readonly deadlineMs?: number;
  readonly wallNow?: () => number;
};

export class RestCancelledError extends Error {
  constructor() {
    super("Validator REST parent cancelled or expired");
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
const checkParent = (options: ValidatorRestOptions) => {
  if (
    options.signal?.aborted ||
    (options.deadlineMs !== undefined && options.now() >= options.deadlineMs)
  )
    throw new RestCancelledError();
};

class RestError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly retryAfterMs = 0,
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const providerOrigin = (value: string): string => {
  try {
    return new URL(value).origin;
  } catch {
    return "invalid-url";
  }
};

const restUrl = (base: string, route: string): URL => {
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    url.pathname = `${url.pathname.replace(/\/+$/, "")}${route}`;
    return url;
  } catch {
    throw new RestError("invalid REST base URL");
  }
};

const retryAfter = (value: string | null, now: number): number => {
  if (!value) return 0;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? 0 : Math.max(0, timestamp - now);
};

const readJsonResponse = async (
  response: Response,
  now: number,
): Promise<unknown> => {
  if (!response.ok) {
    throw new RestError(
      `HTTP ${response.status}`,
      [408, 425, 429, 500, 502, 503, 504].includes(response.status),
      retryAfter(response.headers.get("retry-after"), now),
    );
  }
  const contentType = response.headers.get("content-type");
  if (
    contentType &&
    !/^(application\/(?:[\w.-]+\+)?json)(?:\s*;|$)/i.test(contentType)
  ) {
    throw new RestError("expected JSON content type");
  }
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new RestError("malformed JSON response");
    throw error;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValidator = (
  value: unknown,
  prefix: string,
): value is CosmosValidator => {
  if (
    !isRecord(value) ||
    typeof value.operator_address !== "string" ||
    !isRecord(value.description) ||
    typeof value.description.moniker !== "string" ||
    !isRecord(value.consensus_pubkey) ||
    value.consensus_pubkey["@type"] !== "/cosmos.crypto.ed25519.PubKey" ||
    typeof value.consensus_pubkey.key !== "string"
  ) {
    return false;
  }
  try {
    const address = fromBech32(value.operator_address);
    return (
      address.prefix === `${prefix}valoper` &&
      address.data.length === 20 &&
      fromBase64(value.consensus_pubkey.key).length === 32
    );
  } catch {
    return false;
  }
};

const requestJsonOnce = async (
  url: URL,
  deadline: number,
  options: ValidatorRestOptions,
  height?: string,
): Promise<{ data: unknown; headers: Headers }> => {
  const remaining = deadline - options.now();
  checkParent(options);
  if (remaining <= 0) throw new RestError("provider deadline exceeded");
  // Native fetch applies this signal to both headers and body consumption.
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.ceil(Math.min(options.requestTimeoutMs, remaining))),
  );
  const linked = linkAbortSignals([timeout, options.signal]);
  const signal = linked.signal;
  let response: Response | undefined;
  try {
    response = await options.fetch(url, {
      signal,
      headers: {
        Accept: "application/json",
        ...(height ? { [BLOCK_HEIGHT_HEADER]: height } : {}),
      },
    });
    const data = await readJsonResponse(
      response,
      (options.wallNow ?? options.now)(),
    );
    checkParent(options);
    if (options.now() >= deadline)
      throw new RestError("provider deadline exceeded");
    return { data, headers: response.headers };
  } catch (error) {
    if (response && !response.bodyUsed)
      void response.body?.cancel().catch(() => {});
    checkParent(options);
    // Transport errors and bodies may contain credentials; use our own text.
    throw error instanceof RestError
      ? error
      : new RestError(
          signal.aborted
            ? "request deadline exceeded"
            : "transport/body failure",
          true,
        );
  } finally {
    linked.dispose();
  }
};

const waitBeforeRetry = async (
  failure: RestError,
  attempt: number,
  deadline: number,
  options: ValidatorRestOptions,
): Promise<void> => {
  if (!failure.retryable || attempt === options.maxAttempts) throw failure;
  const delay = Math.max(
    Math.min(1000 * 2 ** (attempt - 1), 10000),
    failure.retryAfterMs,
  );
  // Leave this provider instead of shortening Retry-After or using fallback time.
  if (delay > 10000 || delay >= deadline - options.now()) throw failure;
  checkParent(options);
  if (!options.signal) await options.sleep(delay);
  else {
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new RestCancelledError());
      options.signal!.addEventListener("abort", abort, { once: true });
    });
    try {
      await Promise.race([options.sleep(delay, options.signal), cancelled]);
    } finally {
      options.signal.removeEventListener("abort", abort);
    }
  }
  checkParent(options);
};

const requestJson = async (
  url: URL,
  deadline: number,
  options: ValidatorRestOptions,
  height?: string,
): Promise<{ data: unknown; headers: Headers }> => {
  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    try {
      return await requestJsonOnce(url, deadline, options, height);
    } catch (error) {
      if (!(error instanceof RestError)) throw error;
      await waitBeforeRetry(error, attempt, deadline, options);
    }
  }
  throw new RestError("request attempts exhausted");
};

const verifyProvider = async (
  base: string,
  chainId: string,
  deadline: number,
  options: ValidatorRestOptions,
): Promise<void> => {
  const { data } = await requestJson(
    restUrl(base, NODE_INFO_ROUTE),
    deadline,
    options,
  );
  if (
    !isRecord(data) ||
    !isRecord(data.default_node_info) ||
    data.default_node_info.network !== chainId
  ) {
    throw new RestError("chain identity mismatch or missing node info");
  }
};

const enumerateValidators = async (
  base: string,
  prefix: string,
  deadline: number,
  options: ValidatorRestOptions,
): Promise<CosmosValidator[]> => {
  const url = restUrl(base, VALIDATORS_ROUTE);
  url.searchParams.delete("pagination.offset");
  url.searchParams.delete("pagination.key");
  url.searchParams.set("pagination.limit", "100");
  url.searchParams.set("pagination.count_total", "false");
  const validators: CosmosValidator[] = [];
  const addresses = new Set<string>();
  const keys = new Set<string>();
  let height: string | undefined;
  for (let page = 0; page < options.maxPages; page++) {
    checkParent(options);
    const { data, headers } = await requestJson(url, deadline, options, height);
    if (
      !isRecord(data) ||
      !Array.isArray(data.validators) ||
      !isRecord(data.pagination) ||
      !(
        data.pagination.next_key === null ||
        typeof data.pagination.next_key === "string"
      )
    ) {
      throw new RestError("invalid validators/pagination envelope");
    }
    // grpc-gateway prefixes response metadata; some proxies expose it directly.
    const responseHeight =
      headers.get(`grpc-metadata-${BLOCK_HEIGHT_HEADER}`) ??
      headers.get(BLOCK_HEIGHT_HEADER);
    if (responseHeight !== null && !/^[1-9]\d*$/.test(responseHeight))
      throw new RestError("invalid block height");
    if (height && responseHeight !== height)
      throw new RestError("block height changed or missing");
    if (page === 0) height = responseHeight ?? undefined;
    for (const validator of data.validators) {
      if (!isValidator(validator, prefix))
        throw new RestError("invalid validator metadata");
      if (addresses.has(validator.operator_address))
        throw new RestError("duplicate validator; pagination did not advance");
      addresses.add(validator.operator_address);
      validators.push(validator);
    }
    const nextKey = data.pagination.next_key;
    if (!nextKey) {
      if (!validators.length)
        throw new RestError("empty validator enumeration");
      return validators;
    }
    if (data.validators.length === 0 || keys.has(nextKey))
      throw new RestError("pagination did not advance");
    keys.add(nextKey);
    url.searchParams.set("pagination.key", nextKey);
  }
  throw new RestError("pagination page limit exceeded");
};

/** Restart pagination on failover, reserving time for every untried provider. */
const fetchAllValidators = async (
  chain: ChainMetadata,
  restUrls: string[],
  options: Partial<ValidatorRestOptions> = {},
): Promise<CosmosValidator[]> => {
  const settings = { ...DEFAULT_OPTIONS, ...options };
  checkParent(settings);
  const deadline = Math.min(
    settings.now() + settings.operationTimeoutMs,
    settings.deadlineMs ?? Infinity,
  );
  const failures: string[] = [];
  const providers = Array.from(new Set(restUrls));
  for (let index = 0; index < providers.length; index++) {
    const startedAt = settings.now();
    if (startedAt >= deadline) break;
    // Verification, pages, retries and backoff all use the same provider budget.
    const providerDeadline =
      startedAt +
      Math.floor((deadline - startedAt) / (providers.length - index));
    const base = providers[index];
    const provider = providerOrigin(base);
    let stage = "provider verification";
    try {
      await verifyProvider(base, chain.chain_id, providerDeadline, settings);
      stage = "validators";
      const validators = await enumerateValidators(
        base,
        chain.bech32_prefix ?? "",
        providerDeadline,
        settings,
      );
      settings.log(
        `${chain.chain_name}: loaded ${validators.length} validators from ${provider}`,
      );
      return validators;
    } catch (error) {
      if (!(error instanceof RestError)) throw error;
      const failure = `${chain.chain_name} ${provider} ${stage}: ${error.message}`;
      failures.push(failure);
      settings.log(`Leaving REST provider: ${failure}`);
    }
  }
  throw new Error(
    `No verified validator REST for chain ${chain.chain_name}: ${
      failures.join("; ") || "no endpoints or operation deadline exceeded"
    }`,
  );
};

export { fetchAllValidators };
