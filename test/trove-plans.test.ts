import { decodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { borrowerOperationsWriteAbi, erc20ApproveAbi } from "../src/abis/write.js";
import { LiquityAgentKitError } from "../src/core/errors.js";
import type { PlanStep } from "../src/core/types.js";
import { assertPlanStepAllowed, getBranchDeployment, planTroveAddCollateral, planTroveBorrow, planTroveChangeRate, planTroveClose, planTroveRepay, planTroveWithdrawCollateral } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { addTrove, E18, makeWorld, OTHER, OWNER, TROVE_ID } from "./helpers/world.js";

const W = getAddress(getBranchDeployment("WETH").collateralToken);
const BO = getAddress(getBranchDeployment("WETH").contracts.borrowerOperations);
const k = (a: string) => a.toLowerCase();
const codeOf = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return e instanceof LiquityAgentKitError ? e.code : `other:${String(e)}`; } };
const setup = (patch: Parameters<typeof addTrove>[2] = {}) => { const w = makeWorld(); const p = addPlanWorld(w); addTrove(w, TROVE_ID, patch); return { w, p, client: w.chain.client() }; };
const dec = (s: PlanStep) => decodeFunctionData({ abi: borrowerOperationsWriteAbi, data: s.data });
const allow = (p: ReturnType<typeof setup>["p"], who: Address, amount: bigint) => p.allowance.set(`${k(who)}:${k(BO)}`, amount);

describe("add collateral plan", () => {
  it("is ready with an allowance, targets the branch BorrowerOperations, and shows the ratio change", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OWNER), 5n * E18); allow(p, OWNER, 1n * E18);
    const r = await planTroveAddCollateral(client, "WETH", OWNER, TROVE_ID, E18.toString());
    expect(r.data.ready).toBe(true);
    expect(r.data.steps).toHaveLength(1);
    expect(r.data.steps[0]).toMatchObject({ contract: "BorrowerOperations", to: BO, functionName: "addColl", valueWei: "0", simulation: { status: "ok" } });
    expect(dec(r.data.steps[0]!)).toMatchObject({ functionName: "addColl", args: [TROVE_ID, E18] });
    expect(r.data.impact).toMatchObject({ collateralBefore: 2n * E18, collateralAfter: 3n * E18, collateralRatioBefore: 4n * E18, collateralRatioAfter: 6n * E18, minimumCollateralRatio: 11n * E18 / 10n });
    expect(r.data.summary.join(" ")).toMatch(/Collateral ratio 400.00% -> 600.00%/);
  });
  it("is approve-then-add when the allowance is short: exact amount, to this branch's BorrowerOperations", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OWNER), 5n * E18);
    const r = await planTroveAddCollateral(client, "WETH", OWNER, TROVE_ID, (2n * E18).toString());
    const [approve, add] = r.data.steps as [PlanStep, PlanStep];
    expect(approve).toMatchObject({ contract: "CollateralToken", to: W, functionName: "approve", simulation: { status: "ok" } });
    expect(decodeFunctionData({ abi: erc20ApproveAbi, data: approve.data }).args).toEqual([BO, 2n * E18]);
    expect(add.simulation.status).toBe("blocked");
    expect(r.data.ready).toBe(true);
    expect(r.data.summary.join(" ")).toMatch(/WETH \(the ERC-20 token\), not raw ETH/);
  });
  it("is not ready without the collateral, for a closed Trove, and for a zombie", async () => {
    const a = setup(); allow(a.p, OWNER, 9n * E18);
    expect((await planTroveAddCollateral(a.client, "WETH", OWNER, TROVE_ID, E18.toString())).data.notReadyReason).toMatch(/holds 0 WETH/);
    const b = setup(); expect((await planTroveAddCollateral(b.client, "WETH", OWNER, 999n, "1")).data.notReadyReason).toMatch(/not an open Trove/);
    const z = setup({ status: 4 }); z.p.collBalance.set(k(OWNER), 5n * E18); allow(z.p, OWNER, 9n * E18);
    expect((await planTroveAddCollateral(z.client, "WETH", OWNER, TROVE_ID, E18.toString())).data.notReadyReason).toMatch(/zombie/);
  });
  it("lets a different wallet top up (the contract's default) but notes it", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OTHER), 5n * E18); allow(p, OTHER, 5n * E18);
    const r = await planTroveAddCollateral(client, "WETH", OTHER, TROVE_ID, E18.toString());
    expect(r.data.ready).toBe(true);
    expect(r.data.summary.join(" ")).toMatch(/not the Trove's owner/);
  });
});

