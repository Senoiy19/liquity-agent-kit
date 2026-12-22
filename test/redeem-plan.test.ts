import { decodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { collateralRegistryReadAbi } from "../src/abis/multi-trove-getter.js";
import { collateralRegistryWriteAbi } from "../src/abis/write.js";
import { LiquityAgentKitError } from "../src/core/errors.js";
import type { PlanStep } from "../src/core/types.js";
import { assertPlanStepAllowed, LIQUITY_V2_MAINNET, planRedeemBold } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { E18, makeWorld, OWNER } from "./helpers/world.js";

const REG = getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address);
const k = (a: string) => a.toLowerCase();
const codeOf = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return e instanceof LiquityAgentKitError ? e.code : `other:${String(e)}`; } };

function setup(rate = 5n * 10n ** 15n) {
  const w = makeWorld(); const p = addPlanWorld(w);
  const reg = w.chain.contracts.get(k(REG))!;
  const calls: string[] = [];
  w.chain.add(REG, { abi: [...reg.abi, ...collateralRegistryReadAbi, ...collateralRegistryWriteAbi] as never, call(fn, args, ctx) {
    if (fn === "getRedemptionRateForRedeemedAmount") return rate;
    if (fn === "getEffectiveRedemptionFeeInBold") return ((args[0] as bigint) * rate) / E18;
    if (fn === "redeemCollateral") { calls.push(fn); if ((p.boldBalance.get(k(String(ctx?.from))) ?? 0n) < (args[0] as bigint)) throw new Error("execution reverted: ERC20InsufficientBalance"); return undefined; }
    return reg.call(fn, args, ctx);
  } });
  return { w, p, calls, client: w.chain.client() };
}

describe("redeem BOLD plan", () => {
  it("builds one CollateralRegistry step with exact args and an estimate", async () => {
    const { p, client } = setup(); p.boldBalance.set(k(OWNER), 5000n * E18);
    const r = await planRedeemBold(client, OWNER, (1000n * E18).toString());
    expect(r.data.steps).toHaveLength(1);
    const s = r.data.steps[0]!;
    expect(s).toMatchObject({ contract: "CollateralRegistry", to: REG, functionName: "redeemCollateral", valueWei: "0", simulation: { status: "ok" } });
    const d = decodeFunctionData({ abi: collateralRegistryWriteAbi, data: s.data });
    expect(d.args).toEqual([1000n * E18, 10n, 55n * 10n ** 14n]); // fee 0.5% + 10% = 0.55%
    expect(r.data.ready).toBe(true);
    expect(r.data.summary.join(" ")).toMatch(/Estimated fee: about 0.50%/);
    expect(r.data.summary.join(" ")).toMatch(/WETH/);
  });
  it("is not ready without enough BOLD or when the fee exceeds the cap", async () => {
    const a = setup(); a.p.boldBalance.set(k(OWNER), 10n * E18);
    expect((await planRedeemBold(a.client, OWNER, (1000n * E18).toString())).data.notReadyReason).toMatch(/holds 10/);
    const b = setup(2n * 10n ** 16n); b.p.boldBalance.set(k(OWNER), 5000n * E18);
    expect((await planRedeemBold(b.client, OWNER, (1000n * E18).toString(), { maxFee: 10n ** 16n })).data.notReadyReason).toMatch(/above your cap/);
  });
  it("rejects bad inputs", async () => {
    const { client } = setup();
    expect(await codeOf(planRedeemBold(client, OWNER, "0"))).toBe("INVALID_INPUT");
    expect(await codeOf(planRedeemBold(client, OWNER, "1", { maxFee: 1n }))).toBe("INVALID_INPUT");
    expect(await codeOf(planRedeemBold(client, OWNER, "1", { maxFee: 2n * E18 }))).toBe("INVALID_INPUT");
    expect(await codeOf(planRedeemBold(client, OWNER, "1", { maxIterationsPerCollateral: 0n }))).toBe("INVALID_INPUT");
    expect(await codeOf(planRedeemBold(client, OWNER, "1", { maxIterationsPerCollateral: 51n }))).toBe("INVALID_INPUT");
  });
  it("tolerates unreadable branches with a warning", async () => {
    const { p, client } = setup(); p.boldBalance.set(k(OWNER), 5000n * E18);
    const r = await planRedeemBold(client, OWNER, (1000n * E18).toString());
    expect(r.warnings.join(" ")).toMatch(/Could not read the wstETH branch/);
  });
  it("the allowlist guard rejects forged redemption steps", async () => {
    const { p, client } = setup(); p.boldBalance.set(k(OWNER), 5000n * E18);
    const good = (await planRedeemBold(client, OWNER, (1000n * E18).toString())).data.steps[0]!;
    expect(() => assertPlanStepAllowed(good)).not.toThrow();
    const { encodeFunctionData } = await import("viem");
    const forge = (args: readonly bigint[]): PlanStep => ({ ...good, data: encodeFunctionData({ abi: collateralRegistryWriteAbi, functionName: "redeemCollateral", args: args as never }) });
    expect(() => assertPlanStepAllowed(forge([1n, 0n, E18]))).toThrow(/iterations/);
    expect(() => assertPlanStepAllowed(forge([1n, 101n, E18]))).toThrow(/iterations/);
    expect(() => assertPlanStepAllowed(forge([1n, 10n, 1n]))).toThrow(/max fee/);
    expect(() => assertPlanStepAllowed(forge([1n, 10n, 2n * E18]))).toThrow(/max fee/);
    expect(() => assertPlanStepAllowed(forge([0n, 10n, E18]))).toThrow(/positive/);
    expect(() => assertPlanStepAllowed({ ...good, to: OWNER as Address })).toThrow(/allowlisted/);
    expect(() => assertPlanStepAllowed({ ...good, valueWei: "1" } as unknown as PlanStep)).toThrow(/ETH value/);
  });
});
