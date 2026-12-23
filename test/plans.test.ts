import { decodeFunctionData, getAddress, toFunctionSelector, type Address } from "viem";
import { describe, expect, it } from "vitest";
import { erc20ApproveAbi, governanceWriteAbi, stabilityPoolWriteAbi } from "../src/abis/write.js";
import { LiquityAgentKitError } from "../src/core/errors.js";
import { assertPlanStepAllowed, getBranchDeployment, LIQUITY_V2_MAINNET, LQTY_TOKEN_MAINNET, planLqtyStake, planLqtyUnstake, planStabilityPoolClaim, planStabilityPoolDeposit, planStabilityPoolWithdraw, PLAN_ALLOWLIST } from "../src/index.js";
import type { PlanStep } from "../src/core/types.js";
import { addPlanWorld, proxyOf } from "./helpers/plans-world.js";
import { E18, INIT_A, LQTY_TOKEN, makeWorld, OTHER, OWNER, setGovUser } from "./helpers/world.js";

const SP = getAddress(getBranchDeployment("WETH").contracts.stabilityPool);
const GOV = getAddress(LIQUITY_V2_MAINNET.shared.governance.address);
const codeOf = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return e instanceof LiquityAgentKitError ? e.code : `other:${String(e)}`; } };
const setup = () => { const w = makeWorld(); const p = addPlanWorld(w); return { w, p, client: w.chain.client() }; };
const spDeposit = (w: ReturnType<typeof makeWorld>, patch: Partial<{ initial: bigint; compounded: bigint; stashed: bigint; collGain: bigint; yieldGain: bigint; yieldPending: bigint }> = {}) =>
  w.spDeposits.set(OWNER.toLowerCase(), { initial: 100n * E18, compounded: 100n * E18, stashed: 0n, collGain: 0n, yieldGain: 0n, yieldPending: 0n, ...patch } as never);

describe("Stability Pool deposit plan", () => {
  it("encodes provideToSP to the manifest pool, simulates from the owner, and is ready", async () => {
    const { p, client } = setup(); p.boldBalance.set(OWNER.toLowerCase(), 500n * E18);
    const r = await planStabilityPoolDeposit(client, "WETH", OWNER, (100n * E18).toString());
    const plan = r.data;
    expect(plan).toMatchObject({ unsigned: true, chainId: 1, from: OWNER, ready: true, notReadyReason: null });
    expect(plan.steps).toHaveLength(1);
    const s = plan.steps[0]!;
    expect(s).toMatchObject({ contract: "StabilityPool", to: SP, functionName: "provideToSP", valueWei: "0", simulation: { status: "ok", reason: null } });
    expect(decodeFunctionData({ abi: stabilityPoolWriteAbi, data: s.data })).toMatchObject({ functionName: "provideToSP", args: [100n * E18, false] });
    expect(p.calls).toEqual([{ fn: "provideToSP", from: OWNER }]); // simulated as the owner
    expect(r.warnings[0]).toMatch(/nothing is signed or sent/);
  });
  it("encodes claimRewards=true and rejects junk flags", async () => {
    const { p, client } = setup(); p.boldBalance.set(OWNER.toLowerCase(), 500n * E18);
    const r = await planStabilityPoolDeposit(client, "WETH", OWNER, "5", { claimRewards: "true" });
    expect(decodeFunctionData({ abi: stabilityPoolWriteAbi, data: r.data.steps[0]!.data }).args).toEqual([5n, true]);
    expect(await codeOf(planStabilityPoolDeposit(client, "WETH", OWNER, "5", { claimRewards: "yes" }))).toBe("INVALID_INPUT");
  });
  it("is not ready when the wallet lacks the BOLD, and says why", async () => {
    const { p, client } = setup(); p.boldBalance.set(OWNER.toLowerCase(), 1n * E18);
    const r = await planStabilityPoolDeposit(client, "WETH", OWNER, (100n * E18).toString());
    expect(r.data.ready).toBe(false);
    expect(r.data.notReadyReason).toMatch(/holds 1 BOLD, less than the 100 BOLD/);
    expect(r.data.steps[0]!.simulation.status).toBe("reverted");
  });
  it("rejects bad amounts, owners and branches", async () => {
    const { client } = setup();
    for (const amount of ["0", "-1", "1.5", "abc", (2n ** 256n).toString()]) expect(await codeOf(planStabilityPoolDeposit(client, "WETH", OWNER, amount)), amount).toBe("INVALID_INPUT");
    expect(await codeOf(planStabilityPoolDeposit(client, "WETH", "0x123" as Address, "1"))).toBe("INVALID_INPUT");
    expect(await codeOf(planStabilityPoolDeposit(client, "DOGE" as never, OWNER, "1"))).toBe("UNKNOWN_BRANCH");
  });
  it("pins every read and simulation to one block, uses no logs and never sends", async () => {
    const { w, p, client } = setup(); p.boldBalance.set(OWNER.toLowerCase(), 500n * E18);
    await planStabilityPoolDeposit(client, "WETH", OWNER, "1");
    expect(new Set(w.chain.calls.filter((c) => c.method === "eth_call").map((c) => c.blockTag)).size).toBe(1);
    const methods = new Set(w.chain.calls.map((c) => c.method));
    expect([...methods].filter((m) => /send|sign|getLogs/i.test(m))).toEqual([]);
  });
});

