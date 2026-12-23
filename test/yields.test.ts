import { describe, expect, it, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearExternalYieldCache, configureExternalYields, fetchExternalYields, fetchExternalYieldsDetailed, getPositionAdvice, getYieldOverview, parseDefiLlamaPools, executeTool } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { addTrove, E18, makeWorld, OTHER, OWNER, sortedRow, TROVE_ID } from "./helpers/world.js";

const k = (a: string) => a.toLowerCase();
const llama = { status: "success", data: [
  { chain: "Ethereum", project: "liquity-v2", symbol: "BOLD", pool: "own", tvlUsd: 50_000_000, apy: 9, apyBase: 9, apyReward: 0 },
  { chain: "Ethereum", project: "liquity-v2", symbol: "WSTETH", pool: "coll", tvlUsd: 24_000_000, apy: 0 },
  { chain: "Ethereum", project: "yearn-finance", symbol: "BOLD", pool: "p1", tvlUsd: 6_000_000, apy: 7, apyBase: 7, apyReward: 0 },
  { chain: "Ethereum", project: "zero-yield", symbol: "BOLD", pool: "zero", tvlUsd: 9_000_000, apy: 0 },
  { chain: "Ethereum", project: "k3-capital", symbol: "SBOLD", pool: "p2", tvlUsd: 3_000_000, apy: 60, apyBase: 5, apyReward: 55 },
  { chain: "Ethereum", project: "curve-dex", symbol: "BOLD-USDC", pool: "p3", tvlUsd: 800_000, apy: 4, apyBase: 4, apyReward: 0 },
  { chain: "Base", project: "liquity-v2", symbol: "BOLD", pool: "x", tvlUsd: 1, apy: 1 },
  { chain: "Ethereum", project: "aave-v3", symbol: "USDC", pool: "y", tvlUsd: 9e9, apy: 3 },
  { chain: "Ethereum", project: "aero-slipstream", symbol: "BOLD-USDC", pool: "base-only", tvlUsd: 160_000, apy: 1.2, apyReward: 1.2 },
  { chain: "Ethereum", project: "evil\u0000<script>", symbol: "BOLD", pool: "z", tvlUsd: "NaN", apy: Infinity }
] };
const okFetch = (body: unknown = llama, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
beforeEach(() => clearExternalYieldCache());

describe("DefiLlama parsing", () => {
  it("keeps Ethereum BOLD/Liquity pools, sorts by TVL, sanitises text and numbers", () => {
    const r = parseDefiLlamaPools(llama);
    expect(r.map((x) => x.pool)).toEqual(["p1", "p2", "p3"]);
    expect(r[1]).toMatchObject({ apyPercent: 60, rewardShare: 55 / 60, thirdParty: true });
    expect(r.map((x) => x.project)).not.toContain("liquity-v2");
    expect(parseDefiLlamaPools({ data: [{ chain: "Ethereum", project: "evil\u0000<script>", symbol: "BOLD", pool: "z", tvlUsd: "NaN", apy: 5 }] })[0]).toMatchObject({ project: "evil<script>", tvlUsd: null });
  });
  it("rejects a malformed body, an HTTP error, and caches a good answer", async () => {
    await expect(fetchExternalYields({ fetchImpl: okFetch({ nope: 1 }) })).rejects.toThrow(/unexpected format/);
    await expect(fetchExternalYields({ fetchImpl: okFetch({}, 500) })).rejects.toThrow(/HTTP 500/);
    let calls = 0; const f = (async () => { calls++; return new Response(JSON.stringify(llama)); }) as unknown as typeof fetch;
    await fetchExternalYields({ fetchImpl: f, now: () => 0 }); await fetchExternalYields({ fetchImpl: f, now: () => 1000 });
    expect(calls).toBe(1);
  });
});

describe("outside yield download", () => {
  const slow = (ms: number, body: unknown = llama) => (async () => { await new Promise((r) => setTimeout(r, ms)); return new Response(JSON.stringify(body)); }) as unknown as typeof fetch;
  it("says it is still loading when slow and nothing is saved, then serves the finished download next time", async () => {
    await expect(fetchExternalYieldsDetailed({ fetchImpl: slow(150), softDeadlineMs: 20 })).rejects.toThrow(/still downloading/);
    await new Promise((r) => setTimeout(r, 250));
    const r = await fetchExternalYieldsDetailed({ softDeadlineMs: 20 });
    expect(r.stale).toBe(false); expect(r.data).toHaveLength(3);
  });
  it("shares one download between simultaneous callers", async () => {
    let n = 0; const f = (async () => { n++; await new Promise((r) => setTimeout(r, 30)); return new Response(JSON.stringify(llama)); }) as unknown as typeof fetch;
    await Promise.all([fetchExternalYieldsDetailed({ fetchImpl: f }), fetchExternalYieldsDetailed({ fetchImpl: f })]);
    expect(n).toBe(1);
  });
  it("keeps a small disk copy, reuses it, and falls back to it (stale) when a fresh download is slow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yc-")), file = join(dir, "y.json");
    await fetchExternalYieldsDetailed({ fetchImpl: okFetch(), diskCache: file, now: () => 1000 });
    expect(JSON.parse(readFileSync(file, "utf8")).data).toHaveLength(3);
    clearExternalYieldCache();
    const reused = await fetchExternalYieldsDetailed({ diskCache: file, now: () => 2000 });
    expect(reused).toMatchObject({ stale: false, at: 1000 });
    clearExternalYieldCache();
    const old = await fetchExternalYieldsDetailed({ fetchImpl: slow(150), diskCache: file, now: () => 10_000_000, softDeadlineMs: 20 });
    expect(old).toMatchObject({ stale: true, at: 1000 }); expect(old.data).toHaveLength(3);
    await new Promise((r) => setTimeout(r, 250));
  });
  it("ignores a corrupt or tampered disk copy, and sanitises what it loads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yc-")), file = join(dir, "y.json");
    writeFileSync(file, "{nope");
    await expect(fetchExternalYieldsDetailed({ fetchImpl: okFetch({}, 500), diskCache: file })).rejects.toThrow(/HTTP 500/);
    clearExternalYieldCache();
    writeFileSync(file, JSON.stringify({ at: 1, url: "https://yields.llama.fi/pools", data: [{ project: "x\u0000<b>", symbol: "BOLD", pool: "p", tvlUsd: 5, apyPercent: 3, apyBasePercent: 3, apyRewardPercent: 0 }] }));
    const r = await fetchExternalYieldsDetailed({ diskCache: file, now: () => 5 });
    expect(r.data[0]!.project).toBe("x<b>");
  });
  it("uses process-wide defaults and reports a cut-off download clearly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yc-")), file = join(dir, "y.json");
    configureExternalYields({ diskCache: file });
    await fetchExternalYieldsDetailed({ fetchImpl: okFetch() });
    expect(JSON.parse(readFileSync(file, "utf8")).data).toHaveLength(3);
    clearExternalYieldCache();
    const bad = (async () => new Response("{truncated", { status: 200 })) as unknown as typeof fetch;
    await expect(fetchExternalYieldsDetailed({ fetchImpl: bad, diskCache: undefined as never })).rejects.toThrow(/cut off/);
  });
});

