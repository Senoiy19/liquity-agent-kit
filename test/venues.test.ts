import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbi, type Hex } from "viem";
import { resolveRegisteredInitiatives, addressWords, clearExternalYieldCache, decodeRegistration, diffVenues, emptyVenueState, loadVenueState, LIQUITY_V2_MAINNET, scanInitiativeRegistrations, VenueWatcher, type Notifier } from "../src/index.js";
import { addGovernance, INIT_A, INIT_B, makeWorld, OWNER } from "./helpers/world.js";

const REAL_A = getAddress("0x4f9Fbb3f1E99B56e0Fe2892e623Ed36A76Fc605d"), REAL_B = getAddress("0xC54c1004621a0c17F886a68146df67948ec3AADc");
const initState = (registeredAt: bigint) => ({ registeredAt, status: 1, lastEpochClaim: 0n, claimable: 0n, votes: 0n, vetos: 0n, forEpoch: 0n, lastCounted: 0n, voteLQTY: 0n, vetoLQTY: 0n });
const GOV = getAddress(LIQUITY_V2_MAINNET.shared.governance.address);
const REG = getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address);
const withHook = parseAbi(["event RegisterInitiative(address initiative, address registrant, uint256 atEpoch, uint8 hookStatus)"]);
const noHook = parseAbi(["event RegisterInitiative(address initiative, address registrant, uint256 atEpoch)"]);
function regLog(w: ReturnType<typeof makeWorld>, block: bigint, initiative: string, hook: boolean, epoch = 86n) {
  const abi = hook ? withHook : noHook;
  const topics = encodeEventTopics({ abi: abi as never, eventName: "RegisterInitiative" } as never) as Hex[];
  const data = hook ? encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint8" }], [initiative as Hex, OWNER, epoch, 1])
    : encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [initiative as Hex, OWNER, epoch]);
  w.chain.logs.push({ address: GOV, blockNumber: block, topics, data, logIndex: w.chain.logs.length });
}
const pool = (id: string, tvl: number, apy = 6, project = "newproj") => ({ chain: "Ethereum", project, symbol: "BOLD-USDC", pool: id, tvlUsd: tvl, apy, apyBase: apy, apyReward: 0 });
const llamaWith = (...pools: unknown[]) => (async () => new Response(JSON.stringify({ status: "success", data: pools }))) as unknown as typeof fetch;
const rec = () => { const sent: Array<[string, string]> = []; const n: Notifier = { name: "t", async send(t, m) { sent.push([t, m]); } }; return { sent, n }; };
beforeEach(() => clearExternalYieldCache());

describe("initiative registration scan", () => {
  it("decodes both event shapes and ignores other events", () => {
    const w = makeWorld(); regLog(w, 5n, INIT_A, true); regLog(w, 6n, INIT_B, false);
    w.chain.logs.push({ address: GOV, blockNumber: 7n, topics: ["0x" + "11".repeat(32) as Hex], data: "0x", logIndex: 9 });
    const d = w.chain.logs.map((l) => decodeRegistration({ ...l }));
    expect(d[0]).toMatchObject({ initiative: INIT_A, atEpoch: 86n }); expect(d[1]).toMatchObject({ initiative: INIT_B }); expect(d[2]).toBeNull();
  });
  it("scans forward in small ranges that fit a free plan, with a request budget", async () => {
    const w = makeWorld(); w.chain.maxLogRange = 10n; w.chain.head = 1000n;
    regLog(w, 103n, INIT_A, true); regLog(w, 250n, INIT_B, false);
    w.chain.logs.push({ address: GOV, blockNumber: 120n, topics: ["0x" + "22".repeat(32) as Hex], data: "0x", logIndex: 99 });
    const full = await scanInitiativeRegistrations(w.chain.client(), 100n, 300n, { maxRange: 10, maxRequests: 100 });
    expect(full.found.map((f) => f.initiative)).toEqual([INIT_A, INIT_B]);
    expect(full).toMatchObject({ scannedTo: 300n, requests: 21, behind: false, logsSeen: 3, error: null }); expect(full.otherEventTopics).toHaveLength(1);
    const part = await scanInitiativeRegistrations(w.chain.client(), 100n, 300n, { maxRange: 10, maxRequests: 5 });
    expect(part).toMatchObject({ scannedTo: 149n, behind: true }); expect(part.found.map((f) => f.initiative)).toEqual([INIT_A]);
  });
  it("explains a range-limit failure and rejects a bad range", async () => {
    const w = makeWorld(); w.chain.maxLogRange = 5n;
    await expect(scanInitiativeRegistrations(w.chain.client(), 1n, 50n, { maxRange: 10 })).rejects.toThrow(/lower maxRange/);
    await expect(scanInitiativeRegistrations(w.chain.client(), 1n, 5n, { maxRange: 0 })).rejects.toThrow(/between 1 and 100000/);
  });
});