describe("Stability Pool withdraw plan", () => {
  it("is ready with a deposit", async () => {
    const { w, client } = setup(); spDeposit(w);
    const r = await planStabilityPoolWithdraw(client, "WETH", OWNER, (40n * E18).toString());
    expect(r.data.ready).toBe(true);
    expect(decodeFunctionData({ abi: stabilityPoolWriteAbi, data: r.data.steps[0]!.data })).toMatchObject({ functionName: "withdrawFromSP", args: [40n * E18, false] });
    expect(r.data.summary[0]).toMatch(/Withdraw 40 BOLD/);
  });
  it("warns that the contract caps the withdrawal at the deposit", async () => {
    const { w, client } = setup(); spDeposit(w);
    const r = await planStabilityPoolWithdraw(client, "WETH", OWNER, (500n * E18).toString());
    expect(r.warnings.join(" ")).toMatch(/only 100 BOLD would be withdrawn, not 500/);
    expect(r.data.summary[0]).toMatch(/Withdraw 100 BOLD/);
  });
  it("is not ready with no deposit", async () => {
    const { client } = setup();
    const r = await planStabilityPoolWithdraw(client, "WETH", OWNER, "1");
    expect(r.data.ready).toBe(false);
    expect(r.warnings.join(" ")).toMatch(/no BOLD deposit/);
  });
});

describe("Stability Pool claim plan", () => {
  it("is ready when there is stashed collateral and no deposit", async () => {
    const { w, client } = setup(); spDeposit(w, { initial: 0n, compounded: 0n, stashed: 3n * E18 });
    const r = await planStabilityPoolClaim(client, "WETH", OWNER);
    expect(r.data.ready).toBe(true);
    expect(r.data.steps[0]).toMatchObject({ functionName: "claimAllCollGains", args: [], simulation: { status: "ok" } });
    expect(r.data.summary[0]).toMatch(/Claim 3 of stashed WETH/);
  });
  it("is not ready while a deposit remains, and points at the alternative", async () => {
    const { w, client } = setup(); spDeposit(w, { stashed: 3n * E18 });
    const r = await planStabilityPoolClaim(client, "WETH", OWNER);
    expect(r.data.ready).toBe(false);
    expect(r.data.notReadyReason).toMatch(/still has 100 BOLD deposited.*claimRewards/);
  });
  it("is not ready with nothing stashed", async () => {
    const { client } = setup();
    expect((await planStabilityPoolClaim(client, "WETH", OWNER)).data.notReadyReason).toMatch(/no stashed collateral/);
  });
});

