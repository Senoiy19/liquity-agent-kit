import { decodeFunctionData, encodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { borrowerOperationsWriteAbi, erc20ApproveAbi } from "../src/abis/write.js";
import type { PlanStep } from "../src/core/types.js";
import { assertPlanStepAllowed, getBranchDeployment, planTroveOpen, predictTroveId } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { addTrove, E18, makeWorld, OTHER, OWNER } from "./helpers/world.js";

const W = getAddress(getBranchDeployment("WETH").collateralToken);
const BO = getAddress(getBranchDeployment("WETH").contracts.borrowerOperations);
const BO_WST = getAddress(getBranchDeployment("wstETH").contracts.borrowerOperations);
const WST = getAddress(getBranchDeployment("wstETH").collateralToken);
const k = (a: string) => a.toLowerCase();
const GAS = 37_500_000_000_000_000n;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const setup = () => { const w = makeWorld(); const p = addPlanWorld(w); return { w, p, client: w.chain.client() }; };
const input = { collateral: (5n * E18).toString(), debt: (3000n * E18).toString(), annualInterestRate: (5n * E18 / 100n).toString() };
const dec = (s: PlanStep) => decodeFunctionData({ abi: borrowerOperationsWriteAbi, data: s.data });

describe("open Trove plan (WETH branch)", () => {
  it("is approve-then-open: one approval covering collateral plus gas compensation, owner is the signer, no managers", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OWNER), 10n * E18);
    const r = await planTroveOpen(client, "WETH", OWNER, input);
    const [approve, open] = r.data.steps as [PlanStep, PlanStep];
    expect(r.data.steps).toHaveLength(2);
    expect(approve).toMatchObject({ contract: "CollateralToken", to: W, functionName: "approve" });
    expect(decodeFunctionData({ abi: erc20ApproveAbi, data: approve.data }).args).toEqual([BO, 5n * E18 + GAS]);
    expect(open).toMatchObject({ contract: "BorrowerOperations", to: BO, functionName: "openTrove", valueWei: "0" });
    expect(open.simulation.status).toBe("blocked");
    const a = dec(open).args as readonly unknown[];
    expect(a[0]).toBe(OWNER); expect(a[1]).toBe(0n); expect(a[2]).toBe(5n * E18); expect(a[3]).toBe(3000n * E18);
    expect(a[4]).toBe(111n); expect(a[5]).toBe(222n); expect(a[6]).toBe(5n * E18 / 100n); expect(a[7]).toBe(22n * E18);
    expect([a[8], a[9], a[10]]).toEqual([ZERO, ZERO, ZERO]);
    expect(r.data.ready).toBe(true);
    expect(r.data.impact).toMatchObject({ collateralBefore: 0n, collateralAfter: 5n * E18, debtAfter: 3020n * E18 });
    expect(r.data.summary.join(" ")).toContain(predictTroveId(OWNER, 0n).toString());
  });
  it("is a single simulated open when the allowance already covers it", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OWNER), 10n * E18); p.allowance.set(`${k(OWNER)}:${k(BO)}`, 6n * E18);
    const r = await planTroveOpen(client, "WETH", OWNER, input);
    expect(r.data.steps).toHaveLength(1);
    expect(r.data.steps[0]!.simulation.status).toBe("ok");
    expect(r.data.ready).toBe(true);
  });
  it("skips used owner indexes and honours an explicit one", async () => {
    const { w, p, client } = setup(); p.collBalance.set(k(OWNER), 10n * E18);
    addTrove(w, predictTroveId(OWNER, 0n), {});
    const auto = await planTroveOpen(client, "WETH", OWNER, input);
    expect((dec(auto.data.steps[1]!).args as readonly unknown[])[1]).toBe(1n);
    const used = await planTroveOpen(client, "WETH", OWNER, { ...input, ownerIndex: "0" });
    expect(used.data.ready).toBe(false); expect(used.data.notReadyReason).toMatch(/already used/);
    const free = await planTroveOpen(client, "WETH", OWNER, { ...input, ownerIndex: "7" });
    expect((dec(free.data.steps[1]!).args as readonly unknown[])[1]).toBe(7n);
  });
  it("is not ready for: debt under the minimum, ratio under MCR, not enough collateral, shut down branch", async () => {
    const a = setup(); a.p.collBalance.set(k(OWNER), 10n * E18);
    expect((await planTroveOpen(a.client, "WETH", OWNER, { ...input, debt: (1000n * E18).toString() })).data.notReadyReason).toMatch(/below the 2000/);
    expect((await planTroveOpen(a.client, "WETH", OWNER, { ...input, collateral: E18.toString(), debt: (2500n * E18).toString() })).data.notReadyReason).toMatch(/below the 110.00% minimum/);
    const b = setup(); b.p.collBalance.set(k(OWNER), E18);
    expect((await planTroveOpen(b.client, "WETH", OWNER, input)).data.notReadyReason).toMatch(/holds 1 WETH, less than the 5.0375/);
    const c = setup(); c.p.collBalance.set(k(OWNER), 10n * E18); c.w.shutdown = true;
    expect((await planTroveOpen(c.client, "WETH", OWNER, input)).data.notReadyReason).toMatch(/shut down/);
  });
  it("rejects out-of-range rates and a fee cap that is too low", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OWNER), 10n * E18); p.allowance.set(`${k(OWNER)}:${k(BO)}`, 6n * E18);
    await expect(planTroveOpen(client, "WETH", OWNER, { ...input, annualInterestRate: "1" })).rejects.toThrow(/between/);
    const low = await planTroveOpen(client, "WETH", OWNER, { ...input, maxUpfrontFee: "1" });
    expect(low.data.ready).toBe(false); expect(low.data.steps[0]!.simulation.reason).toMatch(/UpfrontFeeTooHigh/);
  });
});

