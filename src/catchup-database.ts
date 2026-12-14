import { randomUUID } from "node:crypto";

import { SupabaseClient } from "@supabase/supabase-js";

import { CATCHUP_LIMITS } from "./catchup-config";
import {
  AcceptedResolution,
  CatchupValidationError,
  CompletionPayload,
  ConsumerDowntimeObservation,
  COSMOSHUB_NETWORK,
  EventEvidence,
  EventPosition,
  ExactTimestamp,
  Fence,
  HeaderEvidence,
  parseAcceptedResolution,
  parseCanonicalSlash,
  parseCompletionManifest,
  parseConsensusAddress,
  parseExactTimestamp,
  parseGeneration,
  parseInteger,
  parseTransition,
  parseUuid,
  parseWindowIdentity,
  Transition,
  WindowIdentity,
  WorkWindow,
} from "./catchup-types";
import {
  DatabaseRequestDetails,
  observeDatabaseRequest,
} from "./database-request";
import { Database, Json } from "./supabase/database.types";
import {
  conservativeSqlNotAfter,
  DatabaseClockSample,
  WorkBudget,
  WorkBudgetError,
} from "./work-budget";

export type PendingWindow = WorkWindow & {
  readonly obligations: readonly Transition[];
};
export interface WindowReceipt {
  readonly window: WindowIdentity;
  readonly ownerId: string;
  readonly generation: string;
  readonly resultDigest: string;
  readonly baseCursor: number;
  readonly endCursor: number;
  readonly discoveredCount: number;
  readonly resolvedCount: number;
  readonly supportedSlashCount: number;
  readonly consumerDowntimeCount: number;
  readonly canonicalCount: number;
  readonly canonicalInserted: number;
  readonly canonicalExisting: number;
  readonly observationCount: number;
  readonly observationsInserted: number;
  readonly endpointSnapshots: CompletionPayload["endpointSnapshots"];
  readonly checkedBlocks: CompletionPayload["checkedBlocks"];
  readonly headers: CompletionPayload["headers"];
  readonly boundaryResolutionRefs: NonNullable<
    CompletionPayload["boundaryResolutionRefs"]
  >;
  readonly metrics: CompletionPayload["metrics"];
  readonly completedAt: ExactTimestamp;
}
export interface ChainWorkState {
  readonly chainId: number;
  readonly networkId: typeof COSMOSHUB_NETWORK;
  readonly protocolVersion: 1;
  readonly cursor: number;
  readonly generation: string;
  readonly ownerId: string | null;
  readonly leaseUntil: ExactTimestamp | null;
  readonly pending: PendingWindow | null;
  readonly queued: readonly PendingWindow[];
  readonly latestReceipt: WindowReceipt | null;
}
export interface WorkResponse<T> {
  readonly result: T;
  readonly state: ChainWorkState;
  readonly replayed: boolean;
  readonly actionable: boolean;
  /** Fresh envelope time, never the recorded operation/receipt time. */
  readonly clock: DatabaseClockSample;
}
export type WindowEvidenceValue =
  | {
      readonly kind: "event";
      readonly event: EventEvidence;
      readonly header: HeaderEvidence;
    }
  | {
      readonly kind: "observation";
      readonly observation: ConsumerDowntimeObservation;
    }
  | { readonly kind: "resolution"; readonly resolution: AcceptedResolution }
  | ({ readonly kind: "boundary_resolution" } & NonNullable<
      CompletionPayload["boundaryResolutionRefs"]
    >[number]);
