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

// chain-registry@1.69.62 omits Nois. Identity and REST addresses verified against
// https://github.com/cosmos/chain-registry/blob/faa9bfb64c9d3fc2ee2384216180c39a3e66e24c/nois/chain.json
// Upstream marks this network "killed"; metadata availability does not establish
// a live network or archival coverage. Keep the scheduling decision explicit.
const nois: ChainMetadata = {
  chain_name: "nois",
  chain_id: "nois-1",
  bech32_prefix: "nois",
  apis: {
    rest: [
      {
        address: "https://rest.lavenderfive.com:443/nois",
        provider: "Lavender.Five",
      },
      { address: "https://nois-api.polkachu.com", provider: "Polkachu" },
      { address: "https://m-nois.api.utsa.tech", provider: "UTSA" },
    ],
  },
};

const getChainInfo = (chainName: string): ChainMetadata | undefined =>
  chains.find(({ chain_name }) => chain_name === chainName) ??
  (chainName === "nois" ? nois : undefined);

export { chainAlias, ChainMetadata, getChainInfo };
