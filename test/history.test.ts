import { describe, expect, it } from "vitest";
import { executeTool, getBranchHistory, getTroveHistory } from "../src/index.js";
import { LiquityAgentKitError } from "../src/core/errors.js";
import { addTrove, E18, makeWorld, TROVE_ID } from "./helpers/world.js";

const codeOf = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return e instanceof LiquityAgentKitError ? e.code : `other:${String(e)}`; } };

describe("getBranchHistory", () => {
  it("samples evenly spaced blocks, oldest first, ending at the head, with no logs", async () => {
    const w = makeWorld();
    const r = await getBranchHistory(w.chain.client(), "WETH", { daysBack: 10, samples: 5 });
    const blocks = r.data.points.map((p) => p.blockNumber);
    expect(blocks).toEqual([0, 1, 2, 3, 4].map((i) => w.chain.head - (72_000n * BigInt(4 - i)) / 4n));
    expect(r.data.points.every((p) => p.ok && p.price !== null && p.totalCollateralRatio !== null && p.blockHash !== null)).toBe(true);
    expect(r.data.complete).toBe(true);
    expect(r.provenance.blockNumber).toBe(w.chain.head);
    expect(w.chain.calls.some((c) => c.method === "eth_getLogs")).toBe(false);
    expect(r.warnings.join(" ")).toMatch(/Sampled/);
  });
  it("keeps going when old state is unavailable and marks those samples", async () => {
    const w = makeWorld(); w.chain.maxStateDepth = 100_000n;
    const r = await getBranchHistory(w.chain.client(), "WETH", { daysBack: 30, samples: 4 });
    expect(r.data.points.map((p) => p.ok)).toEqual([false, false, true, true]); // 0, 72k, 144k back fail only beyond 100k
    expect(r.data.failedSamples).toBe(2);
    expect(r.data.complete).toBe(false);
    expect(r.data.points[0]!.error).toMatch(/\w/);
    expect(r.warnings.join(" ")).toMatch(/could not be read/);
  });
  it("validates daysBack and samples", async () => {
    const w = makeWorld();
    expect(await codeOf(getBranchHistory(w.chain.client(), "WETH", { daysBack: 0 }))).toBe("INVALID_INPUT");
    expect(await codeOf(getBranchHistory(w.chain.client(), "WETH", { daysBack: 366 }))).toBe("INVALID_INPUT");
    expect(await codeOf(getBranchHistory(w.chain.client(), "WETH", { samples: 1 }))).toBe("INVALID_INPUT");
    expect(await codeOf(getBranchHistory(w.chain.client(), "WETH", { samples: 13 }))).toBe("INVALID_INPUT");
  });
});

describe("getTroveHistory", () => {
  it("reads one Trove at each sample", async () => {
    const w = makeWorld(); addTrove(w, TROVE_ID);
    const r = await getTroveHistory(w.chain.client(), "WETH", TROVE_ID, { daysBack: 7, samples: 3 });
    expect(r.data.points).toHaveLength(3);
    expect(r.data.points[2]).toMatchObject({ ok: true, status: "active", collateral: 2n * E18, debt: 1000n * E18, collateralRatio: 4n * E18 });
    expect(r.data.complete).toBe(true);
  });
  it("marks samples where the Trove is not open instead of failing", async () => {
    const w = makeWorld();
    const r = await getTroveHistory(w.chain.client(), "WETH", 999n, { daysBack: 7, samples: 2 });
    expect(r.data.failedSamples).toBe(2);
    expect(r.data.points[0]!.error).toMatch(/Not an open Trove/);
  });
});

describe("history tools", () => {
  it("run through executeTool with string inputs and bigint-safe output", async () => {
    const w = makeWorld(); addTrove(w, TROVE_ID);
    const a = await executeTool("liquity_get_branch_history", { branch: "WETH", daysBack: "5", samples: "3" }, { client: w.chain.client() });
    expect(a.ok).toBe(true);
    expect(JSON.parse(JSON.stringify(a)).result.data.points).toHaveLength(3);
    const b = await executeTool("liquity_get_trove_history", { branch: "WETH", troveId: TROVE_ID.toString() }, { client: w.chain.client() });
    expect(b.ok).toBe(true);
    expect(JSON.parse(JSON.stringify(b)).result.data.requestedSamples).toBe(8);
    const bad = await executeTool("liquity_get_branch_history", { branch: "WETH", samples: "50" }, { client: w.chain.client() });
    expect(bad.ok).toBe(false);
  });
});
