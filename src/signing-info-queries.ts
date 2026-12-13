import { createHash } from "node:crypto";

import { CometClient } from "@cosmjs/tendermint-rpc";
import { BinaryReader } from "cosmjs-types/binary";
import {
  QuerySigningInfoRequest,
  QuerySigningInfoResponse,
  QuerySigningInfosRequest,
  QuerySigningInfosResponse,
} from "cosmjs-types/cosmos/slashing/v1beta1/query";
import { ValidatorSigningInfo } from "cosmjs-types/cosmos/slashing/v1beta1/slashing";

import { CATCHUP_DEFAULTS, CATCHUP_LIMITS } from "./catchup-config";
import {
  ExactTimestamp,
  Fence,
  parseConsensusAddress,
  parseExactTimestamp,
  parseGeneration,
  parseInteger,
  parseUuid,
  parseWindowIdentity,
  SnapshotManifest,
  WindowIdentity,
} from "./catchup-types";
import { RpcError } from "./rpc-errors";
import { retryWithRotation, RetryWithRotationOptions } from "./utils";
import { WorkBudget } from "./work-budget";

/** Hard per-window bounds, including failed/restarted snapshot attempts. */
export const SIGNING_QUERY_LIMITS = Object.freeze({
  protobufBytes: 256 * 1024,
  responseBytes: 512 * 1024,
  nextKeyBytes: 256,
  queries: 2048,
  retries: 3,
});

export interface SigningState {
  readonly address: string;
  readonly jailedUntil: ExactTimestamp;
  readonly startHeight: string;
}

export interface SigningPageManifest {
  readonly offset: number;
  readonly count: number;
  readonly total: number;
  readonly nextKey: string;
  readonly digest: string;
}

export interface SigningSnapshot {
  readonly networkId: WindowIdentity["networkId"];
  readonly height: number;
  readonly infos: readonly SigningState[];
  readonly manifest: SnapshotManifest;
  /** Includes the deliberate empty page at offset == total. */
  readonly pageManifest: readonly SigningPageManifest[];
}

export type SigningStateResult =
  | {
      readonly kind: "available";
      readonly height: number;
      readonly info: SigningState;
    }
  | {
      readonly kind: "unavailable";
      readonly height: number;
      readonly address: string;
    };

export interface SigningInfoQueries {
  readonly window: WindowIdentity;
  readonly fence: Fence;
  readonly snapshot: (height: number) => Promise<SigningSnapshot>;
  readonly single: (
    address: string,
    height: number,
  ) => Promise<SigningStateResult>;
  readonly queryCount: () => number;
  readonly check: () => void;
  /** A query session belongs to exactly one window/owner. Dispose on either change. */
  readonly dispose: () => void;
}

interface QueryOptions {
  readonly window: WindowIdentity;
  readonly fence: Fence;
  readonly rpcUrls: string[];
  readonly budget: WorkBudget;
  readonly rpc?: Pick<
    RetryWithRotationOptions,
    | "maxRetries"
    | "initialBackoffMs"
    | "attemptTimeoutMs"
    | "totalTimeoutMs"
    | "minRequestIntervalMs"
  >;
}

const invalid = (): never => {
  throw new RpcError({ kind: "invalid-response", retryable: false });
};
const digest = (value: Uint8Array | string): string =>
  createHash("sha256").update(value).digest("hex");

interface WireField {
  readonly type: 0 | 2;
  readonly required?: boolean;
  readonly repeated?: number;
  readonly nested?: WireSchema;
  readonly maxValue?: bigint;
  readonly nonempty?: boolean;
}
type WireSchema = Readonly<Record<number, WireField>>;
const timestampSchema: WireSchema = {
  1: { type: 0 },
  2: { type: 0, maxValue: BigInt(999999999) },
};
const infoSchema: WireSchema = {
  1: { type: 2, required: true, nonempty: true },
  2: { type: 0 },
  3: { type: 0 },
  4: { type: 2, required: true, nested: timestampSchema },
  5: { type: 0, maxValue: BigInt(1) },
  6: { type: 0 },
};
const pageSchema: WireSchema = {
  1: {
    type: 2,
    repeated: CATCHUP_LIMITS.signingPageEntries,
    nested: infoSchema,
  },
  2: {
    type: 2,
    required: true,
    nested: { 1: { type: 2 }, 2: { type: 0, required: true } },
  },
};

/** Do not let the SDK's uint32/int32 coercions turn overflowing wire values
 * (notably Timestamp.nanos) into a valid zero/default. */
const wireVarint = (reader: BinaryReader): bigint => {
  let value = BigInt(0);
  for (let index = 0; index < 10; index++) {
    if (reader.pos >= reader.len) invalid();
    const byte = reader.buf[reader.pos++];
    if (index === 9 && byte > 1) invalid();
    value |= BigInt(byte & 127) << BigInt(index * 7);
    if ((byte & 128) === 0) return value;
  }
  return invalid();
};

/** The SDK fills omitted messages with defaults and tolerates some bad nested
 * lengths. Check wire types, message bounds, presence and singular multiplicity
 * before using its codecs. Proto3 scalar zero omission remains valid. */
