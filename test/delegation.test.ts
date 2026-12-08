import { decodeFunctionData, encodeFunctionData, getAddress, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { borrowerOperationsWriteAbi } from "../src/abis/write.js";
import type { PlanStep } from "../src/core/types.js";
import { assertPlanStepAllowed, getBranchDeployment, getTroveDelegation, planTroveAddCollateral, planTroveBorrow, planTroveChangeRate, planTroveClose, planTroveRepay, planTroveRevokeHelpers, planTroveSetAddManager, planTroveSetRateDelegate, planTroveSetRemoveManager, planTroveWithdrawCollateral } from "../src/index.js";
import { addPlanWorld, delegationOf } from "./helpers/plans-world.js";
import { addTrove, E18, makeWorld, OTHER, OWNER, TROVE_ID } from "./helpers/world.js";

const HELPER = getAddress("0x00000000000000000000000000000000000000aa");
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const BO = getAddress(getBranchDeployment("WETH").contracts.borrowerOperations);
const k = (a: string) => a.toLowerCase();
const setup = () => { const w = makeWorld(); const p = addPlanWorld(w); addTrove(w, TROVE_ID, {}); return { w, p, client: w.chain.client() }; };
const dec = (s: PlanStep) => decodeFunctionData({ abi: borrowerOperationsWriteAbi, data: s.data });
const pctRate = (n: bigint) => n * E18 / 100n;

describe("delegation read", () => {
  it("reports nobody restricted by default, and describes each configured helper", async () => {
    const { p, client } = setup();
    const none = await getTroveDelegation(client, "WETH", TROVE_ID);
    expect(none.data).toMatchObject({ addManager: null, removeManager: null, rateDelegate: null, batchManager: null });
    expect(none.data.powers.join(" ")).toMatch(/ANY address can add collateral/);
    const d = delegationOf(p, TROVE_ID); d.add = HELPER; d.rm = HELPER; d.delegate = { account: HELPER, min: pctRate(2n), max: pctRate(8n), period: 3600n };
    const some = await getTroveDelegation(client, "WETH", TROVE_ID);
    expect(some.data.removeManager).toEqual({ manager: HELPER, receiver: OWNER });
    expect(some.data.rateDelegate).toMatchObject({ account: HELPER, minRate: pctRate(2n), maxRate: pctRate(8n), minChangePeriodSeconds: 3600n });
    expect(some.data.powers.join(" ")).toMatch(/CLOSE the Trove/);
  });
});

describe("delegation plans", () => {
  it("add manager: owner only, one step, clearing allowed", async () => {
    const { client } = setup();
    const r = await planTroveSetAddManager(client, "WETH", OWNER, TROVE_ID, HELPER);
    expect(r.data.ready).toBe(true);
    expect(r.data.steps[0]).toMatchObject({ contract: "BorrowerOperations", to: BO, functionName: "setAddManager", simulation: { status: "ok" } });
    expect(dec(r.data.steps[0]!).args).toEqual([TROVE_ID, HELPER]);
    expect((await planTroveSetAddManager(client, "WETH", OWNER, TROVE_ID, ZERO)).data.ready).toBe(true);
    const other = await planTroveSetAddManager(client, "WETH", OTHER, TROVE_ID, HELPER);
    expect(other.data.ready).toBe(false); expect(other.data.notReadyReason).toMatch(/Only the Trove's owner/);
  });
  it("remove manager: receiver is always the owner; revoke is (0,0); protocol contracts are refused", async () => {
    const { client } = setup();
    const r = await planTroveSetRemoveManager(client, "WETH", OWNER, TROVE_ID, HELPER);
    expect(dec(r.data.steps[0]!).args).toEqual([TROVE_ID, HELPER, OWNER]);
    expect(r.data.summary.join(" ")).toMatch(/sent to YOU/);
    expect(dec((await planTroveSetRemoveManager(client, "WETH", OWNER, TROVE_ID, ZERO)).data.steps[0]!).args).toEqual([TROVE_ID, ZERO, ZERO]);
    await expect(planTroveSetRemoveManager(client, "WETH", OWNER, TROVE_ID, BO)).rejects.toThrow(/not a Liquity protocol contract/);
  });
  it("rate delegate: validates the range, refuses zero delegate, builds with zero batch parameters", async () => {
    const { client } = setup();
    const range = { minRate: pctRate(2n).toString(), maxRate: pctRate(8n).toString(), minChangePeriodSeconds: "3600" };
    const r = await planTroveSetRateDelegate(client, "WETH", OWNER, TROVE_ID, HELPER, range);
    expect(r.data.ready).toBe(true);
    expect(dec(r.data.steps[0]!).args).toEqual([TROVE_ID, HELPER, pctRate(2n), pctRate(8n), 0n, 0n, 0n, 0n, 3600n]);
    await expect(planTroveSetRateDelegate(client, "WETH", OWNER, TROVE_ID, ZERO, range)).rejects.toThrow(/zero address/);
    await expect(planTroveSetRateDelegate(client, "WETH", OWNER, TROVE_ID, HELPER, { ...range, minRate: pctRate(9n).toString() })).rejects.toThrow(/minRate <= maxRate/);
    await expect(planTroveSetRateDelegate(client, "WETH", OWNER, TROVE_ID, HELPER, { ...range, maxRate: pctRate(300n).toString() })).rejects.toThrow(/minRate <= maxRate/);
  });
  it("rate delegate is blocked for a Trove in a batch", async () => {
    const { p, client } = setup(); delegationOf(p, TROVE_ID).batch = HELPER;
    const r = await planTroveSetRateDelegate(client, "WETH", OWNER, TROVE_ID, OTHER, { minRate: pctRate(2n).toString(), maxRate: pctRate(8n).toString(), minChangePeriodSeconds: "1" });
    expect(r.data.ready).toBe(false); expect(r.data.notReadyReason).toMatch(/interest batch/);
  });
  it("revoke removes exactly the helpers that are set, most powerful first", async () => {
    const { p, client } = setup();
    const none = await planTroveRevokeHelpers(client, "WETH", OWNER, TROVE_ID);
    expect(none.data.ready).toBe(false); expect(none.data.notReadyReason).toMatch(/nothing to revoke/);
    const d = delegationOf(p, TROVE_ID); d.add = HELPER; d.rm = HELPER; d.receiver = OWNER; d.delegate = { account: HELPER, min: 1n, max: 2n, period: 1n };
    const r = await planTroveRevokeHelpers(client, "WETH", OWNER, TROVE_ID);
    expect(r.data.steps.map((s) => s.functionName)).toEqual(["setRemoveManagerWithReceiver", "removeInterestIndividualDelegate", "setAddManager"]);
    expect(r.data.steps.every((s) => s.simulation.status === "ok")).toBe(true);
    expect(dec(r.data.steps[0]!).args).toEqual([TROVE_ID, ZERO, ZERO]);
    expect((await planTroveRevokeHelpers(client, "WETH", OTHER, TROVE_ID)).data.ready).toBe(false);
  });
});

describe("plans signed by a helper", () => {
  it("remove manager may withdraw collateral and borrow, others still may not; close stays owner-only", async () => {
    const { p, client } = setup(); const d = delegationOf(p, TROVE_ID); d.rm = HELPER; d.receiver = OWNER;
    expect((await planTroveWithdrawCollateral(client, "WETH", HELPER, TROVE_ID, E18.toString())).data.ready).toBe(true);
    const borrow = await planTroveBorrow(client, "WETH", HELPER, TROVE_ID, (100n * E18).toString());
    expect(borrow.data.ready).toBe(true); expect(borrow.data.summary.join(" ")).toMatch(/remove manager: the BOLD is sent to/);
    expect((await planTroveWithdrawCollateral(client, "WETH", OTHER, TROVE_ID, E18.toString())).data.ready).toBe(false);
    expect((await planTroveClose(client, "WETH", HELPER, TROVE_ID)).data.notReadyReason).toMatch(/owner-only/);
  });
  it("rate delegate may change the rate inside its range only", async () => {
    const { p, client } = setup(); delegationOf(p, TROVE_ID).delegate = { account: HELPER, min: pctRate(2n), max: pctRate(8n), period: 0n };
    const ok = await planTroveChangeRate(client, "WETH", HELPER, TROVE_ID, pctRate(6n).toString());
    expect(ok.data.ready).toBe(true); expect(ok.data.steps[0]!.simulation.status).toBe("ok");
    const out = await planTroveChangeRate(client, "WETH", HELPER, TROVE_ID, pctRate(20n).toString());
    expect(out.data.ready).toBe(false); expect(out.data.notReadyReason).toMatch(/only set rates between 2.00% and 8.00%/);
    expect((await planTroveChangeRate(client, "WETH", OTHER, TROVE_ID, pctRate(5n).toString())).data.ready).toBe(false);
  });
  it("an add manager shuts out everyone else from adding or repaying", async () => {
    const { p, client } = setup(); p.collBalance.set(k(OTHER), 5n * E18); p.collBalance.set(k(HELPER), 5n * E18); p.boldBalance.set(k(OTHER), 500n * E18); p.boldBalance.set(k(HELPER), 500n * E18);
    p.allowance.set(`${k(OTHER)}:${k(BO)}`, 5n * E18); p.allowance.set(`${k(HELPER)}:${k(BO)}`, 5n * E18);
    expect((await planTroveAddCollateral(client, "WETH", OTHER, TROVE_ID, E18.toString())).data.ready).toBe(true);
    delegationOf(p, TROVE_ID).add = HELPER;
    const blocked = await planTroveAddCollateral(client, "WETH", OTHER, TROVE_ID, E18.toString());
    expect(blocked.data.ready).toBe(false); expect(blocked.data.notReadyReason).toMatch(/restricted who may add/);
    expect((await planTroveRepay(client, "WETH", OTHER, TROVE_ID, (100n * E18).toString())).data.ready).toBe(false);
    expect((await planTroveAddCollateral(client, "WETH", HELPER, TROVE_ID, E18.toString())).data.ready).toBe(true);
    expect((await planTroveRepay(client, "WETH", OWNER, TROVE_ID, (1n * E18).toString())).data.notReadyReason).not.toMatch(/restricted/);
  });
});

describe("delegation guards", () => {
  const step = (data: `0x${string}`, fn: string): PlanStep => ({ order: 1, label: "x", contract: "BorrowerOperations", to: BO, functionName: fn, args: [], valueWei: "0", data, simulation: { status: "ok", reason: null } });
  it("forbids routing a helper's withdrawals to anyone but the owner", () => {
    const rm = (m: Address, r: Address) => step(encodeFunctionData({ abi: borrowerOperationsWriteAbi, functionName: "setRemoveManagerWithReceiver", args: [1n, m, r] }), "setRemoveManagerWithReceiver");
    expect(() => assertPlanStepAllowed(rm(HELPER, OWNER), { owner: OWNER })).not.toThrow();
    expect(() => assertPlanStepAllowed(rm(ZERO, ZERO), { owner: OWNER })).not.toThrow();
    expect(() => assertPlanStepAllowed(rm(HELPER, HELPER), { owner: OWNER })).toThrow(/receiver must be the owner/);
    expect(() => assertPlanStepAllowed(rm(HELPER, OTHER), { owner: OWNER })).toThrow(/receiver must be the owner/);
    expect(() => assertPlanStepAllowed(rm(HELPER, OWNER))).toThrow(/receiver must be the owner/);
    expect(() => assertPlanStepAllowed(rm(ZERO, OWNER), { owner: OWNER })).toThrow(/receiver must be the owner/);
  });
  it("forbids batch-exit parameters on the rate delegate step", () => {
    const dl = (extra: bigint) => step(encodeFunctionData({ abi: borrowerOperationsWriteAbi, functionName: "setInterestIndividualDelegate", args: [1n, HELPER, 1n, 2n, extra, 0n, 0n, 0n, 1n] }), "setInterestIndividualDelegate");
    expect(() => assertPlanStepAllowed(dl(0n), { owner: OWNER })).not.toThrow();
    expect(() => assertPlanStepAllowed(dl(5n), { owner: OWNER })).toThrow(/batch-exit/);
  });
});
