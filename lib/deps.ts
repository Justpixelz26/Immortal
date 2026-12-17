/**
 * Production wiring of the pure orchestration modules (publish, associate, verify). Kept in one
 * place so api/ handlers stay thin and tests can swap any dependency.
 */
import "./server-only.js";
import { getAgent, insertAgent, insertAssociation, setPreservation } from "./db.js";
import { networks, serverEnv } from "./env.js";
import { getTokenInfo } from "./token-info.js";
import { checkCreator } from "./create/creator-check.js";
import { verifyLaunch } from "./create/launch-verify.js";
import { serverRpc } from "./create/server-rpc.js";
import { publicOrigin, verifyMetaQuery } from "./create/meta-sign.js";
import { isSolAddress, signInMessage, verifyAssociationSignature, verifyWalletSignature } from "./wallet-auth.js";
import { retrieveFromChain, tipHeight } from "./btc/esplora.js";
import { verifyDnaBytes } from "./resurrect.js";
import type { PublishDeps } from "./create/publish.js";
import type { AssociateDeps } from "./association.js";
import type { VerifyDeps } from "./verify.js";
import type { SolNetwork } from "./types.js";

export function isImmortalMetaUriFor(origin: string) {
  return (uri: string, mint: string, name: string, symbol: string, network: SolNetwork) => {
    try {
      const u = new URL(uri);
      if (u.origin !== origin || u.pathname !== `/api/meta/${mint}`) return false;
      const sealed = verifyMetaQuery(mint, u.searchParams);
      return !!sealed && sealed.name === name && sealed.symbol === symbol && sealed.network === network;
    } catch {
      return false;
    }
  };
}

const tokenInfoFor = (mint: string, network: SolNetwork) => getTokenInfo(mint, network, { rpc: serverRpc(network), jupiterKey: serverEnv().jupiterKey || undefined });

export function publishDeps(req: Request, domain: string): PublishDeps {
  const origin = publicOrigin(req);
  const n = networks().pump;
  return {
    domain,
    origin,
    pumpNetwork: n.network,
    pumpLaunchAllowed: n.launchAllowed,
    isSolAddress,
    isImmortalMetaUri: isImmortalMetaUriFor(origin),
    verifySignature: async (p) => ((await verifyWalletSignature(p)) ? signInMessage(p) : null),
    tokenInfo: tokenInfoFor,
    checkCreator: (mint, wallet, network) => checkCreator(mint, wallet, serverRpc(network)),
    verifyLaunch: (signature, mint, wallet, network) => verifyLaunch({ signature, mint, wallet, rpc: serverRpc(network) }),
    insert: insertAgent,
    founderWallet: serverEnv().founderWallet,
  };
}

export function associateDeps(req: Request, domain: string): AssociateDeps {
  const origin = publicOrigin(req);
  const n = networks().pump;
  return {
    domain,
    origin,
    pumpNetwork: n.network,
    pumpLaunchAllowed: n.launchAllowed,
    isSolAddress,
    getAgent,
    verifySignature: ({ signatureB58, ...p }) => verifyAssociationSignature({ ...p, signatureB58 }),
    verifyLaunch: (signature, mint, wallet, network) => verifyLaunch({ signature, mint, wallet, rpc: serverRpc(network) }),
    isImmortalMetaUri: isImmortalMetaUriFor(origin),
    checkCreator: (mint, wallet, network) => checkCreator(mint, wallet, serverRpc(network)),
    tokenInfo: tokenInfoFor,
    insert: insertAssociation,
  };
}

export function verifyDeps(): VerifyDeps {
  return {
    getAgent,
    setPreservation,
    retrieve: retrieveFromChain,
    verifyBytes: (bytes, fp) => verifyDnaBytes(bytes, fp),
    tipHeight,
    deploymentNetwork: networks().btc.network,
  };
}