describe("LQTY stake plan", () => {
  it("is approve-then-deposit: exact-amount approval to the owner's own UserProxy, deposit marked blocked", async () => {
    const { p, client } = setup(); p.lqtyBalance.set(OWNER.toLowerCase(), 50n * E18);
    const r = await planLqtyStake(client, OWNER, (20n * E18).toString());
    const [approve, deposit] = r.data.steps as [PlanStep, PlanStep];
    expect(r.data.steps).toHaveLength(2);
    expect(approve).toMatchObject({ contract: "LQTY", to: LQTY_TOKEN, functionName: "approve", simulation: { status: "ok" } });
    expect(decodeFunctionData({ abi: erc20ApproveAbi, data: approve.data }).args).toEqual([proxyOf(OWNER), 20n * E18]);
    expect(deposit).toMatchObject({ contract: "Governance", to: GOV, functionName: "depositLQTY", simulation: { status: "blocked" } });
    expect(deposit.simulation.reason).toMatch(/step 1/);
    expect(r.data.ready).toBe(true);
  });
  it("skips the approval when the allowance already covers it, and simulates the deposit", async () => {
    const { p, client } = setup(); p.lqtyBalance.set(OWNER.toLowerCase(), 50n * E18); p.allowance.set(`${OWNER.toLowerCase()}:${proxyOf(OWNER).toLowerCase()}`, 20n * E18);
    const r = await planLqtyStake(client, OWNER, (20n * E18).toString());
    expect(r.data.steps).toHaveLength(1);
    expect(r.data.steps[0]).toMatchObject({ functionName: "depositLQTY", simulation: { status: "ok" } });
  });
  it("is not ready when the wallet lacks LQTY", async () => {
    const { p, client } = setup(); p.lqtyBalance.set(OWNER.toLowerCase(), 5n * E18); p.allowance.set(`${OWNER.toLowerCase()}:${proxyOf(OWNER).toLowerCase()}`, 20n * E18);
    const r = await planLqtyStake(client, OWNER, (20n * E18).toString());
    expect(r.data.ready).toBe(false);
    expect(r.data.notReadyReason).toMatch(/holds 5 LQTY/);
  });
  it("refuses to build anything if Governance reports a different LQTY token", async () => {
    const { p, client } = setup(); p.gov.lqty = INIT_A;
    expect(await codeOf(planLqtyStake(client, OWNER, "1"))).toBe("ONCHAIN_MISMATCH");
    expect(await codeOf(planLqtyUnstake(client, OWNER, "1"))).toBe("ONCHAIN_MISMATCH");
  });
});

describe("LQTY unstake plan", () => {
  it("is ready for unallocated LQTY", async () => {
    const { w, p, client } = setup(); setGovUser(w, p.gov, OWNER, { unallocated: 60n * E18, allocated: 40n * E18, staked: 100n * E18 });
    const r = await planLqtyUnstake(client, OWNER, (50n * E18).toString());
    expect(r.data.ready).toBe(true);
    expect(decodeFunctionData({ abi: governanceWriteAbi, data: r.data.steps[0]!.data })).toMatchObject({ functionName: "withdrawLQTY", args: [50n * E18] });
    expect(r.data.summary.join(" ")).toMatch(/pending V1 staking rewards/);
  });
  it("is not ready for allocated LQTY, and explains", async () => {
    const { w, p, client } = setup(); setGovUser(w, p.gov, OWNER, { unallocated: 60n * E18, allocated: 40n * E18, staked: 100n * E18 });
    const r = await planLqtyUnstake(client, OWNER, (90n * E18).toString());
    expect(r.data.ready).toBe(false);
    expect(r.data.notReadyReason).toMatch(/Only 60 LQTY is unallocated.*40 LQTY is allocated/);
  });
  it("is not ready for a wallet that never staked", async () => {
    const { client } = setup();
    expect((await planLqtyUnstake(client, OTHER, "1")).data.notReadyReason).toMatch(/never staked/);
  });
});