export interface LeaseGrant extends Fence {
  readonly kind: "claim" | "renew";
  readonly leaseUntil: ExactTimestamp;
}
export interface OperationBase extends Fence {
  readonly chainId: number;
  readonly operationId: string;
  readonly expectedCursor: number;
  readonly expectedPendingId: string | null;
}
export interface MutationRequests {
  claim: OperationBase & { readonly leaseMs: number };
  renew: OperationBase & { readonly leaseMs: number };
  release: OperationBase;
  open: OperationBase & {
    readonly window: WindowIdentity;
    readonly windowHeights: number;
    readonly head: {
      readonly height: number;
      readonly networkId: typeof COSMOSHUB_NETWORK;
      readonly catchingUp: false;
      readonly hash: string;
    };
    readonly targetHeight?: number;
  };
  subdivide: OperationBase & {
    readonly leftId: string;
    readonly rightId: string;
    readonly reason:
      | "heuristic_density"
      | "unsupported_history"
      | "work_size"
      | "window_budget";
    readonly witnesses: readonly Transition[];
  };
  commit: OperationBase & { readonly payload: CompletionPayload };
}
export interface MutationResults {
  claim: LeaseGrant;
  renew: LeaseGrant;
  release: { readonly kind: "release" } & Fence;
  open: { readonly kind: "open"; readonly windowId: string };
  subdivide: {
    readonly kind: "subdivide";
    readonly parentId: string;
    readonly leftId: string;
    readonly rightId: string;
    readonly witnessCount: number;
  };
  commit: WindowReceipt;
}
const rpcNames = {
  claim: "claim_chain_work",
  renew: "renew_chain_work",
  release: "release_chain_work",
  open: "open_work_window",
  subdivide: "subdivide_work_window",
  commit: "commit_work_window",
} as const;
export const newWorkOperationId = (): string => randomUUID();

export class CatchupDatabaseError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly transient: boolean,
    readonly outcomeUnknown: boolean,
    readonly request?: DatabaseRequestDetails,
  ) {
    super(`Catch-up database request failed (${code})`);
    this.name = "CatchupDatabaseError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CatchupValidationError("database object");
  return value as Record<string, unknown>;
};
const array = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new CatchupValidationError("database array");
  return value;
};
const boolean = (value: unknown): boolean => {
  if (typeof value !== "boolean")
    throw new CatchupValidationError("database boolean");
  return value;
};
const digest = (value: unknown): string => {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new CatchupValidationError("database digest");
  return value;
};
const keyText = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 256)
    throw new CatchupValidationError("database evidence key");
  return value;
};
const parseHeader = (value: unknown): HeaderEvidence => {
  const row = object(value);
  const time = parseExactTimestamp(row.time);
  const date = new Date(Number(time.seconds) * 1000);
  const expected = new Date(
    date.getTime() + Math.floor(time.nanos / 1000000),
  ).toISOString();
  if (
    row.networkId !== COSMOSHUB_NETWORK ||
    typeof row.rfc3339 !== "string" ||
    row.normalizedTime !== expected ||
    !(
      row.hash === null ||
      (typeof row.hash === "string" && /^[a-fA-F0-9]{64}$/.test(row.hash))
    )
  )
    throw new CatchupValidationError("receipt header");
  const parts = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(
    row.rfc3339,
  );
  if (
    !parts ||
    parts[1] !== date.toISOString().slice(0, 19) ||
    Number((parts[2] ?? "").padEnd(9, "0")) !== time.nanos
  )
    throw new CatchupValidationError("exact header time");
  return {
    height: parseInteger(row.height, "header height"),
    networkId: COSMOSHUB_NETWORK,
    time,
    rfc3339: row.rfc3339,
    normalizedTime: expected,
    hash: row.hash,
  };
};
const parseEvent = (value: unknown): EventEvidence => {
  const row = object(value);
  const pos = object(row.position);
  const eventIndex = parseInteger(pos.eventIndex, "event index", 0);
  let position: EventPosition;
  if (pos.section === "transaction") {
    if (
      !(
        pos.messageIndex === null ||
        (typeof pos.messageIndex === "string" &&
          /^(0|[1-9][0-9]{0,19})$/.test(pos.messageIndex))
      )
    )
      throw new CatchupValidationError("message index");
    position = {
      section: pos.section,
      eventIndex,
      transactionIndex: parseInteger(
        pos.transactionIndex,
        "transaction index",
        0,
      ),
      transactionCode: parseInteger(pos.transactionCode, "transaction code", 0),
      messageIndex: pos.messageIndex,
    };
  } else {
    if (
      pos.section !== "begin_block" &&
      pos.section !== "end_block" &&
      pos.section !== "finalize_block"
    )
      throw new CatchupValidationError("event section");
    position = { section: pos.section, eventIndex };
  }
  const height = parseInteger(row.height, "event height");
  const key = `${COSMOSHUB_NETWORK}:${height}:${position.section}:${
    position.section === "transaction" ? position.transactionIndex + ":" : ""
  }${eventIndex}`;
  if (
    row.key !== key ||
    !(
      row.canonicalSlashKey === null ||
      typeof row.canonicalSlashKey === "string"
    )
  )
    throw new CatchupValidationError("event identity");
  return {
    key,
    height,
    position,
    type: keyText(row.type),
    canonicalSlashKey: row.canonicalSlashKey,
    attributes: array(row.attributes).map((value) => {
      const attribute = object(value);
      if (typeof attribute.value !== "string" || attribute.value.length > 4096)
        throw new CatchupValidationError("event attribute");
      return { key: keyText(attribute.key), value: attribute.value };
    }),
  };
};
const parseBoundaryReference = (
  value: unknown,
): NonNullable<CompletionPayload["boundaryResolutionRefs"]>[number] => {
  const row = object(value);
  return {
    observationKey: keyText(row.observationKey),
    transitionKey: keyText(row.transitionKey),
    windowId: parseUuid(row.windowId, "preceding window"),
  };
};
const parseEvidenceValue = (value: unknown): WindowEvidenceValue => {
  const row = object(value);
  if (row.kind === "event") {
    const event = parseEvent(row.event);
    const header = parseHeader(row.header);
    if (event.height !== header.height)
      throw new CatchupValidationError("event header identity");
    return { kind: row.kind, event, header };
  }
  if (row.kind === "observation") {
    const observation = object(row.observation);
    const key = keyText(observation.key);
    if (
      observation.monetaryEffect !== "not_established" ||
      observation.evidenceKey !== key
    )
      throw new CatchupValidationError("consumer observation");
    return {
      kind: row.kind,
      observation: {
        key,
        evidenceKey: key,
        validator: parseConsensusAddress(observation.validator),
        monetaryEffect: "not_established",
      },
    };
  }
  if (row.kind === "resolution") {
    const resolution = object(row.resolution);
    const t = object(resolution.transition);
    return {
      kind: row.kind,
      resolution: parseAcceptedResolution(resolution, {
        baseHeight: parseInteger(t.beforeQueryHeight, "bracket base"),
        endHeight: parseInteger(t.q, "bracket end"),
      }),
    };
  }
  if (row.kind === "boundary_resolution")
    return { kind: row.kind, ...parseBoundaryReference(row) };
  throw new CatchupValidationError("evidence kind");
};
const identity = (row: Record<string, unknown>) =>
  parseWindowIdentity(
    Object.fromEntries(
      [
        "id",
        "networkId",
        "baseHeight",
        "endHeight",
        "mode",
        "methodVersion",
        "coverageClass",
      ].map((key) => [key, row[key]]),
    ),
  );

