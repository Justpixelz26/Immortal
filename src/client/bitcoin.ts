/**
 * Browser bundle dist/vendor/bitcoin.js: non-custodial Ordinals commit/reveal (ephemeral reveal key,
 * user's wallet pays one plain send) and Bitcoin wallet adapters (Xverse, UniSat, Leather).
 */
export * from "./btc-client.js";
export * from "./btc-wallets.js";
import { hex as scureHex } from "@scure/base";
/** Ephemeral reveal key from its saved hex form (resume path). */
export const fromHexKey = (h: string): Uint8Array => scureHex.decode(h);
