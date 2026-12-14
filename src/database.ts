import { createClient, PostgrestSingleResponse } from "@supabase/supabase-js";
import assert from "assert";
import * as dotenv from "dotenv";
import _ from "lodash";

import * as constants from "./constants";
import {
  fetchWithDatabaseDiagnostics,
  isNoRowsError,
  observeDatabaseRequest,
} from "./database-request";
import { Database } from "./supabase/database.types";
import { SlashEvent } from "./types";

dotenv.config();

const getSupabaseClient = () => {
  const { SUPABASE_PROJECT_ID, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL } =
    process.env;
  assert.ok(SUPABASE_PROJECT_ID || SUPABASE_URL);
  assert.ok(SUPABASE_SERVICE_ROLE_KEY);
  const supabaseUrl =
    SUPABASE_URL ?? `https://${SUPABASE_PROJECT_ID}.supabase.co`;
  return createClient<Database>(supabaseUrl, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
    global: { fetch: fetchWithDatabaseDiagnostics },
  });
};

const queryDatabase = async <T>(
  operation: string,
  query: () => PromiseLike<PostgrestSingleResponse<T>>,
  {
    chain = process.env.CHAIN_NAME,
    chainId,
    allowNoRows = false,
  }: { chain?: string; chainId?: number; allowNoRows?: boolean } = {},
) => {
  const { response, details } = await observeDatabaseRequest(operation, query);
  if (
    response &&
    (!response.error || (allowNoRows && isNoRowsError(response.error)))
  )
    return response;
  const code = details.postgrestCode ?? "transport";
  console.error(
    JSON.stringify({ phase: "failure", chain, chainId, code, ...details }),
  );
  throw new Error(`Database ${operation} failed (${code})`);
};

const selectChain = async (name: string) => {
  const supabase = getSupabaseClient();
  const { data } = await queryDatabase(
    "select_chain",
    () =>
      supabase.from("chains").select("*").eq("name", name).limit(1).single(),
    { chain: name },
  );
  return data!;
};

/**
 * Upserts chains, ignores duplicates.
 */
const upsertChains = async (chainNames: string[]) => {
  const supabase = getSupabaseClient();
  const rows = chainNames.map((chainName) => ({
    name: chainName,
  }));
  await queryDatabase("upsert_chains", () =>
    supabase.from("chains").upsert(rows, {
      onConflict: "name",
      ignoreDuplicates: true,
    }),
  );
};

/**
 * Upserts chain, ignores duplicates.
 */
const upsertChain = async (chainName: string) => upsertChains([chainName]);

/**
 * Returns the latest known synchronized block or 1 if none.
 */
const getLatestSynchronizedBlock = async (chainId: number): Promise<number> => {
  const supabase = getSupabaseClient();
  const { data, error } = await queryDatabase(
    "read_sync_status",
    () =>
      supabase
        .from("sync_statuses")
        .select("*")
        .eq("chain_id", chainId)
        .single(),
    { chainId, allowNoRows: true },
  );
  if (error) return 1;
  return data!.block_height;
};

/**
 * Updates the latest known synchronized block.
 * Creates the record if it doesn't exist.
 */
const updateLatestSynchronizedBlock = async (
  chainId: number,
  blockHeight: number,
) => {
  const supabase = getSupabaseClient();
  const row = {
    chain_id: chainId,
    block_height: blockHeight,
  };
  await queryDatabase(
    "write_sync_status",
    () =>
      supabase.from("sync_statuses").upsert(row, {
        onConflict: "chain_id",
        ignoreDuplicates: false,
      }),
    { chainId },
  );
};

/**
 * Upserts block to the database, ignores duplicates.
 */
const upsertBlocks = async (
  rows: { chainId: number; height: number; time?: Date }[],
) => {
  const supabase = getSupabaseClient();
  const upsertRows = rows.map(({ chainId: chain_id, height, time }) => ({
    chain_id,
    height,
    ...(time ? { time: time.toISOString() } : {}),
  }));
  await queryDatabase("upsert_blocks", () =>
    supabase.from("blocks").upsert(upsertRows, {
      onConflict: "chain_id,height",
      ignoreDuplicates: false,
    }),
  );
};

const upsertBlock = async (chainId: number, height: number, time?: Date) =>
  upsertBlocks([{ chainId, height, time }]);

/**
 * Upserts slash event to the database, ignores duplicates.
 */
const insertSlashEvent = async (chainId: number, slashEvent: SlashEvent) => {
  const supabase = getSupabaseClient();
  const row = {
    chain_id: chainId,
    block_height: slashEvent.blockHeight,
    address: slashEvent.address,
    power: slashEvent.power,
    reason: slashEvent.reason,
  };
  await queryDatabase(
    "insert_slash_event",
    () =>
      supabase.from("slashing_events").upsert(row, {
        onConflict: "chain_id,block_height,address",
        ignoreDuplicates: true,
      }),
    { chainId },
  );
};

/**
 * Upserts validators to the database, ignores duplicates.
 */
const upsertValidators = async (
  rows: {
    chainId: number;
    moniker: string;
    account: string;
    valoper: string;
    valcons: string;
    consensusPubkey: string;
  }[],
  ignoreDuplicates = false,
) => {
  const supabase = getSupabaseClient();
  const length = constants.MAX_MONIKER_LENGTH_WITH_OMISSION;
  const omission = constants.OMISSION;
  const upsertRows = rows.map(
    ({
      chainId: chain_id,
      moniker,
      account: account_address,
      valoper: valoper_address,
      valcons: valcons_address,
      consensusPubkey: consensus_pubkey,
    }) => ({
      chain_id,
      moniker: _.truncate(moniker, { length, omission }),
      account_address,
      valoper_address,
      valcons_address,
      consensus_pubkey,
    }),
  );
  await queryDatabase("upsert_validators", () =>
    supabase.from("validators").upsert(upsertRows, {
      onConflict: "valcons_address",
      ignoreDuplicates,
    }),
  );
};

/**
 * Upserts a single validator and ignores/skips duplicates on conflict.
 */
const upsertValidator = async (
  chainId: number,
  valcons: string,
  moniker = "",
  account = "",
  valoper = "",
  consensusPubkey = "",
) =>
  upsertValidators(
    [{ chainId, valcons, moniker, account, valoper, consensusPubkey }],
    true,
  );

/**
 * Returns rows with null timestamps.
 */
const selectNullTimestamps = async (chainId: number) => {
  const supabase = getSupabaseClient();
  const { data } = await queryDatabase(
    "select_null_timestamps",
    () =>
      supabase
        .from("blocks")
        .select("*")
        .eq("chain_id", chainId)
        .is("time", null),
    { chainId },
  );
  return data!;
};

export {
  getLatestSynchronizedBlock,
  getSupabaseClient,
  insertSlashEvent,
  selectChain,
  selectNullTimestamps,
  updateLatestSynchronizedBlock,
  upsertBlock,
  upsertBlocks,
  upsertChain,
  upsertChains,
  upsertValidator,
  upsertValidators,
};
