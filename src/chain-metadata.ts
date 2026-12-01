import { Chain } from "@chain-registry/types";
import { chains } from "chain-registry";

/**
 * Maps our application chain name to the chain-registry one.
 */
const chainAlias = (chainName: string): string =>
  ({
    gravity: "gravitybridge",
  })[chainName] || chainName;

type ChainMetadata = Pick<
  Chain,
  "chain_name" | "chain_id" | "bech32_prefix" | "apis"
>;

const getChainInfo = (chainName: string): Chain | undefined =>
  chains.find(({ chain_name }) => chain_name === chainName);

export { chainAlias, ChainMetadata, getChainInfo };