describe("open Trove guards", () => {
  const openData = (owner: Address, add: Address = ZERO, remove: Address = ZERO, receiver: Address = ZERO) => encodeFunctionData({ abi: borrowerOperationsWriteAbi, functionName: "openTrove", args: [owner, 0n, 1n, 1n, 0n, 0n, 1n, 1n, add, remove, receiver] });
  const step = (data: `0x${string}`, to: Address = BO): PlanStep => ({ order: 1, label: "x", contract: "BorrowerOperations", to, functionName: "openTrove", args: [], valueWei: "0", data, simulation: { status: "ok", reason: null } });
  it("rejects a Trove owned by someone else, any manager or receiver, and a missing owner context", () => {
    expect(() => assertPlanStepAllowed(step(openData(OWNER)), { owner: OWNER })).not.toThrow();
    expect(() => assertPlanStepAllowed(step(openData(OTHER)), { owner: OWNER })).toThrow(/signing owner/);
    expect(() => assertPlanStepAllowed(step(openData(OWNER, OTHER)), { owner: OWNER })).toThrow(/manager or receiver/);
    expect(() => assertPlanStepAllowed(step(openData(OWNER, ZERO, OTHER)), { owner: OWNER })).toThrow(/manager or receiver/);
    expect(() => assertPlanStepAllowed(step(openData(OWNER, ZERO, ZERO, OTHER)), { owner: OWNER })).toThrow(/manager or receiver/);
    expect(() => assertPlanStepAllowed(step(openData(OWNER)))).toThrow(/signing owner/);
  });
  it("lets WETH be approved to any branch's BorrowerOperations (gas compensation) but nothing else cross-branch", () => {
    const approve = (to: Address, spender: Address): PlanStep => ({ order: 1, label: "a", contract: "CollateralToken", to, functionName: "approve", args: [], valueWei: "0", data: encodeFunctionData({ abi: erc20ApproveAbi, functionName: "approve", args: [spender, 1n] }), simulation: { status: "ok", reason: null } });
    expect(() => assertPlanStepAllowed(approve(W, BO_WST))).not.toThrow();
    expect(() => assertPlanStepAllowed(approve(WST, BO_WST))).not.toThrow();
    expect(() => assertPlanStepAllowed(approve(WST, BO))).toThrow(/matching branch/);
    expect(() => assertPlanStepAllowed(approve(W, OTHER))).toThrow(/matching branch/);
  });
});
