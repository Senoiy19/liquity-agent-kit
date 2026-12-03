import { describe, expect, it } from "vitest";
import { runDoctor } from "../src/index.js";
import { makeWorld } from "./helpers/world.js";

describe("runDoctor", () => {
  it("reports a fully capable RPC", async () => {
    const w = makeWorld();
    const r = await runDoctor(w.chain.client());
    expect(r.chainId).toBe(1);
    expect(r.headBlock).toBe(w.chain.head);
    expect(r.logs.wideLogsOk).toBe(true);
    expect(r.logs.maxRangeTested).toBe(10_000n);
    expect(r.history.archiveOk).toBe(true);
    expect(r.capabilities).toMatchObject({ coreTools: true, walletTrovesLogMode: true, blockPinnedHistory: true });
    expect(r.advice).toEqual([]);
  });
  it("detects a Free-tier 10-block log cap and says to use the log-free mode", async () => {
    const w = makeWorld(); w.chain.maxLogRange = 10n;
    const r = await runDoctor(w.chain.client());
    expect(r.logs.maxRangeTested).toBe(10n);
    expect(r.logs.wideLogsOk).toBe(false);
    expect(r.logs.probes.map((p) => p.ok)).toEqual([true, false]); // stops at the first failure
    expect(r.capabilities).toMatchObject({ coreTools: true, walletTrovesSortedListMode: true, walletTrovesLogMode: false });
    expect(r.advice.join(" ")).toMatch(/up to 10 blocks.*log-free/);
  });
  it("detects a non-archive node", async () => {
    const w = makeWorld(); w.chain.maxStateDepth = 128n;
    const r = await runDoctor(w.chain.client());
    expect(r.history.archiveOk).toBe(false);
    expect(r.capabilities.blockPinnedHistory).toBe(false);
    expect(r.advice.join(" ")).toMatch(/Old-state reads failed/);
  });
  it("never echoes URLs from provider errors", async () => {
    const w = makeWorld(); w.chain.maxLogRange = 1n;
    const r = await runDoctor(w.chain.client());
    expect(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toMatch(/https?:\/\//);
    expect(r.capabilities.walletTrovesLogMode).toBe(false);
  });
});
