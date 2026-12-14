import { CometClient } from "@cosmjs/tendermint-rpc";

import { prepareAddressBook } from "./address-book";
import { CATCHUP_LIMITS, parseCatchupConfig } from "./catchup-config";
import {
  CatchupDatabaseError,
  createCatchupDatabase,
} from "./catchup-database";
import { runCatchup } from "./catchup-runner";
import { parseInteger } from "./catchup-types";
import {
  insertSlashEvents,
  processBlockRange,
  processChain,
  processMissingTimestamps,
} from "./chain-processor";
import supportedChains from "./chains";
import {
  CHAIN_NAME,
  FETCH_BATCH_SIZE,
  PROCESS_CHAIN_BATCH_SIZE,
  REST_API_URLS,
  TENDERMINT_RPC_URLS,
} from "./config";
import {
  getLatestSynchronizedBlock,
  getSupabaseClient,
  selectChain,
  updateLatestSynchronizedBlock,
  upsertChains,
  upsertValidators,
} from "./database";
import { isNoRowsError, observeDatabaseRequest } from "./database-request";
import { logDecodeSlashEvents, logSlashEvents } from "./logging";
import {
  findSlashEventsViaSigningInfo,
  queryAllSigningInfos,
} from "./signing-info-heuristic";
import { BlockEvent } from "./types";
import { formatDuration, formatEta, retryWithRotation } from "./utils";
import { createWorkBudget } from "./work-budget";

/**
 * Returns START_HEIGHT environment variable or defaults to DB latest synchronized block.
 */
const getStartHeight = async (chainId: number): Promise<number> => {
  const startHeight = Number(process.env.START_HEIGHT);
  if (!isNaN(startHeight)) return startHeight;
  console.log("No valid START_HEIGHT, using DB latest synchronized");
  return getLatestSynchronizedBlock(chainId);
};

/**
 * Returns END_HEIGHT environment variable or defaults to latest mined block.
 */
const getEndHeight = async (rpcUrls: string[]): Promise<number> => {
  const endHeight = Number(process.env.END_HEIGHT);
  if (!isNaN(endHeight)) return endHeight;
  console.log("No valid END_HEIGHT, using latest mined");
  const status = await retryWithRotation(
    (client: CometClient) => client.status(),
    rpcUrls,
    { operation: "status" },
  );
  return status.syncInfo.latestBlockHeight;
};

/**
 * Fetches and stores validators addresses.
 * - moniker
 * - consensus public key
 * - account address
 * - valoper address
 * - valcons address
 */
const syncAddressBook = async (chainId: number, chainName: string) => {
  const validators = await prepareAddressBook(chainName, REST_API_URLS);
  await upsertValidators(
    validators.map((row) => ({
      chainId,
      moniker: row.moniker ?? "",
      account: row.account ?? "",
      valoper: row.valoper ?? "",
      valcons: row.valcons,
      consensusPubkey: row.consensusPubkey ?? "",
    })),
  );
};

