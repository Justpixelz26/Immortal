import { z } from "zod";
import { json, fail, limited, sameOrigin, readJson, run } from "../../lib/http.js";
import { createNonce, signInMessage, associationMessage, isSolAddress, signingDomain } from "../../lib/wallet-auth.js";
import { EvidenceSchema } from "../../lib/association.js";

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const Body = z
  .object({
    wallet: z.string(),
    purpose: z.string().regex(/^[a-z][a-z0-9_:-]{2,39}$/, "Unknown purpose"),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    token: z.object({ mint: z.string().regex(B58), network: z.enum(["mainnet", "devnet"]) }).strict().nullable().optional(),
    association: z
      .object({ mint: z.string().regex(B58), network: z.enum(["mainnet", "devnet"]), kind: z.enum(["launched", "verified_creator"]), evidence: EvidenceSchema })
      .strict()
      .optional(),
  })
  .strict();

/**
 * POST /api/auth/nonce — a one-time nonce and the exact message the wallet must sign.
 * purpose "publish": { fingerprint, token? } (token = the DNA's mint, when it names one).
 * purpose "associate": { fingerprint, association: { mint, network, kind, evidence } }.
 * The domain is pinned to the configured site host (not the Host header), so a phishing proxy
 * cannot obtain a message that names its own domain yet verifies here.
 */
export async function POST(req: Request): Promise<Response> {
  return run(async () => {
    if (!sameOrigin(req)) return fail("Cross-site request refused.", 403);
    const limit = await limited(req, "auth-nonce", 60, 20);
    if (limit) return limit;
    const raw = await readJson(req, 4_096);
    if (!raw.ok) return raw.res;
    const parsed = Body.safeParse(raw.value);
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Invalid request", 422);
    const { wallet, purpose, fingerprint, token, association } = parsed.data;
    if (!isSolAddress(wallet)) return fail("That is not a Solana wallet address.", 422);
    if ((purpose === "publish" || purpose === "associate") && !fingerprint) return fail("This signature needs the DNA fingerprint.", 422);
    if (purpose === "associate" && !association) return fail("Associating needs the mint, network, kind and evidence.", 422);
    if (token && !isSolAddress(token.mint)) return fail("Invalid mint address.", 422);
    if (association && !isSolAddress(association.mint)) return fail("Invalid mint address.", 422);
    const domain = signingDomain(req);
    if (!domain) return fail("Wallet signing is not configured on this deployment (IMMORTAL_SITE_URL is missing).", 503);
    const nonce = await createNonce(wallet, purpose);
    const message =
      purpose === "associate"
        ? associationMessage({ domain, wallet, fingerprint: fingerprint!, nonce, ...association! })
        : signInMessage({ wallet, nonce, purpose, fingerprint, token: token ?? null, domain });
    return json({ nonce, domain, message });
  });
}
