/**
 * Checks what your Ethereum RPC can do for the Liquity Agent Kit and prints a ready Claude Desktop config. Read-only. Usage:
 *   ETH_RPC_URL=https://... npm run doctor
 * The RPC URL is never printed; the config snippet uses a placeholder you paste your own URL into.
 */
import { resolve } from "node:path";
import { createLiquityClient, runDoctor } from "../src/index.js";

const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl) { console.error("Set ETH_RPC_URL first (see README Quick start)."); process.exit(2); }
const mark = (ok: boolean) => (ok ? "PASS" : "FAIL");
const report = await runDoctor(createLiquityClient({ rpcUrl }));
console.log(`Chain ${report.chainId}, head block ${report.headBlock}, ${report.latencyMs} ms per request\n`);
if (report.chainId !== 1) { console.error("This is not Ethereum mainnet. Use a mainnet RPC URL."); process.exit(1); }
for (const p of [...report.logs.probes, ...report.history.probes]) console.log(`  ${mark(p.ok)}  ${p.label}${p.reason ? `  (${p.reason})` : ""}`);
const c = report.capabilities;
const yes = (b: boolean) => (b ? "works" : "limited");
console.log(`\nWhat works on this RPC:\n  Protocol, price, Stability Pool, redemption tools : ${yes(c.coreTools)}\n  Governance and staking tools                      : ${yes(c.governanceTools)}\n  Wallet Troves (log-free sorted-list mode)         : ${yes(c.walletTrovesSortedListMode)}\n  Wallet Troves (log mode, fromBlock)               : ${yes(c.walletTrovesLogMode)}\n  Block-pinned history (old blocks)                 : ${yes(c.blockPinnedHistory)}`);
if (report.advice.length) console.log(`\nNotes:\n${report.advice.map((a) => `  - ${a}`).join("\n")}`);
const root = resolve(process.cwd());
const config = { mcpServers: { liquity: { command: "node", args: [resolve(root, "node_modules/tsx/dist/cli.mjs"), resolve(root, "src/mcp/stdio.ts")], env: { ETH_RPC_URL: "PASTE_YOUR_RPC_URL_HERE" } } } };
console.log(`\nClaude Desktop config for this folder (merge into your existing file; paste your own URL):\n${JSON.stringify(config, null, 2)}`);
process.exit(report.capabilities.coreTools ? 0 : 1);