const runCosmoshub = async () => {
  const config = parseCatchupConfig(process.env);
  // Node's performance clock starts at process entry; includes module/dotenv work.
  const budget = createWorkBudget({
    durationMs: config.invocationBudgetMs,
    startedAtMs: 0,
  });
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once("SIGTERM", interrupt);
  process.once("SIGINT", interrupt);
  try {
    budget.check(CATCHUP_LIMITS.controlReserveMs);
    const client = getSupabaseClient();
    const readBudget = createWorkBudget({
      durationMs: Math.min(
        CATCHUP_LIMITS.databaseCallMs,
        Math.floor(budget.remainingMs()),
      ),
      parent: budget,
      signal: stop.signal,
    });
    let chainId: number;
    try {
      const { response, details } = await observeDatabaseRequest(
        "select_chain",
        () =>
          client
            .from("chains")
            .select("id")
            .eq("name", "cosmoshub")
            .abortSignal(readBudget.signal)
            .single(),
        readBudget.signal,
      );
      if (!response || response.error) {
        const code = isNoRowsError(response?.error)
          ? "missing_chain"
          : details.postgrestCode ?? "transport";
        console.error(
          JSON.stringify({
            chain: "cosmoshub",
            phase: "failure",
            during: "startup",
            code,
            ...details,
          }),
        );
        throw new CatchupDatabaseError(
          code,
          response?.status ?? 0,
          false,
          false,
          details,
        );
      }
      chainId = parseInteger(response.data.id, "Cosmoshub chain ID");
    } finally {
      readBudget.dispose();
    }
    const result = await runCatchup({
      chainId,
      config,
      rpcUrls: TENDERMINT_RPC_URLS,
      budget,
      signal: stop.signal,
      log: (record) => console.log(JSON.stringify(record)),
      dependencies: {
        database: (scope) => createCatchupDatabase({ client, budget: scope }),
        addressBook: (scope) =>
          prepareAddressBook("cosmoshub", REST_API_URLS, scope),
      },
    });
    if (
      result.outcome.startsWith("failed_") ||
      result.outcome === "ownership_lost"
    )
      process.exitCode = 1;
    return result;
  } finally {
    process.removeListener("SIGTERM", interrupt);
    process.removeListener("SIGINT", interrupt);
    budget.dispose();
  }
};

/**
 * Store and log a single batch of slash events immediately.
 */
const storeVerifiedEvents = async (
  chainId: number,
  slashEvents: Record<number, BlockEvent[]>,
  rpcUrls: string[],
): Promise<void> => {
  if (Object.keys(slashEvents).length === 0) return;

  logSlashEvents(slashEvents);
  logDecodeSlashEvents(slashEvents);
  await insertSlashEvents(chainId, slashEvents);
  await processMissingTimestamps(chainId, rpcUrls);
};

/**
 * Use signing info heuristic to find slash events, then verify and store them.
 * Events are stored incrementally as they're verified for resilience.
 * This is O(log n) per slash event instead of O(n) for sequential scanning.
 */