const validateWire = (bytes: Uint8Array, schema: WireSchema): void => {
  const reader = new BinaryReader(bytes);
  const counts = new Map<number, number>();
  while (reader.pos < reader.len) {
    const rawTag = wireVarint(reader);
    if (rawTag > BigInt("4294967295")) invalid();
    const tag = Number(rawTag);
    const fieldNumber = tag >>> 3;
    const type = tag & 7;
    if (!fieldNumber || ![0, 1, 2, 5].includes(type)) invalid();
    const field = schema[fieldNumber];
    if (field) {
      const count = (counts.get(fieldNumber) ?? 0) + 1;
      counts.set(fieldNumber, count);
      if (field.type !== type || count > (field.repeated ?? 1)) invalid();
    }
    if (type === 2) {
      const length = wireVarint(reader);
      if (length > BigInt(reader.len - reader.pos)) invalid();
      const start = reader.pos;
      reader.skip(Number(length));
      const value = reader.buf.subarray(start, reader.pos);
      if (field?.nonempty && !value.length) invalid();
      if (field?.nested) validateWire(value, field.nested);
    } else if (type === 0) {
      const value = wireVarint(reader);
      if (field?.maxValue !== undefined && value > field.maxValue) invalid();
    } else reader.skipType(type);
    if (reader.pos > reader.len) invalid();
  }
  if (
    Object.entries(schema).some(
      ([key, field]) => field.required && !counts.has(Number(key)),
    )
  )
    invalid();
};

const decodeValue = <T>(
  bytes: Uint8Array,
  schema: WireSchema,
  decode: (bytes: Uint8Array) => T,
): T => {
  try {
    validateWire(bytes, schema);
    return decode(bytes);
  } catch {
    return invalid();
  }
};

const signingState = (
  info: ValidatorSigningInfo,
  height: number,
): SigningState => {
  try {
    const address = parseConsensusAddress(info.address);
    if (info.startHeight < BigInt(0) || info.startHeight > BigInt(height))
      invalid();
    const jailedUntil = Object.freeze(
      parseExactTimestamp({
        seconds: info.jailedUntil.seconds.toString(),
        nanos: info.jailedUntil.nanos,
      }),
    );
    return Object.freeze({
      address,
      jailedUntil,
      startHeight: info.startHeight.toString(),
    });
  } catch {
    return invalid();
  }
};

/** Offset-only protocol: limit=100/countTotal=true on EVERY request. Never use
 * short-page inference or mix partial pages across endpoints. Missing totals,
 * missing next keys while entries remain, or next keys after total are errors.
 * Empty proto3 next_key is represented by omission or zero-length bytes. */
