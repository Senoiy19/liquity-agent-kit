/**
 * List a wallet's open Troves on one branch.
 *   ETH_RPC_URL=... WALLET=0x... TROVE_BRANCH=WETH npx tsx examples/wallet-troves.ts
 * By default no eth_getLogs is used: it walks the sorted Trove list and checks ownerOf, so it works on RPC plans that cap
 * log ranges, but it can miss zombie Troves. Check `complete` in the output.
 * Optionally set FROM_BLOCK=<block at/before branch deployment> to scan Transfer logs instead (finds zombie Troves too, needs
 * a provider with wide log ranges; lower MAX_BLOCK_RANGE if you see range errors).
 */
import { createLiquityClient, executeTool } from "../src/index.js";

const { ETH_RPC_URL, WALLET, FROM_BLOCK, TROVE_BRANCH = "WETH", MAX_BLOCK_RANGE } = process.env;
if (!ETH_RPC_URL || !WALLET) throw new Error("Set ETH_RPC_URL and WALLET.");
const client = createLiquityClient({ rpcUrl: ETH_RPC_URL });
const outcome = await executeTool("liquity_get_wallet_troves", {
  branch: TROVE_BRANCH, owner: WALLET, ...(FROM_BLOCK ? { fromBlock: FROM_BLOCK } : {}), ...(MAX_BLOCK_RANGE ? { maxBlockRange: MAX_BLOCK_RANGE } : {})
}, { client });
console.log(JSON.stringify(outcome, null, 2));
