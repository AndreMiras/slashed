import { createServer } from "node:http";

import { toBech32 } from "@cosmjs/encoding";
import {
  QuerySigningInfoRequest,
  QuerySigningInfoResponse,
  QuerySigningInfosRequest,
  QuerySigningInfosResponse,
} from "cosmjs-types/cosmos/slashing/v1beta1/query";
import { ValidatorSigningInfo } from "cosmjs-types/cosmos/slashing/v1beta1/slashing";

export const fakeAddress = (index: number) =>
  toBech32("cosmosvalcons", Buffer.alloc(20, index));
export interface FakeTransition {
  readonly q: number;
  readonly address: string;
}
export interface FakeRequest {
  readonly method: string;
  readonly height: number;
  readonly path?: string;
  readonly address?: string;
}
/** Synthetic full responses, loopback only; includes no collected/live data. */
export const fakeCosmos = async () => {
  const calls: FakeRequest[] = [];
  const model: {
    head: number;
    transitions: FakeTransition[];
    stall: (request: FakeRequest) => boolean;
    before: (request: FakeRequest) => void;
    malformed: boolean;
    queryError: boolean;
  } = {
    head: 1000,
    transitions: [] as FakeTransition[],
    stall: () => false,
    before: () => {},
    malformed: false,
    queryError: false,
  };
  const hash = "AB".repeat(32);
  const id = { hash, parts: { total: 1, hash } };
  const time = "2026-02-16T22:32:47.623456789Z";
  const addresses = () =>
    Array.from(
      new Set([fakeAddress(1), ...model.transitions.map((t) => t.address)]),
    );
  const info = (height: number, address: string) =>
    ValidatorSigningInfo.fromPartial({
      address,
      startHeight: BigInt(1),
      jailedUntil: {
        seconds: BigInt(
          100 +
            model.transitions.filter(
              (t) => t.address === address && t.q <= height,
            ).length,
        ),
        nanos: 0,
      },
    });
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.setHeader("content-type", "application/json");
      if (req.url?.includes("node_info"))
        res.end(
          JSON.stringify({ default_node_info: { network: "cosmoshub-4" } }),
        );
      else
        res.end(
          JSON.stringify({
            validators: [
              {
                operator_address: toBech32(
                  "cosmosvaloper",
                  Buffer.alloc(20, 1),
                ),
                consensus_pubkey: {
                  "@type": "/cosmos.crypto.ed25519.PubKey",
                  key: Buffer.alloc(32, 1).toString("base64"),
                },
                description: { moniker: "Synthetic validator" },
              },
            ],
            pagination: { next_key: null },
          }),
        );
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const request = JSON.parse(Buffer.concat(chunks).toString()) as {
      id: number;
      method: string;
      params: { height?: string; path?: string; data?: string };
    };
    const height = Number(request.params?.height ?? 0);
    const data = Buffer.from(request.params?.data ?? "", "hex");
    const address = request.params?.path?.endsWith("/SigningInfo")
      ? QuerySigningInfoRequest.decode(data).consAddress
      : undefined;
    const call: FakeRequest = {
      method: request.method,
      height,
      path: request.params?.path,
      address,
    };
    calls.push(call);
    model.before(call);
    if (model.stall(call)) return;
    let result: unknown;
    if (request.method === "status")
      result = {
        node_info: {
          id: "01",
          network: "cosmoshub-4",
          version: "0.37.5",
          listen_addr: "tcp://fixture:26656",
          channels: "",
          moniker: "synthetic",
          other: {},
          protocol_version: { app: "1", block: "11", p2p: "8" },
        },
        sync_info: {
          latest_block_hash: hash,
          latest_app_hash: hash,
          latest_block_height: String(model.head),
          latest_block_time: time,
          catching_up: false,
        },
        validator_info: {
          address: "01",
          voting_power: "1",
          pub_key: {
            type: "tendermint/PubKeyEd25519",
            value: Buffer.alloc(32, 1).toString("base64"),
          },
        },
      };
    else if (request.method === "block")
      result = {
        block_id: id,
        block: {
          header: {
            height: String(height),
            chain_id: "cosmoshub-4",
            time,
            version: { block: "11", app: "1" },
            last_block_id: id,
            last_commit_hash: hash,
            data_hash: hash,
            validators_hash: hash,
            next_validators_hash: hash,
            consensus_hash: hash,
            app_hash: hash,
            last_results_hash: hash,
            evidence_hash: hash,
            proposer_address: "01",
          },
          last_commit: {
            height: String(height - 1),
            round: 0,
            block_id: id,
            signatures: [],
          },
          data: { txs: [] },
          evidence: { evidence: [] },
        },
      };
    else if (request.method === "block_results")
      result = {
        height: String(height),
        begin_block_events: [],
        end_block_events: [],
        txs_results: model.transitions
          .filter((t) => t.q === height)
          .map((t) => ({
            code: 0,
            events: [
              {
                type: model.malformed
                  ? "unknown_consumer_slash"
                  : "execute_consumer_chain_slash",
                attributes: [
                  { key: "module", value: "provider" },
                  { key: "validator_address", value: t.address },
                  { key: "infraction_type", value: "INFRACTION_DOWNTIME" },
                  { key: "infraction_height", value: "1" },
                  { key: "valset_update_id", value: "1" },
                  { key: "msg_index", value: "0" },
                ],
              },
            ],
          })),
      };
    else if (request.method === "abci_query") {
      const value = address
        ? QuerySigningInfoResponse.encode({
            valSigningInfo: info(height, address),
          }).finish()
        : (() => {
            const page = QuerySigningInfosRequest.decode(data).pagination!;
            const all = addresses();
            const offset = Number(page.offset);
            return QuerySigningInfosResponse.encode({
              info: all.slice(offset, offset + 100).map((a) => info(height, a)),
              pagination: {
                total: BigInt(all.length),
                nextKey:
                  offset + 100 < all.length
                    ? Buffer.from([1])
                    : new Uint8Array(),
              },
            }).finish();
          })();
      result = {
        response: {
          code: model.queryError ? 1 : 0,
          height: String(height),
          value: Buffer.from(value).toString("base64"),
        },
      };
    } else {
      res.writeHead(400);
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing loopback server address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    model,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
