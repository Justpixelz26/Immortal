// Claude handoff: replace these adapter functions with reviewed, real integrations.
// Never mark an identity as Bitcoin-confirmed based on a local hash or a demo.
export const integrations = {
  async connectWallet() { return { ok:false, reason:"Solana wallet integration is not connected in this front-end preview." }; },
  async retrieveInscription(id) { return { ok:false, reason:"Bitcoin inscription provider is not connected. No on-chain lookup has been performed.", id }; },
  async lookupMint(mint) { return { ok:false, reason:"Solana mint lookup requires a verified RPC integration.", mint }; },
  async launchToken() { return { ok:false, reason:"Pump.fun launch integration requires non-custodial signing and explicit authorization." }; },
  async inscribeDNA() { return { ok:false, reason:"Bitcoin inscription integration is not connected." }; },
  async sendAgentMessage() { return { ok:false, reason:"AI inference is not configured. No response has been generated." }; },
  async getTreasury() { return { ok:false, reason:"Treasury integration is not connected." }; },
};