export const createSigningInfoQueries = (
  options: QueryOptions,
): SigningInfoQueries => {
  const window = Object.freeze(parseWindowIdentity(options.window));
  const fence = Object.freeze({
    ownerId: parseUuid(options.fence.ownerId, "signing query owner"),
    generation: parseGeneration(options.fence.generation),
  });
  const maxRetries = parseInteger(
    options.rpc?.maxRetries ?? SIGNING_QUERY_LIMITS.retries,
    "signing retries",
    0,
    SIGNING_QUERY_LIMITS.retries,
  );
  const budget = options.budget;
  const rpcUrls = [...options.rpcUrls];
  const lifetime = new AbortController();
  const onParentAbort = () => lifetime.abort();
  budget.signal.addEventListener("abort", onParentAbort, { once: true });
  if (budget.signal.aborted) onParentAbort();
  const signal = lifetime.signal;
  const snapshots = new Map<number, SigningSnapshot>();
  const singles = new Map<string, SigningState>();
  let queries = 0;
  const check = () => {
    budget.check();
    if (lifetime.signal.aborted)
      throw new RpcError({ kind: "cancelled", retryable: false });
  };
  const queryHeight = (height: number) => {
    check();
    parseInteger(
      height,
      "signing query height",
      window.baseHeight,
      window.endHeight,
    );
  };
  const rpcOptions: RetryWithRotationOptions = {
    ...options.rpc,
    maxRetries,
    minRequestIntervalMs:
      options.rpc?.minRequestIntervalMs ?? CATCHUP_DEFAULTS.RPC_MIN_INTERVAL_MS,
    operation: "abciQuery",
    expectedNetwork: window.networkId,
    signal,
    deadlineMs: budget.deadlineMs,
    now: budget.now,
    maxResponseBytes: SIGNING_QUERY_LIMITS.responseBytes,
  };
  const query = async (
    client: CometClient,
    attemptSignal: AbortSignal,
    path: string,
    data: Uint8Array,
    height: number,
  ) => {
    check();
    attemptSignal.throwIfAborted();
    if (queries >= SIGNING_QUERY_LIMITS.queries) invalid();
    queries++;
    const response = await client.abciQuery({
      path,
      data,
      height,
      prove: false,
    });
    check();
    attemptSignal.throwIfAborted();
    if (
      response.code !== 0 ||
      response.height !== height ||
      !(response.value instanceof Uint8Array) ||
      response.value.length === 0 ||
      response.value.length > SIGNING_QUERY_LIMITS.protobufBytes
    )
      invalid();
    return response.value;
  };

  const snapshot = async (height: number): Promise<SigningSnapshot> => {
    queryHeight(height);
    const cached = snapshots.get(height);
    if (cached) return cached;
    const result = await retryWithRotation(
      async (client, attemptSignal) => {
        // Attempt-local state: failover replays from offset zero, including total.
        const infos: SigningState[] = [];
        const pages: SigningPageManifest[] = [];
        const addresses = new Set<string>();
        const fingerprints = new Set<string>();
        const nextKeys = new Set<string>();
        let total: number | undefined;
        for (let page = 0; page < CATCHUP_LIMITS.signingPages; page++) {
          const offset = infos.length;
          const data = QuerySigningInfosRequest.encode(
            QuerySigningInfosRequest.fromPartial({
              pagination: {
                offset: BigInt(offset),
                limit: BigInt(CATCHUP_LIMITS.signingPageEntries),
                countTotal: true,
              },
            }),
          ).finish();
          const value = await query(
            client,
            attemptSignal,
            "/cosmos.slashing.v1beta1.Query/SigningInfos",
            data,
            height,
          );
          const decoded = decodeValue(
            value,
            pageSchema,
            QuerySigningInfosResponse.decode,
          );
          const pagination = decoded.pagination!;
          if (
            pagination.total <= BigInt(0) ||
            pagination.total > BigInt(CATCHUP_LIMITS.signingEntries) ||
            pagination.nextKey.length > SIGNING_QUERY_LIMITS.nextKeyBytes
          )
            invalid();
          const pageTotal = Number(pagination.total);
          if (total !== undefined && total !== pageTotal) invalid();
          total = pageTotal;
          const entries = decoded.info.map((info) =>
            signingState(info, height),
          );
          const nextOffset = offset + entries.length;
          const nextKey = Buffer.from(pagination.nextKey).toString("base64");
          const hasRemaining = nextOffset < total;
          if (nextOffset > total || Boolean(nextKey) !== hasRemaining)
            invalid();
          if (nextKey && nextKeys.has(nextKey)) invalid();
          if (nextKey) nextKeys.add(nextKey);
          const fingerprint = digest(JSON.stringify(entries));
          if (entries.length && fingerprints.has(fingerprint)) invalid();
          fingerprints.add(fingerprint);
          for (const info of entries) {
            if (addresses.has(info.address)) invalid();
            addresses.add(info.address);
          }
          pages.push(
            Object.freeze({
              offset,
              count: entries.length,
              total,
              nextKey,
              digest: digest(value),
            }),
          );
          check();
          attemptSignal.throwIfAborted();
          if (!entries.length) {
            if (offset !== total) invalid();
            const manifest = Object.freeze({
              height,
              total,
              pages: pages.length,
              digest: digest(
                JSON.stringify({ networkId: window.networkId, height, pages }),
              ),
            });
            return Object.freeze({
              networkId: window.networkId,
              height,
              infos: Object.freeze(infos),
              manifest,
              pageManifest: Object.freeze(pages),
            });
          }
          infos.push(...entries);
        }
        return invalid();
      },
      rpcUrls,
      rpcOptions,
    );
    check();
    // Nothing from failed or incomplete snapshots is cached.
    snapshots.set(height, result);
    result.infos.forEach((info) =>
      singles.set(`${height}:${info.address}`, info),
    );
    return result;
  };

  const single = async (
    address: string,
    height: number,
  ): Promise<SigningStateResult> => {
    queryHeight(height);
    parseConsensusAddress(address);
    const key = `${height}:${address}`;
    const cached = singles.get(key);
    if (cached) return { kind: "available", height, info: cached };
    const result = await retryWithRotation(
      async (client, attemptSignal): Promise<SigningStateResult> => {
        const data = QuerySigningInfoRequest.encode({
          consAddress: address,
        }).finish();
        const value = await query(
          client,
          attemptSignal,
          "/cosmos.slashing.v1beta1.Query/SigningInfo",
          data,
          height,
        );
        const schema: WireSchema = { 1: { type: 2, nested: infoSchema } };
        const decoded = decodeValue(
          value,
          schema,
          QuerySigningInfoResponse.decode,
        );
        // A present info must have a nonempty address on the wire. The SDK's
        // default empty address therefore denotes an omitted info message only.
        if (!decoded.valSigningInfo.address)
          return { kind: "unavailable", height, address };
        const info = signingState(decoded.valSigningInfo, height);
        if (info.address !== address) invalid();
        check();
        return { kind: "available", height, info };
      },
      rpcUrls,
      rpcOptions,
    );
    check();
    if (result.kind === "available") singles.set(key, result.info);
    return result;
  };

  return {
    window,
    fence,
    snapshot,
    single,
    check,
    queryCount: () => queries,
    dispose: () => {
      budget.signal.removeEventListener("abort", onParentAbort);
      lifetime.abort();
      snapshots.clear();
      singles.clear();
    },
  };
};