export const parseWorkWindow = (value: unknown): PendingWindow => {
  const row = object(value);
  const window = identity(row);
  if (
    typeof row.status !== "string" ||
    !["queued", "pending", "completed", "superseded"].includes(row.status)
  )
    throw new CatchupValidationError("database window status");
  return {
    ...window,
    status: row.status as WorkWindow["status"],
    rootWindowId: parseUuid(row.rootWindowId, "root window"),
    parentWindowId:
      row.parentWindowId === null
        ? null
        : parseUuid(row.parentWindowId, "parent window"),
    obligations: array(row.obligations).map((t) => parseTransition(t, window)),
  };
};
export const parseWindowReceipt = (value: unknown): WindowReceipt => {
  const row = object(value);
  const window = parseWindowIdentity(row.window);
  const count = (key: string) =>
    parseInteger(row[key], key, 0, CATCHUP_LIMITS.retainedItems);
  const receipt = {
    window,
    ownerId: parseUuid(row.ownerId, "receipt owner"),
    generation: parseGeneration(row.generation),
    resultDigest: digest(row.resultDigest),
    baseCursor: parseInteger(row.baseCursor, "base cursor"),
    endCursor: parseInteger(row.endCursor, "end cursor"),
    discoveredCount: count("discoveredCount"),
    resolvedCount: count("resolvedCount"),
    supportedSlashCount: count("supportedSlashCount"),
    consumerDowntimeCount: count("consumerDowntimeCount"),
    canonicalCount: count("canonicalCount"),
    canonicalInserted: count("canonicalInserted"),
    canonicalExisting: count("canonicalExisting"),
    observationCount: count("observationCount"),
    observationsInserted: count("observationsInserted"),
    endpointSnapshots: array(row.endpointSnapshots).map((item) => {
      const x = object(item);
      return {
        height: parseInteger(x.height, "snapshot height"),
        total: parseInteger(x.total, "snapshot total", 1, 1900),
        pages: parseInteger(x.pages, "snapshot pages", 2, 20),
        digest: digest(x.digest),
      };
    }),
    checkedBlocks: array(row.checkedBlocks).map((item) => {
      const x = object(item);
      const sources = array(x.sources);
      if (
        sources.some(
          (s) =>
            ![
              "begin_block",
              "end_block",
              "finalize_block",
              "transaction",
            ].includes(typeof s === "string" ? s : ""),
        )
      )
        throw new CatchupValidationError("checked sources");
      return {
        height: parseInteger(x.height, "checked height"),
        sources:
          sources as CompletionPayload["checkedBlocks"][number]["sources"],
      };
    }),
    headers: array(row.headers).map(parseHeader),
    boundaryResolutionRefs: array(row.boundaryResolutionRefs).map(
      parseBoundaryReference,
    ),
    metrics: {
      elapsedMs: parseInteger(object(row.metrics).elapsedMs, "elapsedMs", 0),
      queryCount: parseInteger(object(row.metrics).queryCount, "queryCount", 0),
    },
    completedAt: parseExactTimestamp(row.completedAt),
  };
  if (
    receipt.baseCursor !== window.baseHeight ||
    receipt.endCursor !== window.endHeight ||
    receipt.discoveredCount !== receipt.resolvedCount ||
    receipt.resolvedCount !==
      receipt.supportedSlashCount + receipt.consumerDowntimeCount ||
    receipt.canonicalCount !==
      receipt.canonicalInserted + receipt.canonicalExisting ||
    receipt.observationsInserted > receipt.observationCount
  )
    throw new CatchupValidationError("receipt counts/bounds");
  return receipt;
};
export const parseChainWorkState = (value: unknown): ChainWorkState => {
  const row = object(value);
  if (
    row.protocolVersion !== 1 ||
    row.networkId !== COSMOSHUB_NETWORK ||
    (row.ownerId === null) !== (row.leaseUntil === null)
  )
    throw new CatchupValidationError("database protocol/ownership");
  const state: ChainWorkState = {
    chainId: parseInteger(row.chainId, "chain ID"),
    networkId: row.networkId,
    protocolVersion: 1,
    cursor: parseInteger(row.cursor, "cursor"),
    generation: parseGeneration(row.generation),
    ownerId: row.ownerId === null ? null : parseUuid(row.ownerId, "owner"),
    leaseUntil:
      row.leaseUntil === null ? null : parseExactTimestamp(row.leaseUntil),
    pending: row.pending === null ? null : parseWorkWindow(row.pending),
    queued: array(row.queued).map(parseWorkWindow),
    latestReceipt:
      row.latestReceipt === null ? null : parseWindowReceipt(row.latestReceipt),
  };
  if (
    state.pending &&
    (state.pending.status !== "pending" ||
      state.pending.baseHeight !== state.cursor)
  )
    throw new CatchupValidationError("pending cursor");
  if (state.queued.some((w) => w.status !== "queued"))
    throw new CatchupValidationError("queued status");
  return state;
};
const parseMutationResult = <K extends keyof MutationResults>(
  kind: K,
  value: unknown,
): MutationResults[K] => {
  const row = object(value);
  let result: MutationResults[keyof MutationResults];
  if (kind === "commit") result = parseWindowReceipt(row);
  else {
    if (row.kind !== kind) throw new CatchupValidationError("operation kind");
    if (kind === "open")
      result = { kind, windowId: parseUuid(row.windowId, "opened window") };
    else if (kind === "subdivide")
      result = {
        kind,
        parentId: parseUuid(row.parentId, "parent"),
        leftId: parseUuid(row.leftId, "left"),
        rightId: parseUuid(row.rightId, "right"),
        witnessCount: parseInteger(row.witnessCount, "witness count", 0, 1000),
      };
    else {
      const fence = {
        ownerId: parseUuid(row.ownerId, "recorded owner"),
        generation: parseGeneration(row.generation),
      };
      result =
        kind === "release"
          ? { kind, ...fence }
          : {
              kind: kind as "claim" | "renew",
              ...fence,
              leaseUntil: parseExactTimestamp(row.leaseUntil),
            };
    }
  }
  return result as MutationResults[K];
};