describe("withdraw collateral plan", () => {
  it("is ready within limits", async () => {
    const { client } = setup();
    const r = await planTroveWithdrawCollateral(client, "WETH", OWNER, TROVE_ID, (5n * E18 / 10n).toString());
    expect(r.data.ready).toBe(true);
    expect(dec(r.data.steps[0]!)).toMatchObject({ functionName: "withdrawColl", args: [TROVE_ID, 5n * E18 / 10n] });
    expect(r.data.impact?.collateralRatioAfter).toBe(3n * E18); // 1.5 * 2000 / 1000
  });
  it("blocks a withdrawal that would drop the Trove below the minimum ratio, and one larger than the collateral", async () => {
    const { client } = setup();
    expect((await planTroveWithdrawCollateral(client, "WETH", OWNER, TROVE_ID, (18n * E18 / 10n).toString())).data.notReadyReason).toMatch(/below the 110.00% minimum/);
    expect((await planTroveWithdrawCollateral(client, "WETH", OWNER, TROVE_ID, (3n * E18).toString())).data.notReadyReason).toMatch(/holds only 2 WETH/);
  });
  it("is owner-only", async () => {
    const { client } = setup();
    expect((await planTroveWithdrawCollateral(client, "WETH", OTHER, TROVE_ID, "1")).data.notReadyReason).toMatch(/does not own the Trove/);
  });
});

describe("borrow plan", () => {
  it("caps the upfront fee at 110% of the prediction and includes the fee in the new debt", async () => {
    const { client } = setup();
    const r = await planTroveBorrow(client, "WETH", OWNER, TROVE_ID, (500n * E18).toString());
    expect(r.data.ready).toBe(true);
    expect(dec(r.data.steps[0]!)).toMatchObject({ functionName: "withdrawBold", args: [TROVE_ID, 500n * E18, 33n * E18 / 10n] });
    expect(r.data.impact?.debtAfter).toBe(1503n * E18);
  });
  it("honours an explicit maxUpfrontFee, and is not ready if it is below the real fee", async () => {
    const { client } = setup();
    const r = await planTroveBorrow(client, "WETH", OWNER, TROVE_ID, (500n * E18).toString(), { maxUpfrontFee: E18.toString() });
    expect(dec(r.data.steps[0]!).args).toEqual([TROVE_ID, 500n * E18, E18]);
    expect(r.data.ready).toBe(false);
    expect(r.data.notReadyReason).toMatch(/UpfrontFeeTooHigh/);
  });
  it("blocks borrowing past the minimum ratio", async () => {
    const { client } = setup();
    expect((await planTroveBorrow(client, "WETH", OWNER, TROVE_ID, (3000n * E18).toString())).data.notReadyReason).toMatch(/below the 110.00% minimum/);
  });
});

describe("repay plan", () => {
  it("is ready with BOLD and needs no approval", async () => {
    const { p, client } = setup({ debt: 5000n * E18, coll: 20n * E18 }); p.boldBalance.set(k(OWNER), 1000n * E18);
    const r = await planTroveRepay(client, "WETH", OWNER, TROVE_ID, (500n * E18).toString());
    expect(r.data.ready).toBe(true);
    expect(r.data.steps).toHaveLength(1);
    expect(r.data.impact?.debtAfter).toBe(4500n * E18);
  });
  it("warns that the contract keeps 2,000 BOLD of debt and caps the repayment", async () => {
    const { p, client } = setup({ debt: 5000n * E18, coll: 20n * E18 }); p.boldBalance.set(k(OWNER), 9000n * E18);
    const r = await planTroveRepay(client, "WETH", OWNER, TROVE_ID, (4500n * E18).toString());
    expect(r.warnings.join(" ")).toMatch(/only 3000 BOLD would be repaid, not 4500/);
    expect(r.data.impact?.debtAfter).toBe(2000n * E18);
  });
  it("says nothing can be repaid at minimum debt, and when the wallet lacks BOLD", async () => {
    const a = setup({ debt: 2000n * E18, coll: 20n * E18 }); a.p.boldBalance.set(k(OWNER), 9000n * E18);
    expect((await planTroveRepay(a.client, "WETH", OWNER, TROVE_ID, "1")).data.notReadyReason).toMatch(/minimum.*Close the Trove/);
    const b = setup({ debt: 5000n * E18, coll: 20n * E18 });
    expect((await planTroveRepay(b.client, "WETH", OWNER, TROVE_ID, (500n * E18).toString())).data.notReadyReason).toMatch(/holds 0 BOLD/);
  });
});

describe("change interest rate plan", () => {
  const rate = (pctTimes100: bigint) => (pctTimes100 * E18 / 10_000n).toString();
  it("computes hints, predicts the fee and encodes the call", async () => {
    const { p, client } = setup(); p.rateFee = 2n * E18;
    const r = await planTroveChangeRate(client, "WETH", OWNER, TROVE_ID, rate(700n)); // 7%
    expect(r.data.ready).toBe(true);
    expect(dec(r.data.steps[0]!)).toMatchObject({ functionName: "adjustTroveInterestRate", args: [TROVE_ID, 7n * E18 / 100n, 111n, 222n, 22n * E18 / 10n] });
    expect(r.data.summary.join(" ")).toMatch(/from 5.00% to 7.00%/);
    expect(r.data.summary.join(" ")).toMatch(/redemption queue/);
  });
  it("rejects rates outside 0.5%-250%, a no-op change and batch Troves", async () => {
    const { client } = setup();
    expect(await codeOf(planTroveChangeRate(client, "WETH", OWNER, TROVE_ID, rate(49n)))).toBe("INVALID_INPUT");
    expect(await codeOf(planTroveChangeRate(client, "WETH", OWNER, TROVE_ID, rate(25_100n)))).toBe("INVALID_INPUT");
    expect((await planTroveChangeRate(client, "WETH", OWNER, TROVE_ID, rate(500n))).data.notReadyReason).toMatch(/already has this interest rate/);
    const b = setup({ batch: OTHER }); expect((await planTroveChangeRate(b.client, "WETH", OWNER, TROVE_ID, rate(700n))).data.notReadyReason).toMatch(/interest batch/);
  });
});

