import { prepareAddressBook } from "../../src/address-book";
import { parseCatchupConfig } from "../../src/catchup-config";
import { createCatchupDatabase } from "../../src/catchup-database";
import { runCatchup } from "../../src/catchup-runner";
import { createWorkBudget } from "../../src/work-budget";
import { localEnvironment, serviceClient } from "./helpers";

localEnvironment();
const endpoint = new URL(process.env.TEST_COSMOS_URL!);
if (endpoint.hostname !== "127.0.0.1" || endpoint.protocol !== "http:")
  throw new Error("Only loopback fake Cosmos is allowed");
const config = parseCatchupConfig({
  CATCHUP_INVOCATION_BUDGET_MS: "60000",
  CATCHUP_WINDOW_BUDGET_MS: "60000",
  CATCHUP_WINDOW_HEIGHTS: process.env.TEST_WINDOW_HEIGHTS ?? "200",
  RPC_MIN_INTERVAL_MS: "1",
  END_HEIGHT: process.env.TEST_TARGET,
});
const budget = createWorkBudget({
  durationMs: config.invocationBudgetMs,
  startedAtMs: 0,
});
const stop = new AbortController();
const interrupt = () => stop.abort();
process.once("SIGTERM", interrupt);
process.once("SIGINT", interrupt);
runCatchup({
  chainId: 1,
  config,
  rpcUrls: [endpoint.href],
  budget,
  signal: stop.signal,
  log: (record) => {
    process.send?.({ type: "log", record });
    if (
      record.phase === "receipt" &&
      process.env.TEST_PAUSE_AFTER_RECEIPT === "1"
    )
      process.kill(process.pid, "SIGSTOP");
  },
  dependencies: {
    database: (scope) =>
      createCatchupDatabase({ client: serviceClient(), budget: scope }),
    addressBook: (scope) =>
      prepareAddressBook("cosmoshub", [endpoint.href], scope),
  },
})
  .then((result) => {
    process.send?.({ type: "result", result });
    process.exitCode = result.outcome.startsWith("failed_") ? 1 : 0;
  })
  .catch(() => {
    process.exitCode = 1;
  })
  .finally(() => {
    budget.dispose();
    process.removeListener("SIGTERM", interrupt);
    process.removeListener("SIGINT", interrupt);
    process.disconnect?.();
  });