/** Freeze JSON semantic inputs once. All in-process retries retain this identity;
 * only deadline/header transport fields change. There is no dotenv import. */
export const prepareWorkRequest = <K extends keyof MutationRequests>(
  kind: K,
  input: MutationRequests[K],
): MutationRequests[K] => {
  parseInteger(input.chainId, "chain ID");
  parseInteger(input.expectedCursor, "expected cursor");
  parseUuid(input.ownerId, "owner");
  parseGeneration(input.generation);
  parseUuid(input.operationId, "operation ID");
  if (input.expectedPendingId !== null)
    parseUuid(input.expectedPendingId, "expected pending");
  if (kind === "commit") {
    const p = (input as MutationRequests["commit"]).payload;
    parseCompletionManifest({
      version: p.version,
      window: p.window,
      transitions: p.transitions,
      resolutions: p.resolutions,
    });
    p.slashes.forEach(parseCanonicalSlash);
    if (Buffer.byteLength(JSON.stringify(p)) > CATCHUP_LIMITS.completionBytes)
      throw new CatchupValidationError("completion size");
  }
  const clone = JSON.parse(JSON.stringify(input));
  const freeze = (value: unknown): void => {
    if (value && typeof value === "object") {
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    }
  };
  freeze(clone);
  return clone;
};