describe("close plan", () => {
  it("is ready with enough BOLD and says what comes back", async () => {
    const { p, client } = setup(); p.boldBalance.set(k(OWNER), 1100n * E18);
    const r = await planTroveClose(client, "WETH", OWNER, TROVE_ID);
    expect(r.data.ready).toBe(true);
    expect(dec(r.data.steps[0]!)).toMatchObject({ functionName: "closeTrove", args: [TROVE_ID] });
    expect(r.data.summary[0]).toMatch(/repay 1000 BOLD and receive 2 WETH plus the 0.0375 WETH gas compensation/);
  });
  it("is not ready without enough BOLD", async () => {
    const { client } = setup();
    expect((await planTroveClose(client, "WETH", OWNER, TROVE_ID)).data.notReadyReason).toMatch(/entire debt: 1000 BOLD/);
  });
  it("closes a fully redeemed zombie Trove with zero debt, returning its collateral", async () => {
    const { client } = setup({ status: 4, debt: 0n, recorded: 0n, coll: 66n * E18 });
    const r = await planTroveClose(client, "WETH", OWNER, TROVE_ID);
    expect(r.data.ready).toBe(true);
    expect(r.data.summary.join(" ")).toMatch(/zombie.*returns whatever collateral remains/);
    expect(r.data.summary[0]).toMatch(/repay 0 BOLD and receive 66 WETH/);
  });
  it("is owner-only", async () => {
    const { client } = setup();
    expect((await planTroveClose(client, "WETH", OTHER, TROVE_ID)).data.notReadyReason).toMatch(/does not own/);
  });
});

describe("Trove plans: safety", () => {
  const step = (over: Partial<PlanStep>, data: PlanStep["data"]): PlanStep => ({ order: 1, label: "x", contract: "BorrowerOperations", to: BO, functionName: "closeTrove", args: [], valueWei: "0", data, simulation: { status: "ok", reason: null }, ...over });
  it("every step built by every Trove plan passes the allowlist check and carries no value", async () => {
    const { p, client } = setup({ debt: 5000n * E18, coll: 20n * E18 }); p.collBalance.set(k(OWNER), 9n * E18); p.boldBalance.set(k(OWNER), 9000n * E18);
    const plans = [await planTroveAddCollateral(client, "WETH", OWNER, TROVE_ID, E18.toString()), await planTroveWithdrawCollateral(client, "WETH", OWNER, TROVE_ID, E18.toString()), await planTroveBorrow(client, "WETH", OWNER, TROVE_ID, (100n * E18).toString()),
      await planTroveRepay(client, "WETH", OWNER, TROVE_ID, (100n * E18).toString()), await planTroveChangeRate(client, "WETH", OWNER, TROVE_ID, (8n * E18 / 100n).toString()), await planTroveClose(client, "WETH", OWNER, TROVE_ID)];
    for (const r of plans) for (const s of r.data.steps) {
      expect(s.valueWei).toBe("0");
      expect(() => assertPlanStepAllowed(s)).not.toThrow();
      expect(s.to).toBe(s.contract === "CollateralToken" ? W : BO);
    }
  });
  it("rejects a collateral approval to the wrong spender or to another branch's BorrowerOperations", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OWNER), 5n * E18);
    const approve = (await planTroveAddCollateral(client, "WETH", OWNER, TROVE_ID, E18.toString())).data.steps[0]!;
    const { encodeFunctionData } = await import("viem");
    const forged = (spender: Address) => ({ ...approve, data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [spender, E18] }) });
    expect(() => assertPlanStepAllowed(approve)).not.toThrow();
    expect(() => assertPlanStepAllowed(forged(OTHER))).toThrow(/BorrowerOperations as spender/);
    expect(() => assertPlanStepAllowed(forged(getAddress(getBranchDeployment("wstETH").contracts.borrowerOperations)))).toThrow(/BorrowerOperations as spender/);
    expect(() => assertPlanStepAllowed({ ...approve, to: getAddress(getBranchDeployment("wstETH").collateralToken) })).toThrow(/BorrowerOperations as spender/);
  });
  it("rejects BorrowerOperations calls that are not on the list, or aimed elsewhere", async () => {
    const { client } = setup();
    const close = (await planTroveClose(client, "WETH", OWNER, TROVE_ID)).data.steps[0]!;
    expect(() => assertPlanStepAllowed({ ...close, to: OTHER })).toThrow(/not an allowlisted/);
    expect(() => assertPlanStepAllowed({ ...close, functionName: "liquidate" })).toThrow(/not on the allowlist/);
    expect(() => assertPlanStepAllowed(step({}, close.data))).not.toThrow();
  });
});
