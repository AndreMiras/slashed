import _ from "lodash";

import { CompletionPayload } from "./catchup-types";
import { chainAlias, getChainInfo } from "./chain-metadata";
import { MAX_MONIKER_LENGTH_WITH_OMISSION, OMISSION } from "./constants";
import { operatorAddressToAccount, pubKeyToBench32 } from "./utils";
import { fetchAllValidators } from "./validator-rest";
import { WorkBudget } from "./work-budget";

/** Prepare only; the protected runner persists this with atomic completion. */
export const prepareAddressBook = async (
  chainName: string,
  restUrls: string[],
  budget?: WorkBudget,
): Promise<CompletionPayload["validators"]> => {
  const chain = getChainInfo(chainAlias(chainName));
  if (!chain) throw new Error("Missing chain registry metadata");
  budget?.check();
  const validators = await fetchAllValidators(
    chain,
    restUrls.length
      ? restUrls
      : (chain.apis?.rest ?? []).map(({ address }) => address),
    budget
      ? {
          signal: budget.signal,
          deadlineMs: budget.deadlineMs,
          now: budget.now,
          wallNow: Date.now,
        }
      : {},
  );
  budget?.check();
  return validators.map(
    ({ operator_address, consensus_pubkey, description }) => ({
      moniker: _.truncate(description.moniker, {
        length: MAX_MONIKER_LENGTH_WITH_OMISSION,
        omission: OMISSION,
      }),
      account: operatorAddressToAccount(operator_address),
      valoper: operator_address,
      valcons: pubKeyToBench32(
        `${chain.bech32_prefix ?? ""}valcons`,
        consensus_pubkey.key,
      ),
      consensusPubkey: consensus_pubkey.key,
    }),
  );
};