describe("yield overview", () => {
  it("estimates the WETH Stability Pool APR from interest, debt and deposits, and tolerates unreadable branches", async () => {
    const w = makeWorld(); addPlanWorld(w);
    const r = await getYieldOverview(w.chain.client(), { external: { fetchImpl: okFetch() } });
    const weth = r.data.stabilityPools.find((p) => p.branch === "WETH")!;
    // mean rate (1000*3% + 2000*4%)/3000 = 3.6667%; debt 100M; deposits 20M; 75% => 13.75%
    expect(Number(weth.estimatedApr) / 1e16).toBeCloseTo(13.75, 1);
    expect(weth.scanComplete).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/Could not read the wstETH branch/);
    expect(r.data.external).toHaveLength(3);
    expect(r.data.notes.join(" ")).toMatch(/third-party/);
  });
  it("still answers when DefiLlama is down", async () => {
    const w = makeWorld(); addPlanWorld(w);
    const r = await getYieldOverview(w.chain.client(), { external: { fetchImpl: okFetch({}, 503) } });
    expect(r.data.external).toBeNull(); expect(r.warnings.join(" ")).toMatch(/DefiLlama\) are unavailable/);
    expect((await getYieldOverview(w.chain.client(), { external: false })).data.external).toBeNull();
  });
});

describe("position advice", () => {
  it("flags idle BOLD, a Trove at the front of the redemption queue, carry cost and outside venues", async () => {
    const w = makeWorld(); const p = addPlanWorld(w);
    w.sortedTroves = [sortedRow(900n, 900_000n * E18, 8n * E18 / 100n), sortedRow(TROVE_ID, 1000n * E18, 2n * E18 / 100n)];
    addTrove(w, 900n, { owner: OTHER, debt: 900_000n * E18, rate: 8n * E18 / 100n }); addTrove(w, TROVE_ID, { debt: 1000n * E18, rate: 2n * E18 / 100n }); w.nftBalance.set(k(OWNER), 1n);
    p.boldBalance.set(k(OWNER), 500n * E18);
    const r = await getPositionAdvice(w.chain.client(), OWNER, { external: { fetchImpl: okFetch() } });
    expect(r.data.walletBold).toBe(500n * E18);
    expect(r.data.troves).toHaveLength(1);
    expect(r.data.troves[0]!.debtShareBelowRate).toBe(0);
    const topics = r.data.observations.map((o) => o.topic);
    expect(topics).toContain("idle-bold"); expect(topics).toContain("trove-rate"); expect(topics).toContain("outside-venue");
    const idle = r.data.observations.find((o) => o.topic === "idle-bold")!;
    expect(idle.tools).toContain("liquity_plan_stability_pool_deposit"); expect(idle.message).toMatch(/can shrink/);
    const outside = r.data.observations.find((o) => o.topic === "outside-venue")!;
    expect(outside.message).toMatch(/reward tokens/); expect(outside.message).toMatch(/can compare but not prepare/);
  });
  it("says nothing stands out for an empty wallet", async () => {
    const w = makeWorld(); addPlanWorld(w);
    const r = await getPositionAdvice(w.chain.client(), OWNER, { external: false });
    expect(r.data.observations).toHaveLength(1); expect(r.data.observations[0]!.message).toMatch(/Nothing stands out/);
  });
  it("is available as tools and rejects a bad address", async () => {
    const w = makeWorld(); addPlanWorld(w);
    expect((await executeTool("liquity_get_yield_overview", { includeOutside: "false" }, { client: w.chain.client() })).ok).toBe(true);
    const bad = await executeTool("liquity_get_position_advice", { owner: "0x123" }, { client: w.chain.client() });
    expect(bad.ok).toBe(false);
  });
});
