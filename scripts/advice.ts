/**
 * Prints yield and position advice for a wallet in plain text, with a timing breakdown. Usage:
 *   ETH_RPC_URL=https://... npm run advice -- 0xYourWallet [--no-outside]
 */
import { configureExternalYields, createLiquityClient, defaultYieldCachePath, getPositionAdvice } from "../src/index.js";
import { formatUnits, type Address } from "viem";

const owner = process.argv[2];
const rpcUrl = process.env.ETH_RPC_URL;
if (!owner || !/^0x[0-9a-fA-F]{40}$/.test(owner)) { console.error("Usage: npm run advice -- 0xYourWallet [--no-outside]"); process.exit(2); }
if (!rpcUrl) { console.error("Set ETH_RPC_URL first (see README Quick start)."); process.exit(2); }
configureExternalYields({ diskCache: defaultYieldCachePath() });
const client = createLiquityClient({ rpcUrl });
const t0 = Date.now(), lines: string[] = [];
const r = await getPositionAdvice(client, owner as Address, { ...(process.argv.includes("--no-outside") ? { external: false as const } : { external: {} }), onTiming: (p, ms) => lines.push(`  ${p}: ${(ms / 1000).toFixed(1)}s`) });
const b = (v: bigint) => Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 2 });
console.log(`\nWallet ${r.data.owner}\nBOLD in wallet: ${b(r.data.walletBold)}`);
for (const p of r.data.stabilityPoolPositions) console.log(`Stability Pool ${p.branch}: ${b(p.deposit)} BOLD (pending yield ${b(p.pendingYield)}, stashed collateral ${b(p.stashedCollateral)})`);
for (const t of r.data.troves) console.log(`Trove ${t.branch} ${t.id.toString().slice(0, 10)}…: debt ${b(t.debt)} BOLD at ${Number(formatUnits(t.rate, 16)).toFixed(2)}%, ${t.debtShareBelowRate === null ? "queue position unknown" : `${(t.debtShareBelowRate * 100).toFixed(0)}% of branch debt pays less`}`);
console.log("\nObservations:"); for (const o of r.data.observations) console.log(`- [${o.severity}] ${o.message}`);
if (r.warnings.length) { console.log("\nWarnings:"); r.warnings.forEach((w) => console.log(`- ${w}`)); }
console.log(`\nTiming (total ${(Date.now() - t0) / 1000}s):\n${lines.join("\n")}`);
