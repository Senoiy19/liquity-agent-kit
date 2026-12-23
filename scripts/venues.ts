/**
 * One-shot new-venue check, and a way to test the governance-initiative scan on your RPC. Usage:
 *   ETH_RPC_URL=https://... npm run venues -- [--backfill-blocks 2000] [--max-range 10]
 * --backfill-blocks N first scans the last N blocks of Governance logs (without saving anything) and prints what it found, so you can
 * see the scan works on your plan. Then it runs the normal check, which records state in ~/.liquity-agent-kit/venue-state.json.
 * The first normal run only records a baseline; run it again later to see what is new.
 */
import { resolveRegisteredInitiatives, configureExternalYields, consoleNotifier, createLiquityClient, defaultVenueStatePath, defaultYieldCachePath, scanInitiativeRegistrations, VenueWatcher, type Notifier } from "../src/index.js";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : undefined; };
const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl) { console.error("Set ETH_RPC_URL first (see README Quick start)."); process.exit(2); }
configureExternalYields({ diskCache: defaultYieldCachePath() });
const client = createLiquityClient({ rpcUrl });
const maxRange = Number(arg("--max-range") ?? 10), back = Number(arg("--backfill-blocks") ?? 0);
let found: Array<{ initiative: `0x${string}`; registeredAtEpoch: bigint }> = [];
if (back > 0) {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const t0 = Date.now();
  const s = await scanInitiativeRegistrations(client, head - BigInt(back) + 1n, head, { maxRange, maxRequests: Math.ceil(back / maxRange) + 1 });
  console.log(`Scanned blocks ${head - BigInt(back) + 1n}-${s.scannedTo} in ${s.requests} requests (${((Date.now() - t0) / 1000).toFixed(1)}s): ${s.logsSeen} Governance logs, ${s.found.length} initiative registrations.`);
  for (const f of s.found) console.log(`  - ${f.initiative} registered in epoch ${f.atEpoch} at block ${f.blockNumber}`);
  const cands = [...new Set([...s.found.map((f) => f.initiative), ...s.addressesSeen])];
  console.log(`  Address-shaped values in those logs: ${cands.length}.`);
  if (cands.length) { const r = await resolveRegisteredInitiatives(client, cands); console.log(`  Registered initiatives among them: ${r.registered.length}.`); found = r.registered; for (const i of r.registered) console.log(`  - ${i.initiative} (registered in epoch ${i.registeredAtEpoch})`); }
  if (s.error) console.log(`  ! ${s.error}`);
  if (s.otherEventTopics.length) console.log(`  Other Governance event types seen (topic hashes): ${s.otherEventTopics.join(", ")}`);
  if (s.logsSeen === 0) console.log("  (No Governance activity in this range. That is normal for a short window; try a larger --backfill-blocks.)");
}
const print: Notifier = { name: "print", async send(title, message) { console.log(`\n== ${title} ==\n${message}`); } };
const w = new VenueWatcher({ client, notifiers: [consoleNotifier, print], statePath: defaultVenueStatePath(), maxRange });
if (found.length) console.log(`Saved ${w.adopt(found)} initiative(s) for your governance reminders (without alerts).`);
const r = await w.check();
console.log(`\nNew venues: ${r.newPools}, new initiatives: ${r.newInitiatives}, new branches: ${r.newBranches}`);
for (const n of r.notes) console.log(`- ${n}`);
