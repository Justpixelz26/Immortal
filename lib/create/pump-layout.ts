/**
 * Pump.fun on-chain layouts used for read-only checks, taken from the IDL shipped in
 * @pump-fun/pump-sdk 4.3.1 (src/idl/pump.json, pump_fees.json). Decoding by hand keeps
 * Anchor out of the server bundle; test/create/pump-layout.test.ts cross-checks against the SDK.
 */
import { PublicKey } from "@solana/web3.js";
import { pubkeyAt, u64At } from "./solana-rpc.js";

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_FEES_PROGRAM = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const METAPLEX_PROGRAM = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";

export const BONDING_CURVE_DISC = [23, 183, 248, 55, 96, 216, 172, 96];
export const SHARING_CONFIG_DISC = [216, 74, 9, 0, 56, 140, 93, 75];
export const CREATE_V2_DISC = [214, 144, 76, 236, 95, 139, 49, 180];

const pda = (seeds: Buffer[], program: string) => PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0].toBase58();
export const bondingCurveAddress = (mint: string) => pda([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], PUMP_PROGRAM);
export const sharingConfigAddress = (mint: string) => pda([Buffer.from("sharing-config"), new PublicKey(mint).toBuffer()], PUMP_FEES_PROGRAM);
export const holderRewardsAddress = (mint: string) => pda([Buffer.from("holder-rewards"), new PublicKey(mint).toBuffer()], PUMP_PROGRAM);
export const metaplexMetadataAddress = (mint: string) =>
  pda([Buffer.from("metadata"), new PublicKey(METAPLEX_PROGRAM).toBuffer(), new PublicKey(mint).toBuffer()], METAPLEX_PROGRAM);

const hasDisc = (data: Uint8Array, disc: number[]) => data.length >= 8 && disc.every((b, i) => data[i] === b);

export interface CurveState {
  virtualTokenReserves: bigint;
  virtualQuoteReserves: bigint;
  realTokenReserves: bigint;
  realQuoteReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
  creator: string;
  quoteMint: string | null;
}

/** BondingCurve: disc(8) | 5×u64 | complete bool | creator pubkey | mayhem bool | cashback bool | quote_mint pubkey | … */
export function decodeBondingCurve(data: Uint8Array): CurveState | null {
  if (!hasDisc(data, BONDING_CURVE_DISC) || data.length < 81) return null;
  const quoteOk = data.length >= 51 + 32 + 32;
  return {
    virtualTokenReserves: u64At(data, 8),
    virtualQuoteReserves: u64At(data, 16),
    realTokenReserves: u64At(data, 24),
    realQuoteReserves: u64At(data, 32),
    tokenTotalSupply: u64At(data, 40),
    complete: data[48] === 1,
    creator: pubkeyAt(data, 49),
    quoteMint: quoteOk ? pubkeyAt(data, 83) : null,
  };
}

/** SharingConfig: disc(8) | bump u8 | version u8 | status u8 | mint | admin | admin_revoked bool | vec<{address, share_bps u16}> */
export function decodeSharingConfig(data: Uint8Array): { mint: string; admin: string; adminRevoked: boolean; shareholders: { address: string; shareBps: number }[] } | null {
  if (!hasDisc(data, SHARING_CONFIG_DISC) || data.length < 80) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = dv.getUint32(76, true);
  const shareholders: { address: string; shareBps: number }[] = [];
  for (let i = 0; i < n && 80 + (i + 1) * 34 <= data.length; i++) {
    const o = 80 + i * 34;
    shareholders.push({ address: pubkeyAt(data, o), shareBps: dv.getUint16(o + 32, true) });
  }
  return { mint: pubkeyAt(data, 11), admin: pubkeyAt(data, 43), adminRevoked: data[75] === 1, shareholders };
}

/** SOL-quoted price per whole token and market cap in SOL (6-decimal pump tokens). */
export function curvePrice(c: CurveState): { priceSol: number; marketCapSol: number } | null {
  if (c.virtualTokenReserves === BigInt(0)) return null;
  const priceSol = Number(c.virtualQuoteReserves) / 1e9 / (Number(c.virtualTokenReserves) / 1e6);
  return { priceSol, marketCapSol: priceSol * (Number(c.tokenTotalSupply) / 1e6) };
}