export const createCatchupDatabase = (options: {
  readonly client: Pick<SupabaseClient<Database>, "rpc">;
  readonly budget: WorkBudget;
}) => {
  const { client, budget } = options;
  let sample: DatabaseClockSample | undefined;
  type RpcName = Exclude<
    keyof Database["public"]["Functions"],
    "catchup_pre_request"
  >;
  const call = async <T>(
    name: RpcName,
    args: Database["public"]["Functions"][RpcName]["Args"],
    mutation: boolean,
    parse: (value: unknown) => T,
  ) => {
    budget.check();
    const started = budget.now();
    const child = budget.child(
      Math.min(CATCHUP_LIMITS.databaseCallMs, Math.floor(budget.remainingMs())),
    );
    const ms = Math.max(1, Math.floor(child.remainingMs()));
    try {
      const { response, details } = await observeDatabaseRequest(
        name,
        () =>
          client
            .rpc(name, args)
            .setHeader("x-catchup-budget-ms", String(ms))
            .abortSignal(child.signal),
        child.signal,
      );
      if (!response || response.error) {
        const code = details.postgrestCode ?? "transport";
        const status = response?.status ?? 0;
        const transient =
          [
            "40001",
            "40P01",
            "55P03",
            "57014",
            "PGRST000",
            "PGRST001",
            "PGRST002",
            "PGRST003",
            "transport",
          ].includes(code) || code.startsWith("08");
        throw new CatchupDatabaseError(
          code,
          status,
          transient,
          mutation &&
            (status === 0 ||
              code.startsWith("08") ||
              code.startsWith("PGRST00")),
          details,
        );
      }
      const received = budget.now();
      try {
        const row = object(response.data);
        if (row.version !== 1)
          throw new CatchupValidationError("database response version");
        const fresh = {
          serverNow: parseExactTimestamp(row.serverNow),
          requestStartedAtMs: started,
          responseReceivedAtMs: received,
        };
        const parsed = parse(row);
        sample = fresh;
        // Successful mutation ACK is retained even if it arrived at the local deadline.
        return { parsed, clock: fresh };
      } catch {
        throw new CatchupDatabaseError(
          "invalid_response",
          response.status,
          false,
          mutation,
          details,
        );
      }
    } finally {
      child.dispose();
    }
  };
  const parseEnvelope = (value: unknown) => {
    const row = object(value);
    return {
      state: parseChainWorkState(row.state),
      replayed: boolean(row.replayed),
      actionable: boolean(row.actionable),
      result: row.result,
    };
  };
  const readChainWork = async (
    chainId: number,
  ): Promise<WorkResponse<null>> => {
    parseInteger(chainId, "chain ID");
    const { parsed, clock } = await call(
      "read_chain_work",
      { p_chain_id: chainId },
      false,
      (value) => {
        const envelope = parseEnvelope(value);
        if (envelope.state.chainId !== chainId || envelope.result !== null)
          throw new CatchupValidationError("chain read identity");
        return { ...envelope, result: null };
      },
    );
    return { ...parsed, clock };
  };
  const mutate = async <K extends keyof MutationRequests>(
    kind: K,
    input: MutationRequests[K],
  ): Promise<WorkResponse<MutationResults[K]>> => {
    const request = prepareWorkRequest(kind, input);
    if (!sample) await readChainWork(request.chainId);
    let attempts = 0;
    let unknownOutcome: CatchupDatabaseError | undefined;
    try {
      while (true) {
        budget.check();
        const notAfter = conservativeSqlNotAfter(
          sample!,
          Math.min(
            budget.deadlineMs,
            budget.now() + CATCHUP_LIMITS.databaseCallMs,
          ),
          budget.now(),
        );
        const args = {
          p_request: JSON.parse(
            JSON.stringify({
              ...request,
              notAfter,
              budgetMs: Math.min(30000, Math.floor(budget.remainingMs())),
            }),
          ) as Json,
        };
        try {
          const { parsed, clock } = await call(
            rpcNames[kind],
            args,
            true,
            (value) => {
              const envelope = parseEnvelope(value);
              if (envelope.state.chainId !== request.chainId)
                throw new CatchupValidationError("mutation chain identity");
              return {
                ...envelope,
                result: parseMutationResult(kind, envelope.result),
              };
            },
          );
          return {
            ...parsed,
            clock,
          };
        } catch (error) {
          if (error instanceof CatchupDatabaseError && error.outcomeUnknown)
            unknownOutcome = error;
          if (
            !(error instanceof CatchupDatabaseError) ||
            !error.transient ||
            ++attempts >= 3 ||
            budget.remainingMs() < 1500
          )
            throw error;
          await budget.wait(attempts * 100);
        }
      }
    } catch (error) {
      if (unknownOutcome && error instanceof WorkBudgetError)
        throw new CatchupDatabaseError(
          "transport",
          0,
          true,
          true,
          unknownOutcome.request,
        );
      throw error;
    }
  };
  const readWindowReceipt = async (windowId: string) => {
    parseUuid(windowId, "window ID");
    const { parsed, clock } = await call(
      "read_window_receipt",
      { p_window_id: windowId },
      false,
      (value) => {
        const row = object(value);
        const receipt =
          row.receipt === null ? null : parseWindowReceipt(row.receipt);
        if (receipt && receipt.window.id !== windowId)
          throw new CatchupValidationError("receipt identity");
        return receipt;
      },
    );
    return { receipt: parsed, clock };
  };
  const readWindowEvidence = async (
    windowId: string,
    afterKey = "",
    limit = 100,
  ) => {
    parseUuid(windowId, "window ID");
    parseInteger(limit, "evidence page limit", 1, 100);
    const { parsed, clock } = await call(
      "read_window_evidence",
      { p_window_id: windowId, p_after_key: afterKey, p_limit: limit },
      false,
      (value) => {
        const row = object(value);
        const end = boolean(row.end);
        const items = array(row.items).map((item) => {
          const x = object(item);
          const v = parseEvidenceValue(x.value);
          if (typeof x.key !== "string" || x.key <= afterKey)
            throw new CatchupValidationError("evidence page");
          return { key: x.key, value: v };
        });
        if (
          items.length > limit ||
          items.some((x, i) => i > 0 && x.key <= items[i - 1].key) ||
          (end
            ? row.nextKey !== null
            : typeof row.nextKey !== "string" ||
              row.nextKey !== items.at(-1)?.key)
        )
          throw new CatchupValidationError("evidence pagination");
        return { items, end, nextKey: row.nextKey as string | null };
      },
    );
    return {
      ...parsed,
      clock,
    };
  };
  return { readChainWork, mutate, readWindowReceipt, readWindowEvidence };
};