const processChainWithHeuristic = async (
  chainId: number,
  startHeight: number,
  endHeight: number,
  rpcUrls: string[],
): Promise<number> => {
  // Step 1: Find slash events using signing info heuristic
  const detectedEvents = await findSlashEventsViaSigningInfo(
    rpcUrls,
    startHeight,
    endHeight,
  );

  if (detectedEvents.length === 0) {
    // No events found, but still update sync status to mark range as processed
    console.log(`[Heuristic] Updating sync status to height ${endHeight}...`);
    await updateLatestSynchronizedBlock(chainId, endHeight);
    return 0;
  }

  // Step 2: Get the unique blocks that need verification, sorted by height
  const slashBlocks = detectedEvents
    .filter((e) => e.estimatedJailBlock !== null)
    .map((e) => e.estimatedJailBlock as number)
    .sort((a, b) => a - b);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`[Verification] Starting block verification phase`);
  console.log(
    `[Verification] ${slashBlocks.length} potential slash blocks to verify`,
  );
  console.log(
    `[Verification] Storing events incrementally as they're verified`,
  );
  console.log(`${"=".repeat(60)}\n`);

  // Step 3: Verify each detected slash and store immediately
  const verifyStartTime = Date.now();
  let confirmedCount = 0;
  let storedCount = 0;
  const total = slashBlocks.length;
  let highestVerifiedBlock = startHeight;

  for (let i = 0; i < slashBlocks.length; i++) {
    const slashBlock = slashBlocks[i];
    const elapsed = Date.now() - verifyStartTime;
    const progress = Math.round(((i + 1) / total) * 100);
    const eta = i > 0 ? formatEta(elapsed, i, total) : "calculating...";

    console.log(
      `[Verification] Verifying block ${
        i + 1
      }/${total} (${progress}%) - ETA: ${eta}`,
    );
    console.log(
      `[Verification]   Block height: ${slashBlock.toLocaleString()}`,
    );

    // Fetch block results to confirm slash event
    let confirmedEvents: Record<number, BlockEvent[]> = {};
    const slashEvents = await processBlockRange(
      slashBlock,
      slashBlock,
      rpcUrls,
    );

    if (Object.keys(slashEvents).length > 0) {
      console.log(
        `[Verification]   ✓ Confirmed slash event at block ${slashBlock.toLocaleString()}`,
      );
      confirmedCount++;
      confirmedEvents = slashEvents;
    } else {
      console.log(
        `[Verification]   Block ${slashBlock.toLocaleString()} empty, checking adjacent blocks...`,
      );
      // Try adjacent blocks in case binary search is slightly off
      const adjacentEvents = await processBlockRange(
        slashBlock - 2,
        slashBlock + 2,
        rpcUrls,
      );
      if (Object.keys(adjacentEvents).length > 0) {
        const foundBlocks = Object.keys(adjacentEvents).join(", ");
        console.log(
          `[Verification]   ✓ Found slash event in adjacent blocks: ${foundBlocks}`,
        );
        confirmedCount++;
        confirmedEvents = adjacentEvents;
      } else {
        console.log(
          `[Verification]   ✗ No slash event found in range ${slashBlock - 2}-${
            slashBlock + 2
          }`,
        );
      }
    }

    // Store confirmed events immediately
    if (Object.keys(confirmedEvents).length > 0) {
      await storeVerifiedEvents(chainId, confirmedEvents, rpcUrls);
      storedCount += Object.keys(confirmedEvents).length;
      console.log(
        `[Verification]   📦 Stored to DB (total: ${storedCount} blocks with events)`,
      );
    }

    // Track highest verified block for progress
    highestVerifiedBlock = Math.max(highestVerifiedBlock, slashBlock + 2);

    // Update sync status periodically (every 10 verifications or at the end)
    if ((i + 1) % 10 === 0 || i === slashBlocks.length - 1) {
      await updateLatestSynchronizedBlock(chainId, highestVerifiedBlock);
      console.log(
        `[Verification]   💾 Progress saved (synced to block ${highestVerifiedBlock.toLocaleString()})`,
      );
    }
  }

  const totalTime = Date.now() - verifyStartTime;
  console.log(`\n${"=".repeat(60)}`);
  console.log(
    `[Verification] Complete: ${confirmedCount}/${total} slash events confirmed`,
  );
  console.log(`[Verification] Stored ${storedCount} blocks with slash events`);
  console.log(`[Verification] Verification time: ${formatDuration(totalTime)}`);
  console.log(`${"=".repeat(60)}\n`);

  // Final sync status update to endHeight
  console.log(`[Database] Updating sync status to height ${endHeight}...`);
  await updateLatestSynchronizedBlock(chainId, endHeight);
  console.log(`[Database] Sync status updated`);

  return confirmedCount;
};

const main = async () => {
  const chainName = CHAIN_NAME;
  const rpcUrls = TENDERMINT_RPC_URLS;

  if (chainName === "cosmoshub") return runCosmoshub();

  await upsertChains(supportedChains);
  const { id: chainId } = await selectChain(chainName);
  await syncAddressBook(chainId, chainName);

  const startHeight = await getStartHeight(chainId);
  const endHeight = await getEndHeight(rpcUrls);
  const processChainBatchSize = PROCESS_CHAIN_BATCH_SIZE;
  const fetchBatchSize = FETCH_BATCH_SIZE;

  // Check if USE_HEURISTIC env var is set
  const useHeuristic = process.env.USE_HEURISTIC !== "false";

  console.log("main()");
  console.log({ chainName, startHeight, endHeight, useHeuristic });

  if (useHeuristic) {
    // Use heuristic approach: O(log n) signing info-based detection
    await processChainWithHeuristic(chainId, startHeight, endHeight, rpcUrls);
  } else {
    // Use traditional sequential scan: O(n) block-by-block
    await processChain(
      chainId,
      startHeight,
      endHeight,
      processChainBatchSize,
      fetchBatchSize,
      rpcUrls,
    );
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { main, processChainWithHeuristic, queryAllSigningInfos };