describe("shape-independent initiative discovery", () => {
  const word = (a: string) => `0x${"00".repeat(12)}${a.slice(2).toLowerCase()}`;
  it("picks address-shaped words and ignores amounts, epochs and the zero address", () => {
    const words = [word(REAL_A), "0x" + (10n ** 18n).toString(16).padStart(64, "0"), "0x" + (86n).toString(16).padStart(64, "0"), "0x" + "00".repeat(32), "0xzz", word(INIT_A)];
    expect(addressWords(words)).toEqual([REAL_A]);
  });
  const unknownShape = (w: ReturnType<typeof makeWorld>, block: bigint, a: string, b: string) =>
    w.chain.logs.push({ address: GOV, blockNumber: block, topics: ["0x" + "77".repeat(32) as Hex, word(b) as Hex], data: ("0x" + "00".repeat(31) + "05" + word(a).slice(2)) as Hex, logIndex: w.chain.logs.length });
  it("finds a new initiative from an event of unknown shape, remembers non-initiatives, and ignores an old one without alerting", async () => {
    const w = makeWorld(); const g = addGovernance(w); w.chain.maxLogRange = 10n; w.chain.head = 800n;
    g.initiatives.set(REAL_A.toLowerCase(), initState(50n)); // current epoch in the mock is 50: new
    g.initiatives.set(REAL_B.toLowerCase(), initState(3n)); // old
    const { sent, n } = rec(); const logs: string[] = [];
    const vw = new VenueWatcher({ client: w.chain.client(), notifiers: [n], log: (l) => logs.push(l), external: { fetchImpl: llamaWith(), cacheMs: 0 } });
    await vw.check();
    w.chain.head = 830n; unknownShape(w, 810n, REAL_A, "0x" + "ab".repeat(20)); unknownShape(w, 820n, REAL_B, "0x" + "cd".repeat(20));
    const r = await vw.check();
    expect(r.newInitiatives).toBe(1); expect(sent).toHaveLength(1); expect(sent[0]![1]).toContain(REAL_A);
    expect(vw.initiatives().sort()).toEqual([REAL_A, REAL_B].sort());
    expect(r.notes.join(" ")).toMatch(/not new/);
  });
});

describe("unregistered marker and adopt", () => {
  it("does not count an unregistered initiative (maximum-number marker) as registered", async () => {
    const w = makeWorld(); const g = addGovernance(w);
    g.initiatives.set(REAL_A.toLowerCase(), initState(2n ** 256n - 1n)); g.initiatives.set(REAL_B.toLowerCase(), initState(19n));
    const r = await resolveRegisteredInitiatives(w.chain.client(), [REAL_A, REAL_B, INIT_A]);
    expect(r.registered).toEqual([{ initiative: REAL_B, registeredAtEpoch: 19n }]);
    expect(r.notInitiatives.sort()).toEqual([REAL_A, INIT_A].sort());
  });
  it("adopts manually found initiatives silently and persists them", () => {
    const dir = mkdtempSync(join(tmpdir(), "va-")), statePath = join(dir, "s.json");
    const vw = new VenueWatcher({ client: makeWorld().chain.client(), notifiers: [], statePath });
    expect(vw.adopt([{ initiative: REAL_B, registeredAtEpoch: 19n }])).toBe(1); expect(vw.adopt([{ initiative: REAL_B, registeredAtEpoch: 19n }])).toBe(0);
    expect(Object.keys(loadVenueState(statePath).initiatives)).toEqual([REAL_B]);
  });
});

describe("rate limits", () => {
  const fake = (failFirst: number, always = false) => { let n = 0, calls = 0; return { calls: () => calls, client: { async getLogs() { calls++; if (always || n++ < failFirst) throw Object.assign(new Error("HTTP request failed.\n\nStatus: 429\nURL: https://x/key"), {}); return []; } } as never }; };
  it("retries a 429 with growing waits and then succeeds", async () => {
    const f = fake(2), waits: number[] = [];
    const r = await scanInitiativeRegistrations(f.client, 1n, 10n, { sleep: async (ms) => { waits.push(ms); } });
    expect(r).toMatchObject({ scannedTo: 10n, behind: false, error: null }); expect(waits).toEqual([500, 1000]);
  });
  it("keeps progress and reports an error when the RPC keeps refusing", async () => {
    const w = makeWorld(); let calls = 0; const real = w.chain.client();
    const client = { async getLogs(a: never) { calls++; if (calls > 2) throw new Error("Status: 429 compute units exceeded"); return (real as never as { getLogs: (x: never) => Promise<never[]> }).getLogs(a); } } as never;
    const r = await scanInitiativeRegistrations(client, 1n, 100n, { concurrency: 2, retries: 1, sleep: async () => {} });
    expect(r.scannedTo).toBe(20n); expect(r.behind).toBe(true); expect(r.error).toMatch(/rate-limiting/);
    expect(r.error).not.toContain("https://");
  });
});

