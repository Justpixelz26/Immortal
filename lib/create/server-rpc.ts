import "../server-only.js";
import { serverEnv } from "../env.js";
import type { SolNetwork } from "../types.js";
import { rpcClient } from "./solana-rpc.js";

export const serverRpc = (network: SolNetwork) => rpcClient(serverEnv().rpc[network]);
export const parseNetwork = (v: string | null, fallback: SolNetwork = "mainnet"): SolNetwork | null =>
  v === null || v === "" ? fallback : v === "mainnet" || v === "devnet" ? v : null;