describe("safety: the allowlist cannot be escaped", () => {
  const good = async (): Promise<{ sp: PlanStep; approve: PlanStep; proxy: Address }> => {
    const { p, client } = setup(); p.boldBalance.set(OWNER.toLowerCase(), 500n * E18); p.lqtyBalance.set(OWNER.toLowerCase(), 50n * E18);
    const sp = (await planStabilityPoolDeposit(client, "WETH", OWNER, "1")).data.steps[0]!;
    const approve = (await planLqtyStake(client, OWNER, "1")).data.steps[0]!;
    return { sp, approve, proxy: proxyOf(OWNER) };
  };
  it("accepts the kit's own steps", async () => {
    const { sp, approve, proxy } = await good();
    expect(() => assertPlanStepAllowed(sp)).not.toThrow();
    expect(() => assertPlanStepAllowed(approve, { approvalSpender: proxy })).not.toThrow();
  });
  it("rejects a step aimed at any non-allowlisted address", async () => {
    const { sp } = await good();
    expect(() => assertPlanStepAllowed({ ...sp, to: OTHER })).toThrow(/not an allowlisted/);
  });
  it("rejects call data that selects a different function than the label", async () => {
    const { sp } = await good();
    expect(() => assertPlanStepAllowed({ ...sp, functionName: "claimAllCollGains" })).toThrow();
  });
  it("rejects functions that are not on the list", async () => {
    const { sp } = await good();
    expect(() => assertPlanStepAllowed({ ...sp, functionName: "transfer" })).toThrow(/not on the allowlist/);
    expect(() => assertPlanStepAllowed({ ...sp, contract: "Governance", functionName: "allocateLQTY" })).toThrow(/not on the allowlist/);
  });
  it("rejects any step that carries ETH value", async () => {
    const { sp } = await good();
    expect(() => assertPlanStepAllowed({ ...sp, valueWei: "1" as never })).toThrow(/ETH value/);
  });
  it("rejects an approval to any spender other than the owner's UserProxy", async () => {
    const { approve, proxy } = await good();
    expect(() => assertPlanStepAllowed(approve, { approvalSpender: OTHER })).toThrow(/UserProxy/);
    expect(() => assertPlanStepAllowed(approve)).toThrow(/UserProxy/);
    expect(proxy).not.toBe(OTHER);
  });
  it("rejects an approval aimed at a token other than LQTY", async () => {
    const { approve, proxy } = await good();
    expect(() => assertPlanStepAllowed({ ...approve, to: getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address) }, { approvalSpender: proxy })).toThrow(/not an allowlisted/);
  });
  it("keeps the allowlist to exactly nineteen calls", () => {
    expect(Object.keys(PLAN_ALLOWLIST).sort()).toEqual(["bo.addColl", "bo.adjustTroveInterestRate", "bo.closeTrove", "bo.openTrove", "bo.removeInterestIndividualDelegate", "bo.repayBold", "bo.setAddManager", "bo.setInterestIndividualDelegate", "bo.setRemoveManagerWithReceiver", "bo.withdrawBold", "bo.withdrawColl", "collateral.approve", "gov.depositLQTY", "gov.withdrawLQTY", "lqty.approve", "registry.redeemCollateral", "sp.claimAllCollGains", "sp.provideToSP", "sp.withdrawFromSP"]);
  });
  it("pins the LQTY token and the write ABIs to their Solidity signatures", () => {
    expect(LQTY_TOKEN_MAINNET).toBe(LQTY_TOKEN);
    const sigs = (abi: readonly { name: string; inputs: readonly { type: string }[] }[]) => abi.map((f) => `${f.name}(${f.inputs.map((i) => i.type).join(",")})`);
    expect(sigs(stabilityPoolWriteAbi)).toEqual(["provideToSP(uint256,bool)", "withdrawFromSP(uint256,bool)", "claimAllCollGains()"]);
    expect(sigs(governanceWriteAbi)).toEqual(["depositLQTY(uint256)", "withdrawLQTY(uint256)"]);
    expect(toFunctionSelector("approve(address,uint256)")).toBe("0x095ea7b3");
    for (const f of [...stabilityPoolWriteAbi, ...governanceWriteAbi, ...erc20ApproveAbi]) expect(toFunctionSelector(f)).toBe(toFunctionSelector(sigs([f])[0]!));
  });
});