describe("venue diff and state", () => {
  it("finds only new pools above the size floor with a yield", () => {
    const cur = [pool("a", 1e6), pool("b", 1e5), pool("c", 5e5, 0), pool("d", 5e5)].map((p) => ({ project: p.project, symbol: p.symbol, pool: p.pool, tvlUsd: p.tvlUsd, apyPercent: p.apy, apyBasePercent: null, apyRewardPercent: null, rewardShare: null, thirdParty: true as const }));
    expect(diffVenues({ a: { project: "x", symbol: "y", tvlUsd: 1, firstSeen: 0 } }, cur, 250_000).map((p) => p.pool)).toEqual(["d"]);
  });
  it("loads state defensively", () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-")), f = join(dir, "s.json");
    writeFileSync(f, JSON.stringify({ pools: { ok: { project: "p", symbol: "s", tvlUsd: 5, firstSeen: 1 }, bad: 7 }, initiatives: { "0x123": {}, [INIT_A]: { atEpoch: "3", blockNumber: "9" } }, lastBlock: "12abc", collaterals: -4, poolsSeeded: true }));
    const s = loadVenueState(f);
    expect(Object.keys(s.pools)).toEqual(["ok"]); expect(Object.keys(s.initiatives)).toEqual([INIT_A]); expect(s.lastBlock).toBeNull(); expect(s.collaterals).toBeNull(); expect(s.poolsSeeded).toBe(true);
    writeFileSync(f, "{broken"); expect(loadVenueState(f)).toEqual(emptyVenueState());
  });
});

describe("venue watcher", () => {
  it("seeds a baseline silently, then alerts on a new venue, a new initiative and a new branch, and remembers across restarts", async () => {
    const w = makeWorld(); const g = addGovernance(w); w.chain.maxLogRange = 10n; w.chain.head = 5000n;
    g.initiatives.set(REAL_A.toLowerCase(), initState(50n));
    let collaterals = 3n; const reg = w.chain.contracts.get(REG.toLowerCase())!;
    w.chain.add(REG, { abi: reg.abi, call: (fn, a, c) => (fn === "totalCollaterals" ? collaterals : reg.call(fn, a, c)) });
    const dir = mkdtempSync(join(tmpdir(), "vw-")), statePath = join(dir, "state.json"), { sent, n } = rec();
    let list = [pool("old1", 2e6)];
    const mk = () => new VenueWatcher({ client: w.chain.client(), notifiers: [n], statePath, external: { fetchImpl: (async () => new Response(JSON.stringify({ data: list }))) as unknown as typeof fetch, cacheMs: 0 } });
    const a = mk(); const first = await a.check();
    expect(sent).toHaveLength(0); expect(first.notes.join(" ")).toMatch(/baseline/);
    list = [pool("old1", 2e6), pool("new1", 900_000, 9), pool("tiny", 10_000)];
    w.chain.head = 5030n; regLog(w, 5012n, REAL_A, true); collaterals = 4n;
    const second = await a.check();
    expect(second).toMatchObject({ newPools: 1, newInitiatives: 1, newBranches: 1 });
    expect(sent.map((s) => s[0])).toEqual(["New BOLD venue", "New governance initiative", "New Liquity collateral branch"]);
    expect(sent[0]![1]).toMatch(/newproj.*\$900,000.*9\.0% APY.*not reviewed/); expect(sent[1]![1]).toContain(REAL_A); expect(sent[2]![1]).toMatch(/4 collateral branches/);
    expect(a.initiatives()).toEqual([REAL_A]);
    expect(JSON.parse(readFileSync(statePath, "utf8")).lastBlock).toBe("5030");
    sent.length = 0; w.chain.head = 5040n;
    const again = await mk().check(); // restart: state comes from disk, nothing re-alerts
    expect(again).toMatchObject({ newPools: 0, newInitiatives: 0, newBranches: 0 }); expect(sent).toHaveLength(0);
  });
  it("keeps working when one part fails, and never leaks URLs", async () => {
    const w = makeWorld(); w.chain.head = 100n; const logs: string[] = [];
    const bad = (async () => { throw new Error("boom https://yields.llama.fi/secret"); }) as unknown as typeof fetch;
    const r = await new VenueWatcher({ client: w.chain.client(), notifiers: [], log: (l) => logs.push(l), external: { fetchImpl: bad, cacheMs: 0 } }).check();
    expect(r.notes.join(" ")).toMatch(/Venue list unavailable/); expect(logs.join(" ")).not.toContain("yields.llama.fi");
    expect(r.notes.join(" ")).toMatch(/Started watching for new governance initiatives/);
  });
});
