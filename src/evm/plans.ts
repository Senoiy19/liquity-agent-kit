/**
 * UNSIGNED transaction plans. This module prepares call data and simulates it; it never holds a key, signs or sends.
 *
 * Safety design (each point is tested in test/plans.test.ts):
 *  1. A closed allowlist: nineteen (contract, function) pairs and nothing else. There is no generic "call anything" path.
 *  2. Target addresses come from the kit's verified manifest (or, for LQTY, a pinned constant cross-checked against
 *     Governance on-chain). No address that decides where a call goes is taken from user input.
 *  3. The only address argument any plan carries is the LQTY `approve` spender, which must equal the owner's own
 *     Governance UserProxy as derived on-chain. Approvals are for the exact amount, never unlimited.
 *  4. Every step is simulated as an eth_call from the owner at one pinned block. A step that would revert is reported
 *     as reverted with the reason; the plan is not "ready".
 *  5. No step carries ETH value. Amounts must be positive and fit uint256.
 *  6. Plans are point-in-time previews: state can change before the owner signs.
 */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, keccak256, formatUnits, getAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { erc20Abi } from "../abis/erc20.js";
import { governanceReadAbi } from "../abis/governance.js";
import { troveManagerReadAbi } from "../abis/trove-manager.js";
import { hintHelpersReadAbi, sortedTrovesReadAbi } from "../abis/hints.js";
import { borrowerOperationsWriteAbi, collateralRegistryWriteAbi, erc20AllowanceAbi, erc20ApproveAbi, governanceWriteAbi, stabilityPoolWriteAbi } from "../abis/write.js";
import { LiquityAgentKitError } from "../core/errors.js";
import { parseBranchId, parseUint } from "../core/branches.js";
import { collateralRatio, liquidationPrice } from "../core/math.js";
import { BRANCH_IDS, type BranchId, type PlanImpact, type PlanStep, type ReadResult, type SimulationStatus, type TransactionPlan } from "../core/types.js";
import { getBranchDeployment, LIQUITY_V2_MAINNET } from "./deployments.js";
import { pinBlock, parseAddress, provenanceFor } from "./pin.js";
import { readDelegation } from "./delegation.js";
import { collateralRegistryReadAbi } from "../abis/multi-trove-getter.js";
import { getBranchParameters, getBranchPrice, getStabilityPoolState, getGovernancePosition, getStabilityPoolDeposit, getTroveHealth, resolveCollateralIndex } from "./reads.js";

/** Official LQTY token. Cross-checked against Governance.lqty() on every plan and by `npm run smoke`. */
export const LQTY_TOKEN_MAINNET: Address = getAddress("0x6DEA81C8171D0bA574754EF6F8b412F2Ed88c54D");
const MAX_UINT256 = (1n << 256n) - 1n;
type ContractName = PlanStep["contract"];

/** The complete list of calls a plan may contain. Adding an entry here widens what the kit can ask a wallet to sign. */
export const PLAN_ALLOWLIST = {
  "sp.provideToSP": { contract: "StabilityPool", abi: stabilityPoolWriteAbi as Abi, functionName: "provideToSP" },
  "sp.withdrawFromSP": { contract: "StabilityPool", abi: stabilityPoolWriteAbi as Abi, functionName: "withdrawFromSP" },
  "sp.claimAllCollGains": { contract: "StabilityPool", abi: stabilityPoolWriteAbi as Abi, functionName: "claimAllCollGains" },
  "lqty.approve": { contract: "LQTY", abi: erc20ApproveAbi as Abi, functionName: "approve" },
  "gov.depositLQTY": { contract: "Governance", abi: governanceWriteAbi as Abi, functionName: "depositLQTY" },
  "gov.withdrawLQTY": { contract: "Governance", abi: governanceWriteAbi as Abi, functionName: "withdrawLQTY" },
  "bo.addColl": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "addColl" },
  "bo.withdrawColl": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "withdrawColl" },
  "bo.withdrawBold": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "withdrawBold" },
  "bo.repayBold": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "repayBold" },
  "bo.adjustTroveInterestRate": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "adjustTroveInterestRate" },
  "bo.openTrove": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "openTrove" },
  "bo.setAddManager": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "setAddManager" },
  "bo.setRemoveManagerWithReceiver": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "setRemoveManagerWithReceiver" },
  "bo.setInterestIndividualDelegate": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "setInterestIndividualDelegate" },
  "bo.removeInterestIndividualDelegate": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "removeInterestIndividualDelegate" },
  "registry.redeemCollateral": { contract: "CollateralRegistry", abi: collateralRegistryWriteAbi as Abi, functionName: "redeemCollateral" },
  "bo.closeTrove": { contract: "BorrowerOperations", abi: borrowerOperationsWriteAbi as Abi, functionName: "closeTrove" },
  "collateral.approve": { contract: "CollateralToken", abi: erc20ApproveAbi as Abi, functionName: "approve" }
} as const;
type StepKind = keyof typeof PLAN_ALLOWLIST;

function allowedTargets(contract: ContractName): Set<string> {
  if (contract === "StabilityPool") return new Set(BRANCH_IDS.map((b) => getAddress(getBranchDeployment(b).contracts.stabilityPool)));
  if (contract === "Governance") return new Set([getAddress(LIQUITY_V2_MAINNET.shared.governance.address)]);
  if (contract === "BorrowerOperations") return new Set(BRANCH_IDS.map((b) => getAddress(getBranchDeployment(b).contracts.borrowerOperations)));
  if (contract === "CollateralRegistry") return new Set([getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address)]);
  if (contract === "CollateralToken") return new Set(BRANCH_IDS.map((b) => getAddress(getBranchDeployment(b).collateralToken)));
  return new Set([LQTY_TOKEN_MAINNET]);
}

/**
 * Defence in depth: re-checks a finished step against the allowlist by decoding its call data. Throws if the target,
 * function, value or (for approvals) spender is not exactly what the kit would build. Exported so tests can try to forge steps.
 */
export function assertPlanStepAllowed(step: PlanStep, context: { approvalSpender?: Address; owner?: Address } = {}): void {
  const rule = Object.values(PLAN_ALLOWLIST).find((r) => r.contract === step.contract && r.functionName === step.functionName);
  if (!rule) throw new LiquityAgentKitError("INTERNAL_ERROR", `Plan step ${step.contract}.${step.functionName} is not on the allowlist.`);
  if (!allowedTargets(step.contract).has(getAddress(step.to))) throw new LiquityAgentKitError("INTERNAL_ERROR", `Plan step targets ${step.to}, which is not an allowlisted ${step.contract} address.`);
  if (step.valueWei !== "0") throw new LiquityAgentKitError("INTERNAL_ERROR", "Plan steps must not carry ETH value.");
  let decoded: { functionName: string; args?: readonly unknown[] | undefined };
  try { decoded = decodeFunctionData({ abi: rule.abi, data: step.data }); } catch (e) { throw new LiquityAgentKitError("INTERNAL_ERROR", "Plan step call data does not match its function.", e); }
  if (decoded.functionName !== step.functionName) throw new LiquityAgentKitError("INTERNAL_ERROR", "Plan step call data selects a different function than labelled.");
  if (step.contract === "CollateralToken") {
    // A collateral approval may only name the BorrowerOperations of the SAME branch as the token. The expected spender is
    // derived from the manifest here, never from the caller.
    const branch = BRANCH_IDS.find((b) => getAddress(getBranchDeployment(b).collateralToken) === getAddress(step.to));
    const spender = decoded.args?.[0];
    // Exception: opening a Trove on any branch pulls the 0.0375 WETH gas compensation as ERC-20 WETH, so the WETH token
    // (the WETH branch's collateral) may also name another branch's BorrowerOperations. Still manifest-derived.
    const isWeth = getAddress(step.to) === getAddress(getBranchDeployment("WETH").collateralToken);
    const okSpenders = new Set((isWeth ? BRANCH_IDS : branch ? [branch] : []).map((x) => getAddress(getBranchDeployment(x).contracts.borrowerOperations)));
    if (!branch || typeof spender !== "string" || !okSpenders.has(getAddress(spender))) {
      throw new LiquityAgentKitError("INTERNAL_ERROR", "A collateral approval may only name a BorrowerOperations of the matching branch as spender (WETH may also name another branch's, for the gas compensation).");
    }
  }
  if (step.functionName === "redeemCollateral") {
    const args = (decoded.args ?? []) as readonly unknown[];
    const [amt, iterations, maxFee] = [args[0], args[1], args[2]] as bigint[];
    if (!(amt! > 0n)) throw new LiquityAgentKitError("INTERNAL_ERROR", "redeemCollateral needs a positive amount.");
    if (!(iterations! >= 1n && iterations! <= 100n)) throw new LiquityAgentKitError("INTERNAL_ERROR", "redeemCollateral iterations must be between 1 and 100.");
    if (!(maxFee! >= MIN_REDEMPTION_FEE && maxFee! <= WAD_ONE)) throw new LiquityAgentKitError("INTERNAL_ERROR", "redeemCollateral max fee must be between 0.5% and 100%.");
  }
  if (step.functionName === "setRemoveManagerWithReceiver") {
    // The receiver of a helper's withdrawals must be the owner, or both zero to revoke. A plan can never route funds elsewhere.
    const args = (decoded.args ?? []) as readonly unknown[], zero = "0x0000000000000000000000000000000000000000";
    const mgr = String(args[1]).toLowerCase(), rcv = String(args[2]).toLowerCase();
    const revoke = mgr === zero && rcv === zero, toOwner = !!context.owner && rcv === getAddress(context.owner).toLowerCase() && mgr !== zero;
    if (!revoke && !toOwner) throw new LiquityAgentKitError("INTERNAL_ERROR", "A remove manager's receiver must be the owner (or both zero to revoke).");
  }
  if (step.functionName === "setInterestIndividualDelegate") {
    const args = (decoded.args ?? []) as readonly unknown[];
    if ([args[4], args[5], args[6], args[7]].some((x) => x !== 0n)) throw new LiquityAgentKitError("INTERNAL_ERROR", "setInterestIndividualDelegate must leave the batch-exit parameters at zero.");
  }
  if (step.functionName === "openTrove") {
    // A new Trove (and its NFT) must belong to the signer, with no managers or receiver: nothing is delegated at open.
    const args = (decoded.args ?? []) as readonly unknown[];
    const zero = "0x0000000000000000000000000000000000000000";
    if (!context.owner || typeof args[0] !== "string" || getAddress(args[0]) !== getAddress(context.owner)) throw new LiquityAgentKitError("INTERNAL_ERROR", "openTrove must name the signing owner as the Trove owner.");
    if ([args[8], args[9], args[10]].some((x) => typeof x !== "string" || x.toLowerCase() !== zero)) throw new LiquityAgentKitError("INTERNAL_ERROR", "openTrove must not set a manager or receiver.");
  }
  if (step.contract === "LQTY") {
    const spender = decoded.args?.[0];
    if (!context.approvalSpender || typeof spender !== "string" || getAddress(spender) !== getAddress(context.approvalSpender)) {
      throw new LiquityAgentKitError("INTERNAL_ERROR", "An LQTY approval may only name the owner's own Governance UserProxy as spender.");
    }
  }
}

const fmt = (v: bigint) => formatUnits(v, 18);
const reasonOf = (e: unknown): string => {
  const x = e as { reason?: unknown; shortMessage?: unknown; details?: unknown; message?: unknown } | null;
  const raw = [x?.reason, x?.shortMessage, x?.details].filter((s): s is string => typeof s === "string" && s.length > 0).join(" - ") || (typeof x?.message === "string" ? x.message : "reverted");
  return raw.replace(/https?:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").trim().slice(0, 300);
};
const NOTICE = "Preview only: nothing is signed or sent. State can change before you sign, so check the contract, function and amounts in your wallet before approving.";

function parseAmount(value: unknown, label: string): bigint {
  const v = parseUint(value, label);
  if (v === 0n) throw new LiquityAgentKitError("INVALID_INPUT", `${label} must be greater than zero.`);
  if (v > MAX_UINT256) throw new LiquityAgentKitError("INVALID_INPUT", `${label} does not fit in uint256.`);
  return v;
}
const parseFlag = (value: unknown, label: string): boolean => {
  if (value === undefined) return false;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw new LiquityAgentKitError("INVALID_INPUT", `${label} must be "true" or "false".`);
};

async function read<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw new LiquityAgentKitError("RPC_READ_FAILED", `Could not read ${label}.`, e); }
}

interface StepSpec { kind: StepKind; label: string; to: Address; args: readonly unknown[]; display: string[]; blockedBy?: string }

async function buildPlan(client: PublicClient, action: string, from: Address, blockNumber: bigint, specs: StepSpec[], summary: string[], preBlocker: string | null, context: { approvalSpender?: Address; owner?: Address }, impact: PlanImpact | null = null): Promise<TransactionPlan> {
  const steps: PlanStep[] = [];
  for (const [i, spec] of specs.entries()) {
    const rule = PLAN_ALLOWLIST[spec.kind];
    const data = encodeFunctionData({ abi: rule.abi, functionName: rule.functionName, args: spec.args } as never) as Hex;
    let simulation: { status: SimulationStatus; reason: string | null };
    if (spec.blockedBy) simulation = { status: "blocked", reason: spec.blockedBy };
    else {
      try { await client.simulateContract({ address: spec.to, abi: rule.abi, functionName: rule.functionName, args: spec.args, account: from, blockNumber } as never); simulation = { status: "ok", reason: null }; }
      catch (e) { simulation = { status: "reverted", reason: reasonOf(e) }; }
    }
    const step: PlanStep = { order: i + 1, label: spec.label, contract: rule.contract, to: getAddress(spec.to), functionName: rule.functionName, args: spec.display, valueWei: "0", data, simulation };
    assertPlanStepAllowed(step, context);
    steps.push(step);
  }
  const failing = steps.find((s) => s.simulation.status === "reverted");
  const notReadyReason = preBlocker ?? (failing ? `Step ${failing.order} (${failing.label}) would fail: ${failing.simulation.reason}` : null);
  return { action, chainId: 1, from, unsigned: true, summary, steps, ready: notReadyReason === null, notReadyReason, impact };
}

const doClaimLine = (claim: boolean) => claim
  ? "Pending BOLD yield and any collateral gains are sent to your wallet."
  : "Pending BOLD yield stays in your deposit and collateral gains are kept (stashed) in the pool until you claim them.";

export interface PlanOptions { blockNumber?: bigint; claimRewards?: boolean | string }

/** Unsigned plan: deposit BOLD into a branch's Stability Pool (`provideToSP`). Needs no separate approval. */
export async function planStabilityPoolDeposit(client: PublicClient, branch: BranchId, owner: Address, amount: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const b = parseBranchId(branch), who = parseAddress(owner, "owner"), amt = parseAmount(amount, "amount"), claim = parseFlag(options.claimRewards, "claimRewards");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const sp = getAddress(getBranchDeployment(b).contracts.stabilityPool), bold = getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address);
  const [balance, position] = await Promise.all([
    read("BOLD balance", () => client.readContract({ address: bold, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: pin.blockNumber })),
    getStabilityPoolDeposit(client, b, who, { blockNumber: pin.blockNumber })]);
  const pre = balance < amt ? `The wallet holds ${fmt(balance)} BOLD, less than the ${fmt(amt)} BOLD to deposit.` : null;
  const plan = await buildPlan(client, `Deposit BOLD into the ${b} Stability Pool`, who, pin.blockNumber,
    [{ kind: "sp.provideToSP", label: `Deposit ${fmt(amt)} BOLD`, to: sp, args: [amt, claim], display: [amt.toString(), String(claim)] }],
    [`Deposit ${fmt(amt)} BOLD into the ${b} Stability Pool.`, doClaimLine(claim), `Current deposit: ${fmt(position.data.compoundedBoldDeposit)} BOLD. BOLD in wallet: ${fmt(balance)}.`,
      "Deposited BOLD is used to absorb liquidations on this branch and is then converted to collateral."], pre, {});
  return { data: plan, provenance: provenanceFor(pin, [sp, bold]), warnings: [NOTICE, ...position.warnings.filter((w) => !/has no deposit/.test(w))] };
}

/** Unsigned plan: withdraw BOLD from a branch's Stability Pool (`withdrawFromSP`). The contract caps the withdrawal at your compounded deposit. */
export async function planStabilityPoolWithdraw(client: PublicClient, branch: BranchId, owner: Address, amount: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const b = parseBranchId(branch), who = parseAddress(owner, "owner"), amt = parseAmount(amount, "amount"), claim = parseFlag(options.claimRewards, "claimRewards");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const sp = getAddress(getBranchDeployment(b).contracts.stabilityPool);
  const position = await getStabilityPoolDeposit(client, b, who, { blockNumber: pin.blockNumber });
  const deposit = position.data.compoundedBoldDeposit;
  const warnings = [NOTICE];
  if (deposit === 0n) warnings.push("This address has no BOLD deposit in this pool, so a withdrawal will fail.");
  else if (amt > deposit) warnings.push(`The contract caps a withdrawal at the compounded deposit, so only ${fmt(deposit)} BOLD would be withdrawn, not ${fmt(amt)}.`);
  const plan = await buildPlan(client, `Withdraw BOLD from the ${b} Stability Pool`, who, pin.blockNumber,
    [{ kind: "sp.withdrawFromSP", label: `Withdraw up to ${fmt(amt)} BOLD`, to: sp, args: [amt, claim], display: [amt.toString(), String(claim)] }],
    [`Withdraw ${fmt(amt > deposit ? deposit : amt)} BOLD from the ${b} Stability Pool.`, doClaimLine(claim), `Current compounded deposit: ${fmt(deposit)} BOLD.`,
      "A withdrawal must leave the pool above its minimum total (the contract rejects it otherwise)."], null, {});
  return { data: plan, provenance: provenanceFor(pin, [sp]), warnings };
}

/** Unsigned plan: claim stashed collateral (`claimAllCollGains`). The contract only allows this when the address has no deposit left. */
export async function planStabilityPoolClaim(client: PublicClient, branch: BranchId, owner: Address, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const b = parseBranchId(branch), who = parseAddress(owner, "owner");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const sp = getAddress(getBranchDeployment(b).contracts.stabilityPool);
  const pos = (await getStabilityPoolDeposit(client, b, who, { blockNumber: pin.blockNumber })).data;
  let pre: string | null = null;
  if (pos.initialDeposit > 0n || pos.compoundedBoldDeposit > 0n) pre = `This address still has ${fmt(pos.compoundedBoldDeposit)} BOLD deposited. claimAllCollGains only works with no deposit; to collect gains while deposited, withdraw or top up with claimRewards set to "true".`;
  else if (pos.stashedColl === 0n) pre = "There is no stashed collateral to claim for this address in this pool.";
  const plan = await buildPlan(client, `Claim stashed collateral from the ${b} Stability Pool`, who, pin.blockNumber,
    [{ kind: "sp.claimAllCollGains", label: "Claim all stashed collateral", to: sp, args: [], display: [] }],
    [`Claim ${fmt(pos.stashedColl)} of stashed ${b} branch collateral to your wallet.`], pre, {});
  return { data: plan, provenance: provenanceFor(pin, [sp]), warnings: [NOTICE] };
}

async function governanceContext(client: PublicClient, who: Address, blockNumber: bigint) {
  const gov = getAddress(LIQUITY_V2_MAINNET.shared.governance.address);
  const lqty = await read("Governance LQTY address", () => client.readContract({ address: gov, abi: governanceReadAbi, functionName: "lqty", blockNumber }));
  if (getAddress(lqty) !== LQTY_TOKEN_MAINNET) throw new LiquityAgentKitError("ONCHAIN_MISMATCH", `Governance reports LQTY at ${lqty}, not the expected ${LQTY_TOKEN_MAINNET}. No plan was built.`);
  const position = await getGovernancePosition(client, who, { blockNumber });
  return { gov, position };
}

/**
 * Unsigned plan: stake LQTY in V2 Governance. LQTY moves via the owner's own UserProxy, so this is "approve, then deposit":
 * step 1 approves exactly the amount to the UserProxy (omitted if the allowance already covers it), step 2 calls depositLQTY.
 * Step 2 cannot be simulated until step 1 is mined; it is then marked "blocked" and the plan should be re-run.
 */
export async function planLqtyStake(client: PublicClient, owner: Address, amount: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const who = parseAddress(owner, "owner"), amt = parseAmount(amount, "amount");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const { gov, position } = await governanceContext(client, who, pin.blockNumber);
  const proxy = position.data.userProxy;
  const [balance, allowance] = await Promise.all([
    read("LQTY balance", () => client.readContract({ address: LQTY_TOKEN_MAINNET, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: pin.blockNumber })),
    read("LQTY allowance", () => client.readContract({ address: LQTY_TOKEN_MAINNET, abi: erc20AllowanceAbi, functionName: "allowance", args: [who, proxy], blockNumber: pin.blockNumber }))]);
  const needsApproval = allowance < amt;
  const specs: StepSpec[] = [];
  if (needsApproval) specs.push({ kind: "lqty.approve", label: `Approve exactly ${fmt(amt)} LQTY to your Governance UserProxy`, to: LQTY_TOKEN_MAINNET, args: [proxy, amt], display: [proxy, amt.toString()] });
  specs.push({ kind: "gov.depositLQTY", label: `Stake ${fmt(amt)} LQTY in Governance`, to: gov, args: [amt], display: [amt.toString()],
    ...(needsApproval ? { blockedBy: "Not simulated: it needs step 1 (the approval) to be mined first. Re-run this plan after step 1 confirms to simulate the deposit." } : {}) });
  const pre = balance < amt ? `The wallet holds ${fmt(balance)} LQTY, less than the ${fmt(amt)} LQTY to stake.` : null;
  const plan = await buildPlan(client, "Stake LQTY in Liquity V2 Governance", who, pin.blockNumber, specs,
    [`Stake ${fmt(amt)} LQTY in V2 Governance. Your LQTY moves to your personal UserProxy (${proxy}), which stakes it in the V1 LQTY staking contract.`,
      needsApproval ? "Two transactions: first an approval for exactly this amount, then the deposit." : "Your existing LQTY allowance already covers this, so only the deposit is needed.",
      `LQTY in wallet: ${fmt(balance)}. Already staked: ${fmt(position.data.stakedLQTY)}.`, "Voting power grows with how long LQTY stays staked."], pre, { approvalSpender: proxy });
  return { data: plan, provenance: provenanceFor(pin, [gov, LQTY_TOKEN_MAINNET]), warnings: [NOTICE, ...position.warnings.filter((w) => !/no Governance UserProxy/.test(w))] };
}

/** Unsigned plan: unstake LQTY from V2 Governance (`withdrawLQTY`). Only unallocated LQTY can be withdrawn; allocations must be reset first (not covered by this kit yet). */
export async function planLqtyUnstake(client: PublicClient, owner: Address, amount: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const who = parseAddress(owner, "owner"), amt = parseAmount(amount, "amount");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const { gov, position } = await governanceContext(client, who, pin.blockNumber);
  const p = position.data;
  let pre: string | null = null;
  if (!p.userProxyDeployed) pre = "This address has never staked in V2 Governance (no UserProxy), so there is nothing to withdraw.";
  else if (amt > p.unallocatedLQTY) pre = `Only ${fmt(p.unallocatedLQTY)} LQTY is unallocated and can be withdrawn; ${fmt(p.allocatedLQTY)} LQTY is allocated to initiatives and must be reset first (this kit does not plan that yet).`;
  const plan = await buildPlan(client, "Unstake LQTY from Liquity V2 Governance", who, pin.blockNumber,
    [{ kind: "gov.withdrawLQTY", label: `Unstake ${fmt(amt)} LQTY`, to: gov, args: [amt], display: [amt.toString()] }],
    [`Unstake ${fmt(amt)} LQTY from V2 Governance back to your wallet.`, "This call also sends any pending V1 staking rewards (LUSD and ETH) to your wallet.",
      `Unallocated: ${fmt(p.unallocatedLQTY)} LQTY. Allocated to initiatives: ${fmt(p.allocatedLQTY)} LQTY. Staked total: ${fmt(p.stakedLQTY)} LQTY.`], pre, {});
  return { data: plan, provenance: provenanceFor(pin, [gov]), warnings: [NOTICE, ...position.warnings.filter((w) => !/no Governance UserProxy/.test(w))] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Trove maintenance plans (BorrowerOperations). Permissions, from the contract: addColl/repayBold are open to the owner, its
// add-manager, or anyone when no add-manager is set; withdrawColl, withdrawBold, closeTrove need the owner (or a remove-manager,
// not planned here); adjustTroveInterestRate needs the owner (or its rate delegate, not planned here). Zombie Troves (fully or
// partly redeemed) accept only closeTrove through this kit; the other actions need adjustZombieTrove, which is not planned yet.
// ---------------------------------------------------------------------------------------------------------------------
const MIN_DEBT = 2_000n * 10n ** 18n;
const MIN_ANNUAL_RATE = 5n * 10n ** 15n; // 0.5%
const MAX_ANNUAL_RATE = 25n * 10n ** 17n; // 250%
const HINT_TRIALS = 150n;
const APPROVAL_FIRST = "Not simulated: it needs the approval in step 1 to be mined first. Re-run this plan after step 1 confirms to simulate it.";
const pct = (r: bigint | null) => (r === null ? "n/a (no debt)" : `${Number(formatUnits(r, 16)).toFixed(2)}%`);
const usd = (p: bigint | null) => (p === null ? "n/a" : `$${Number(formatUnits(p, 18)).toFixed(2)}`);

type TroveHealthData = Awaited<ReturnType<typeof getTroveHealth>>["data"];
export interface TroveParams { feeCap?: bigint | string }

function impactOf(h: TroveHealthData, newColl: bigint, newDebt: bigint): PlanImpact {
  return { collateralBefore: h.trove.collateral, collateralAfter: newColl, debtBefore: h.trove.debt, debtAfter: newDebt,
    collateralRatioBefore: h.collateralRatio, collateralRatioAfter: collateralRatio(newColl, h.price.price, newDebt),
    liquidationPriceBefore: h.liquidationPrice, liquidationPriceAfter: liquidationPrice(newDebt, h.mcr, newColl), minimumCollateralRatio: h.mcr, price: h.price.price };
}
const ratioLine = (i: PlanImpact) => `Collateral ratio ${pct(i.collateralRatioBefore)} -> ${pct(i.collateralRatioAfter)} (liquidated below ${pct(i.minimumCollateralRatio)}); liquidation price ${usd(i.liquidationPriceBefore)} -> ${usd(i.liquidationPriceAfter)}.`;
const belowMin = (i: PlanImpact) => (i.collateralRatioAfter !== null && i.collateralRatioAfter < i.minimumCollateralRatio ? `This would leave the Trove at ${pct(i.collateralRatioAfter)}, below the ${pct(i.minimumCollateralRatio)} minimum, so the contract rejects it.` : null);

async function loadTrove(client: PublicClient, b: BranchId, troveId: bigint, blockNumber: bigint): Promise<TroveHealthData | null> {
  try { return (await getTroveHealth(client, b, troveId, { blockNumber })).data; }
  catch (e) { if (e instanceof LiquityAgentKitError && e.code === "TROVE_NOT_FOUND") return null; throw e; }
}
/** Add collateral and repay are open to anyone unless the owner set an add manager; then only the owner, that manager and a remove manager may. */
function addBlocker(h: TroveHealthData | null, del: Awaited<ReturnType<typeof readDelegation>> | null, who: Address): string | null {
  if (!h || !del || !del.add) return null;
  const ok = [h.trove.owner, del.add, del.rm.manager].some((a) => a && getAddress(a) === who);
  return ok ? null : `The owner restricted who may add collateral or repay to ${del.add}; this wallet is not allowed.`;
}
function troveBlocker(h: TroveHealthData | null, who: Address, b: BranchId, troveId: bigint, o: { requireOwner: boolean; allowZombie?: boolean; allowed?: Address | null }): string | null {
  if (!h) return `Trove ${troveId} is not an open Trove on the ${b} branch at this block.`;
  if (o.requireOwner && getAddress(h.trove.owner) !== who && !(o.allowed && getAddress(o.allowed) === who)) return o.allowed === undefined ? `This wallet does not own the Trove (owner: ${h.trove.owner}); this action is owner-only through this kit.` : `This wallet is neither the Trove's owner (${h.trove.owner}) nor a helper the owner has set for this action.`;
  if (h.trove.status === "zombie" && !o.allowZombie) return "This Trove is a zombie (it was fully or partly redeemed). Through this kit only closing it is possible; other actions need adjustZombieTrove, which is not planned yet.";
  if (h.trove.status !== "active" && h.trove.status !== "zombie") return `The Trove's status is "${h.trove.status}", so it cannot be changed.`;
  return null;
}
async function collateralApproval(client: PublicClient, b: BranchId, who: Address, amount: bigint, blockNumber: bigint) {
  const d = getBranchDeployment(b), token = getAddress(d.collateralToken), bo = getAddress(d.contracts.borrowerOperations);
  const [balance, allowance] = await Promise.all([
    read(`${d.collateralSymbol} balance`, () => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber })),
    read(`${d.collateralSymbol} allowance`, () => client.readContract({ address: token, abi: erc20AllowanceAbi, functionName: "allowance", args: [who, bo], blockNumber }))]);
  const needs = allowance < amount;
  const specs: StepSpec[] = needs ? [{ kind: "collateral.approve", label: `Approve exactly ${fmt(amount)} ${d.collateralSymbol} to the ${b} BorrowerOperations`, to: token, args: [bo, amount], display: [bo, amount.toString()] }] : [];
  return { token, bo, balance, needs, specs, symbol: d.collateralSymbol };
}
const feeCapFor = (predicted: bigint, override: unknown): bigint => (override === undefined ? predicted + predicted / 10n : parseUint(override, "maxUpfrontFee"));
const troveStart = async (client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, options: PlanOptions) => {
  const b = parseBranchId(branch), who = parseAddress(owner, "owner"), id = parseUint(troveId, "troveId");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const h = await loadTrove(client, b, id, pin.blockNumber);
  const del = h ? await readDelegation(client, b, id, pin.blockNumber) : null;
  return { b, who, id, pin, h, del, d: getBranchDeployment(b), bo: getAddress(getBranchDeployment(b).contracts.borrowerOperations) };
};
const COLLATERAL_NOTE = (symbol: string) => symbol === "WETH" ? " The WETH branch uses WETH (the ERC-20 token), not raw ETH: wrap ETH first." : "";

/** Unsigned plan: add collateral to a Trove (`addColl`). Approves exactly the amount first when the allowance is short. */
export async function planTroveAddCollateral(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, amount: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const amt = parseAmount(amount, "amount");
  const { b, who, id, pin, h, del, bo } = await troveStart(client, branch, owner, troveId, options);
  const c = await collateralApproval(client, b, who, amt, pin.blockNumber);
  const impact = h ? impactOf(h, h.trove.collateral + amt, h.trove.debt) : null;
  const pre = troveBlocker(h, who, b, id, { requireOwner: false }) ?? addBlocker(h, del, who) ?? (c.balance < amt ? `The wallet holds ${fmt(c.balance)} ${c.symbol}, less than the ${fmt(amt)} to add.` : null);
  const specs: StepSpec[] = [...c.specs, { kind: "bo.addColl", label: `Add ${fmt(amt)} ${c.symbol} to Trove ${id}`, to: bo, args: [id, amt], display: [id.toString(), amt.toString()], ...(c.needs ? { blockedBy: APPROVAL_FIRST } : {}) }];
  const summary = [`Add ${fmt(amt)} ${c.symbol} of collateral to Trove ${id} on the ${b} branch.${COLLATERAL_NOTE(c.symbol)}`, c.needs ? "Two transactions: an approval for exactly this amount, then the deposit." : "Your existing allowance already covers this, so only the deposit is needed.", ...(impact ? [ratioLine(impact)] : [])];
  if (h && getAddress(h.trove.owner) !== who) summary.push(`Note: this wallet is not the Trove's owner (${h.trove.owner}); the contract accepts this only if the owner allows it (default: anyone may add collateral).`);
  const plan = await buildPlan(client, `Add collateral to ${b} Trove ${id}`, who, pin.blockNumber, specs, summary, pre, {}, impact);
  return { data: plan, provenance: provenanceFor(pin, [bo, c.token]), warnings: [NOTICE] };
}

/** Unsigned plan: withdraw collateral from a Trove (`withdrawColl`). Owner only; the new collateral ratio must stay at or above the branch minimum. */
export async function planTroveWithdrawCollateral(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, amount: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const amt = parseAmount(amount, "amount");
  const { b, who, id, pin, h, del, d, bo } = await troveStart(client, branch, owner, troveId, options);
  let impact: PlanImpact | null = null, pre = troveBlocker(h, who, b, id, { requireOwner: true, allowed: del?.rm.manager ?? null });
  if (h && !pre) {
    if (amt > h.trove.collateral) pre = `The Trove holds only ${fmt(h.trove.collateral)} ${d.collateralSymbol}; ${fmt(amt)} cannot be withdrawn.`;
    else { impact = impactOf(h, h.trove.collateral - amt, h.trove.debt); pre = belowMin(impact); }
  }
  const plan = await buildPlan(client, `Withdraw collateral from ${b} Trove ${id}`, who, pin.blockNumber,
    [{ kind: "bo.withdrawColl", label: `Withdraw ${fmt(amt)} ${d.collateralSymbol} from Trove ${id}`, to: bo, args: [id, amt], display: [id.toString(), amt.toString()] }],
    [`Withdraw ${fmt(amt)} ${d.collateralSymbol} from Trove ${id} on the ${b} branch to your wallet.`, ...(impact ? [ratioLine(impact)] : []), "Withdrawing collateral raises liquidation risk; the price at which the Trove is liquidated moves closer to today's price."], pre, {}, impact);
  return { data: plan, provenance: provenanceFor(pin, [bo]), warnings: [NOTICE] };
}

/** Unsigned plan: borrow more BOLD against a Trove (`withdrawBold`). Reads the upfront fee from HintHelpers and caps it at 110% of the prediction unless `maxUpfrontFee` is given. */
export async function planTroveBorrow(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, amount: bigint | string, options: PlanOptions & { maxUpfrontFee?: bigint | string } = {}): Promise<ReadResult<TransactionPlan>> {
  const amt = parseAmount(amount, "amount");
  const { b, who, id, pin, h, del, bo } = await troveStart(client, branch, owner, troveId, options);
  const hints = getAddress(LIQUITY_V2_MAINNET.shared.hintHelpers.address);
  const { collateralIndex } = await resolveCollateralIndex(client, pin, b);
  const fee = h ? await read("the upfront fee prediction", () => client.readContract({ address: hints, abi: hintHelpersReadAbi, functionName: "predictAdjustTroveUpfrontFee", args: [collateralIndex, id, amt], blockNumber: pin.blockNumber })) : 0n;
  const cap = feeCapFor(fee, options.maxUpfrontFee);
  let impact: PlanImpact | null = null, pre = troveBlocker(h, who, b, id, { requireOwner: true, allowed: del?.rm.manager ?? null });
  if (h && !pre) { impact = impactOf(h, h.trove.collateral, h.trove.debt + amt + fee); pre = belowMin(impact); }
  const plan = await buildPlan(client, `Borrow more BOLD on ${b} Trove ${id}`, who, pin.blockNumber,
    [{ kind: "bo.withdrawBold", label: `Borrow ${fmt(amt)} BOLD on Trove ${id}`, to: bo, args: [id, amt, cap], display: [id.toString(), amt.toString(), cap.toString()] }],
    [`Borrow ${fmt(amt)} BOLD more against Trove ${id} on the ${b} branch. ${del?.rm.manager && who === del.rm.manager && getAddress(h!.trove.owner) !== who ? `Signed by the remove manager: the BOLD is sent to ${del.rm.receiver ?? h!.trove.owner}.` : `You receive ${fmt(amt)} BOLD.`}`, `Upfront fee about ${fmt(fee)} BOLD (added to the debt); the call fails if the fee would exceed ${fmt(cap)} BOLD.`, ...(impact ? [`Debt ${fmt(impact.debtBefore)} -> ${fmt(impact.debtAfter)} BOLD.`, ratioLine(impact)] : []), "More debt raises liquidation risk and the interest you pay."], pre, {}, impact);
  return { data: plan, provenance: provenanceFor(pin, [bo, hints]), warnings: [NOTICE] };
}

/** Unsigned plan: repay BOLD debt on a Trove (`repayBold`). The contract caps a repayment so that 2,000 BOLD (the minimum debt) remains; use close to clear it. */
export async function planTroveRepay(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, amount: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const amt = parseAmount(amount, "amount");
  const { b, who, id, pin, h, del, bo } = await troveStart(client, branch, owner, troveId, options);
  const bold = getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address);
  const balance = await read("BOLD balance", () => client.readContract({ address: bold, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: pin.blockNumber }));
  const warnings = [NOTICE];
  let impact: PlanImpact | null = null, pre = troveBlocker(h, who, b, id, { requireOwner: false }) ?? addBlocker(h, del, who), effective = amt;
  if (h && !pre) {
    const maxRepay = h.trove.debt > MIN_DEBT ? h.trove.debt - MIN_DEBT : 0n;
    if (maxRepay === 0n) pre = `The Trove's debt (${fmt(h.trove.debt)} BOLD) is at the ${fmt(MIN_DEBT)} BOLD minimum, so nothing can be repaid. Close the Trove to clear it.`;
    else {
      if (amt > maxRepay) { effective = maxRepay; warnings.push(`The contract caps a repayment so that ${fmt(MIN_DEBT)} BOLD of debt remains, so only ${fmt(maxRepay)} BOLD would be repaid, not ${fmt(amt)}.`); }
      impact = impactOf(h, h.trove.collateral, h.trove.debt - effective);
      if (balance < effective) pre = `The wallet holds ${fmt(balance)} BOLD, less than the ${fmt(effective)} BOLD to repay.`;
    }
  }
  const plan = await buildPlan(client, `Repay BOLD on ${b} Trove ${id}`, who, pin.blockNumber,
    [{ kind: "bo.repayBold", label: `Repay ${fmt(effective)} BOLD on Trove ${id}`, to: bo, args: [id, amt], display: [id.toString(), amt.toString()] }],
    [`Repay ${fmt(effective)} BOLD of debt on Trove ${id} on the ${b} branch. No separate approval is needed.`, ...(impact ? [`Debt ${fmt(impact.debtBefore)} -> ${fmt(impact.debtAfter)} BOLD.`, ratioLine(impact)] : []), `BOLD in wallet: ${fmt(balance)}.`], pre, {}, impact);
  return { data: plan, provenance: provenanceFor(pin, [bo, bold]), warnings };
}

/** Unsigned plan: change a Trove's annual interest rate (`adjustTroveInterestRate`), with sorted-list hints and a predicted upfront fee. */
export async function planTroveChangeRate(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, newRate: bigint | string, options: PlanOptions & { maxUpfrontFee?: bigint | string } = {}): Promise<ReadResult<TransactionPlan>> {
  const rate = parseUint(newRate, "newRate");
  if (rate < MIN_ANNUAL_RATE || rate > MAX_ANNUAL_RATE) throw new LiquityAgentKitError("INVALID_INPUT", `newRate must be between ${pct(MIN_ANNUAL_RATE)} and ${pct(MAX_ANNUAL_RATE)} (1e18 = 100%).`);
  const { b, who, id, pin, h, del, bo } = await troveStart(client, branch, owner, troveId, options);
  const hints = getAddress(LIQUITY_V2_MAINNET.shared.hintHelpers.address), sorted = getAddress(getBranchDeployment(b).contracts.sortedTroves);
  const delegateAccount = del && del.del.account.toLowerCase() !== "0x0000000000000000000000000000000000000000" ? getAddress(del.del.account) : null;
  let pre = troveBlocker(h, who, b, id, { requireOwner: true, allowed: delegateAccount });
  if (h && !pre && delegateAccount === who && getAddress(h.trove.owner) !== who && del && (rate < del.del.minInterestRate || rate > del.del.maxInterestRate)) pre = `As the rate delegate this wallet may only set rates between ${pct(del.del.minInterestRate)} and ${pct(del.del.maxInterestRate)}.`;
  if (h && !pre && h.trove.interestBatchManager !== "0x0000000000000000000000000000000000000000") pre = "This Trove is in an interest batch; its rate is set by the batch manager.";
  if (h && !pre && h.trove.annualInterestRate === rate) pre = "The Trove already has this interest rate.";
  const { collateralIndex } = await resolveCollateralIndex(client, pin, b);
  let upper = 0n, lower = 0n, fee = 0n;
  if (h && !pre) {
    const [approx] = await read("a sorted-list hint", () => client.readContract({ address: hints, abi: hintHelpersReadAbi, functionName: "getApproxHint", args: [collateralIndex, rate, HINT_TRIALS, pin.blockNumber], blockNumber: pin.blockNumber }));
    [upper, lower] = await read("the insert position", () => client.readContract({ address: sorted, abi: sortedTrovesReadAbi, functionName: "findInsertPosition", args: [rate, approx, approx], blockNumber: pin.blockNumber })) as [bigint, bigint];
    fee = await read("the upfront fee prediction", () => client.readContract({ address: hints, abi: hintHelpersReadAbi, functionName: "predictAdjustInterestRateUpfrontFee", args: [collateralIndex, id, rate], blockNumber: pin.blockNumber }));
  }
  const cap = feeCapFor(fee, options.maxUpfrontFee);
  const plan = await buildPlan(client, `Change the interest rate of ${b} Trove ${id}`, who, pin.blockNumber,
    [{ kind: "bo.adjustTroveInterestRate", label: `Set Trove ${id} to ${pct(rate)} a year`, to: bo, args: [id, rate, upper, lower, cap], display: [id.toString(), rate.toString(), upper.toString(), lower.toString(), cap.toString()] }],
    [`Change Trove ${id}'s annual interest rate from ${h ? pct(h.trove.annualInterestRate) : "n/a"} to ${pct(rate)}.`, `Upfront fee about ${fmt(fee)} BOLD. A fee applies when the rate was last changed within the past 7 days; otherwise it is zero. The call fails if the fee would exceed ${fmt(cap)} BOLD.`,
      "A lower rate costs less interest but puts the Trove earlier in the redemption queue, where it is redeemed first."], pre, {}, h ? impactOf(h, h.trove.collateral, h.trove.debt) : null);
  return { data: plan, provenance: provenanceFor(pin, [bo, hints, sorted]), warnings: [NOTICE, "Sorted-list hints only save gas; they are computed at the pinned block and may be slightly stale when you sign."] };
}

/** Unsigned plan: close a Trove (`closeTrove`): repays the entire debt, returns all collateral and the gas compensation. Also works on zombie Troves. */
export async function planTroveClose(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const { b, who, id, pin, h, d, bo } = await troveStart(client, branch, owner, troveId, options);
  const bold = getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address);
  const balance = await read("BOLD balance", () => client.readContract({ address: bold, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: pin.blockNumber }));
  let pre = troveBlocker(h, who, b, id, { requireOwner: true, allowZombie: true });
  if (h && !pre && balance < h.trove.debt) pre = `Closing repays the entire debt: ${fmt(h.trove.debt)} BOLD (interest keeps accruing, so hold a small buffer). The wallet holds ${fmt(balance)} BOLD.`;
  const impact = h ? impactOf(h, 0n, 0n) : null;
  const plan = await buildPlan(client, `Close ${b} Trove ${id}`, who, pin.blockNumber,
    [{ kind: "bo.closeTrove", label: `Close Trove ${id}`, to: bo, args: [id], display: [id.toString()] }],
    h ? [`Close Trove ${id} on the ${b} branch: repay ${fmt(h.trove.debt)} BOLD and receive ${fmt(h.trove.collateral)} ${d.collateralSymbol} plus the 0.0375 WETH gas compensation.`, h.trove.status === "zombie" ? "This is a zombie Trove (fully or partly redeemed); closing it returns whatever collateral remains." : "Closing is final: the Trove NFT is burned.", `BOLD in wallet: ${fmt(balance)}.`]
      : [`Close Trove ${id} on the ${b} branch.`], pre, {}, impact);
  return { data: plan, provenance: provenanceFor(pin, [bo, bold]), warnings: [NOTICE, "Closing is rejected if it would push the branch's total collateral ratio below the critical ratio."] };
}

const GAS_COMPENSATION = 37_500_000_000_000_000n; // 0.0375 WETH, Constants.sol ETH_GAS_COMPENSATION (pulled as ERC-20 WETH on every branch)
const OWNER_INDEX_SEARCH = 20n;
export interface OpenTroveInput { collateral: bigint | string; debt: bigint | string; annualInterestRate: bigint | string; ownerIndex?: bigint | string; maxUpfrontFee?: bigint | string }

/** The ID the contract will give a Trove that `owner` opens (and owns) with `ownerIndex`: keccak256(abi.encode(msg.sender, owner, index)). */
export const predictTroveId = (owner: Address, ownerIndex: bigint): bigint => BigInt(keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], [owner, owner, ownerIndex])));

/**
 * Unsigned plan: open a new Trove (`openTrove`) owned by `owner`, with no managers or receiver. Pulls the collateral and the
 * 0.0375 WETH gas compensation (always ERC-20 WETH), so up to two exact-amount approvals come first. Mints `debt` BOLD to the owner.
 */
export async function planTroveOpen(client: PublicClient, branch: BranchId, owner: Address, input: OpenTroveInput, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const b = parseBranchId(branch), who = parseAddress(owner, "owner");
  const coll = parseAmount(input.collateral, "collateral"), debt = parseAmount(input.debt, "debt"), rate = parseUint(input.annualInterestRate, "annualInterestRate");
  if (rate < MIN_ANNUAL_RATE || rate > MAX_ANNUAL_RATE) throw new LiquityAgentKitError("INVALID_INPUT", `annualInterestRate must be between ${pct(MIN_ANNUAL_RATE)} and ${pct(MAX_ANNUAL_RATE)} (1e18 = 100%).`);
  const wantedIndex = input.ownerIndex === undefined ? null : parseUint(input.ownerIndex, "ownerIndex");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const d = getBranchDeployment(b), bo = getAddress(d.contracts.borrowerOperations), tm = getAddress(d.contracts.troveManager), sorted = getAddress(d.contracts.sortedTroves);
  const hints = getAddress(LIQUITY_V2_MAINNET.shared.hintHelpers.address), wethToken = getAddress(getBranchDeployment("WETH").collateralToken), collToken = getAddress(d.collateralToken);
  const isWethBranch = b === "WETH";
  const [params, price, { collateralIndex }] = await Promise.all([getBranchParameters(client, b, { blockNumber: pin.blockNumber }), getBranchPrice(client, b, { blockNumber: pin.blockNumber }), resolveCollateralIndex(client, pin, b)]);
  // Pick the owner index: the one asked for, else the first unused of the first 20 (the ID is a hash, so "unused" is checked on-chain).
  const statusOf = (i: bigint) => read("the Trove status", () => client.readContract({ address: tm, abi: troveManagerReadAbi, functionName: "getTroveStatus", args: [predictTroveId(who, i)], blockNumber: pin.blockNumber })) as Promise<number>;
  let index = wantedIndex ?? 0n, pre: string | null = null;
  if (wantedIndex === null) { while (index < OWNER_INDEX_SEARCH && (await statusOf(index)) !== 0) index++; if (index >= OWNER_INDEX_SEARCH) pre = `This wallet already has ${OWNER_INDEX_SEARCH} Troves from the first indexes on this branch; pass an explicit ownerIndex.`; }
  else if ((await statusOf(index)) !== 0) pre = `ownerIndex ${index} is already used by a Trove for this wallet; choose another.`;
  const id = predictTroveId(who, index);
  const [collBalance, collAllowance, wethBalance, wethAllowance, fee, approx] = await Promise.all([
    read(`${d.collateralSymbol} balance`, () => client.readContract({ address: collToken, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: pin.blockNumber })),
    read(`${d.collateralSymbol} allowance`, () => client.readContract({ address: collToken, abi: erc20AllowanceAbi, functionName: "allowance", args: [who, bo], blockNumber: pin.blockNumber })),
    read("WETH balance", () => client.readContract({ address: wethToken, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: pin.blockNumber })),
    read("WETH allowance", () => client.readContract({ address: wethToken, abi: erc20AllowanceAbi, functionName: "allowance", args: [who, bo], blockNumber: pin.blockNumber })),
    read("the upfront fee prediction", () => client.readContract({ address: hints, abi: hintHelpersReadAbi, functionName: "predictOpenTroveUpfrontFee", args: [collateralIndex, debt, rate], blockNumber: pin.blockNumber })) as Promise<bigint>,
    read("a sorted-list hint", () => client.readContract({ address: hints, abi: hintHelpersReadAbi, functionName: "getApproxHint", args: [collateralIndex, rate, HINT_TRIALS, 0n], blockNumber: pin.blockNumber })) as Promise<readonly [bigint, bigint, bigint]>]);
  const [upper, lower] = await read("the insert position", () => client.readContract({ address: sorted, abi: sortedTrovesReadAbi, functionName: "findInsertPosition", args: [rate, approx[0], approx[0]], blockNumber: pin.blockNumber })) as readonly [bigint, bigint];
  const cap = feeCapFor(fee, input.maxUpfrontFee), entireDebt = debt + fee, px = price.data.price;
  const ratioAfter = collateralRatio(coll, px, entireDebt), mcr = params.data.mcr, ccr = params.data.ccr;
  const newTcr = collateralRatio(params.data.totalCollateral + coll, px, params.data.totalDebt + entireDebt);
  const impact: PlanImpact = { collateralBefore: 0n, collateralAfter: coll, debtBefore: 0n, debtAfter: entireDebt, collateralRatioBefore: null, collateralRatioAfter: ratioAfter,
    liquidationPriceBefore: null, liquidationPriceAfter: liquidationPrice(entireDebt, mcr, coll), minimumCollateralRatio: mcr, price: px };
  // Collateral and gas compensation are separate ERC-20 pulls; on the WETH branch both are WETH, so one approval covers the sum.
  const needColl = isWethBranch ? coll + GAS_COMPENSATION : coll;
  const approvals: StepSpec[] = [];
  if (collAllowance < needColl) approvals.push({ kind: "collateral.approve", label: `Approve exactly ${fmt(needColl)} ${d.collateralSymbol} to the ${b} BorrowerOperations`, to: collToken, args: [bo, needColl], display: [bo, needColl.toString()] });
  if (!isWethBranch && wethAllowance < GAS_COMPENSATION) approvals.push({ kind: "collateral.approve", label: `Approve exactly ${fmt(GAS_COMPENSATION)} WETH (gas compensation) to the ${b} BorrowerOperations`, to: wethToken, args: [bo, GAS_COMPENSATION], display: [bo, GAS_COMPENSATION.toString()] });
  if (!pre) {
    if (params.data.isShutdown) pre = `The ${b} branch is shut down; no new Troves can be opened.`;
    else if (entireDebt < MIN_DEBT) pre = `Debt plus the upfront fee is ${fmt(entireDebt)} BOLD, below the ${fmt(MIN_DEBT)} BOLD minimum.`;
    else if (ratioAfter !== null && ratioAfter < mcr) pre = `The new Trove would start at ${pct(ratioAfter)}, below the ${pct(mcr)} minimum, so the contract rejects it.`;
    else if (newTcr !== null && newTcr < ccr) pre = `Opening this would push the branch's total collateral ratio to about ${pct(newTcr)}, below the ${pct(ccr)} critical threshold, so the contract rejects it.`;
    else if (collBalance < (isWethBranch ? needColl : coll)) pre = `The wallet holds ${fmt(collBalance)} ${d.collateralSymbol}, less than the ${fmt(isWethBranch ? needColl : coll)} needed${isWethBranch ? " (collateral plus 0.0375 gas compensation)" : ""}.`;
    else if (!isWethBranch && wethBalance < GAS_COMPENSATION) pre = `The wallet holds ${fmt(wethBalance)} WETH, less than the 0.0375 WETH gas compensation every Trove needs (as ERC-20 WETH, not raw ETH).`;
  }
  const openSpec: StepSpec = { kind: "bo.openTrove", label: `Open ${b} Trove ${id}: ${fmt(coll)} ${d.collateralSymbol}, borrow ${fmt(debt)} BOLD at ${pct(rate)}`, to: bo,
    args: [who, index, coll, debt, upper, lower, rate, cap, ZERO, ZERO, ZERO], display: [who, index.toString(), coll.toString(), debt.toString(), upper.toString(), lower.toString(), rate.toString(), cap.toString(), ZERO, ZERO, ZERO],
    ...(approvals.length ? { blockedBy: APPROVAL_FIRST_ALL } : {}) };
  const summary = [`Open a new Trove on the ${b} branch owned by ${who}: deposit ${fmt(coll)} ${d.collateralSymbol}, borrow ${fmt(debt)} BOLD at ${pct(rate)} a year. The Trove ID will be ${id} (owner index ${index}).${COLLATERAL_NOTE(d.collateralSymbol)}`,
    `Costs: upfront fee about ${fmt(fee)} BOLD (added to the debt, capped at ${fmt(cap)}) and 0.0375 WETH gas compensation (ERC-20 WETH, refunded when the Trove closes). Total debt at the start: ${fmt(entireDebt)} BOLD.`,
    approvals.length ? `${approvals.length === 2 ? "Three transactions" : "Two transactions"}: ${approvals.length === 2 ? "two exact-amount approvals, then the open." : "an exact-amount approval, then the open."}` : "Your existing allowances already cover this, so only the open transaction is needed.",
    ratioLine(impact), "No managers or receiver are set: only your wallet can manage this Trove. A low interest rate puts it early in the redemption queue."];
  const plan = await buildPlan(client, `Open a ${b} Trove`, who, pin.blockNumber, [...approvals, openSpec], summary, pre, { owner: who }, impact);
  return { data: plan, provenance: provenanceFor(pin, [bo, hints, sorted, collToken, wethToken]), warnings: [NOTICE, "Sorted-list hints only save gas and may be slightly stale when you sign.", "The branch total-ratio check is an estimate from on-chain totals; the contract's own check decides."] };
}
const ZERO = "0x0000000000000000000000000000000000000000";
const APPROVAL_FIRST_ALL = "Not simulated: it needs the approval step(s) before it to be mined first. Re-run this plan after they confirm to simulate the open.";

const isZero = (a: string) => a.toLowerCase() === ZERO;
const noContract = (who: string, a: Address) => {
  const bad = new Set<string>([...BRANCH_IDS.flatMap((b) => Object.values(getBranchDeployment(b).contracts)), ...Object.values(LIQUITY_V2_MAINNET.shared).map((c) => (c as { address: string }).address)].map((x) => x.toLowerCase()));
  if (bad.has(a.toLowerCase())) throw new LiquityAgentKitError("INVALID_INPUT", `${who} must be a wallet you control, not a Liquity protocol contract.`);
};
const ownerOnly = (h: TroveHealthData | null, who: Address, b: BranchId, id: bigint) => !h ? `Trove ${id} is not an open Trove on the ${b} branch at this block.` : getAddress(h.trove.owner) !== who ? `Only the Trove's owner (${h.trove.owner}) can change its helpers.` : null;

/** Unsigned plan: set who may add collateral / repay (`setAddManager`). Owner only. A zero address lifts the restriction so anyone may top up again. */
export async function planTroveSetAddManager(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, manager: Address, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const mgr = parseAddress(manager, "manager");
  if (!isZero(mgr)) noContract("manager", mgr);
  const { b, who, id, pin, h, bo } = await troveStart(client, branch, owner, troveId, options);
  const pre = ownerOnly(h, who, b, id);
  const summary = [isZero(mgr) ? `Remove the add-manager restriction on Trove ${id}: ANY address may add collateral or repay again.` : `Only ${mgr}, you and any remove manager will be able to add collateral to or repay Trove ${id}. Everyone else is blocked, including people who would otherwise top it up for you.`,
    "An add manager can only give money to the Trove (add collateral, repay with its own BOLD). It cannot withdraw, borrow, close or change the rate."];
  const plan = await buildPlan(client, `Set the add manager of ${b} Trove ${id}`, who, pin.blockNumber, [{ kind: "bo.setAddManager", label: isZero(mgr) ? "Allow anyone to add collateral or repay" : `Allow ${mgr} to add collateral or repay`, to: bo, args: [id, mgr], display: [id.toString(), mgr] }], summary, pre, { owner: who });
  return { data: plan, provenance: provenanceFor(pin, [bo]), warnings: [NOTICE] };
}

/**
 * Unsigned plan: set a remove manager (`setRemoveManagerWithReceiver`). Owner only; the receiver is always the owner, so the helper's
 * withdrawals come back to you. A remove manager can withdraw collateral, borrow BOLD and close the Trove: grant it with care.
 */
export async function planTroveSetRemoveManager(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, manager: Address, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const mgr = parseAddress(manager, "manager");
  if (!isZero(mgr)) noContract("manager", mgr);
  const { b, who, id, pin, h, bo } = await troveStart(client, branch, owner, troveId, options);
  const pre = ownerOnly(h, who, b, id);
  const revoke = isZero(mgr);
  const summary = revoke ? [`Remove the remove manager of Trove ${id}: only you can withdraw, borrow or close it.`]
    : [`Allow ${mgr} to withdraw collateral, borrow BOLD and CLOSE Trove ${id}. Whatever it withdraws is sent to YOU (${who}), never to the helper.`,
      "It can still borrow up to the branch minimum ratio, which pays upfront fees and can leave the Trove close to liquidation. It also gains add-manager rights. Revoke any time with the revoke plan."];
  const plan = await buildPlan(client, `Set the remove manager of ${b} Trove ${id}`, who, pin.blockNumber, [{ kind: "bo.setRemoveManagerWithReceiver", label: revoke ? "Remove the remove manager" : `Allow ${mgr} to withdraw/borrow/close, funds to you`, to: bo, args: [id, mgr, revoke ? ZERO : who], display: [id.toString(), mgr, revoke ? ZERO : who] }], summary, pre, { owner: who });
  return { data: plan, provenance: provenanceFor(pin, [bo]), warnings: [NOTICE] };
}

/** Unsigned plan: let a helper change the interest rate within a range (`setInterestIndividualDelegate`). Owner only; not for Troves in an interest batch. */
export async function planTroveSetRateDelegate(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, delegate: Address, range: { minRate: bigint | string; maxRate: bigint | string; minChangePeriodSeconds: bigint | string }, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const dlg = parseAddress(delegate, "delegate");
  if (isZero(dlg)) throw new LiquityAgentKitError("INVALID_INPUT", "delegate must not be the zero address; use the revoke plan to remove a delegate.");
  noContract("delegate", dlg);
  const lo = parseUint(range.minRate, "minRate"), hi = parseUint(range.maxRate, "maxRate"), period = parseUint(range.minChangePeriodSeconds, "minChangePeriodSeconds");
  if (lo < MIN_ANNUAL_RATE || hi > MAX_ANNUAL_RATE || lo > hi) throw new LiquityAgentKitError("INVALID_INPUT", `minRate and maxRate must satisfy ${pct(MIN_ANNUAL_RATE)} <= minRate <= maxRate <= ${pct(MAX_ANNUAL_RATE)} (1e18 = 100%).`);
  if (hi >= 1n << 128n || period >= 1n << 64n) throw new LiquityAgentKitError("INVALID_INPUT", "A rate or period is out of range.");
  const { b, who, id, pin, h, del, bo } = await troveStart(client, branch, owner, troveId, options);
  const params = await getBranchParameters(client, b, { blockNumber: pin.blockNumber });
  let pre = ownerOnly(h, who, b, id);
  if (!pre && h && h.trove.status !== "active") pre = `The Trove's status is "${h.trove.status}"; a rate delegate can only be set on an active Trove.`;
  if (!pre && params.data.isShutdown) pre = `The ${b} branch is shut down.`;
  if (!pre && del?.batch) pre = "This Trove is in an interest batch, whose manager controls its rate. Leaving the batch is not planned by this kit.";
  const summary = [`Allow ${dlg} to change Trove ${id}'s annual interest rate, but only between ${pct(lo)} and ${pct(hi)} and at most once every ${period} seconds.`,
    "A rate delegate cannot withdraw, borrow, add or close. It can still cost you: changing the rate can trigger an upfront fee, and a low rate puts the Trove early in the redemption queue. Revoke any time with the revoke plan."];
  const plan = await buildPlan(client, `Set the rate delegate of ${b} Trove ${id}`, who, pin.blockNumber, [{ kind: "bo.setInterestIndividualDelegate", label: `Allow ${dlg} to set the rate between ${pct(lo)} and ${pct(hi)}`, to: bo, args: [id, dlg, lo, hi, 0n, 0n, 0n, 0n, period], display: [id.toString(), dlg, lo.toString(), hi.toString(), "0", "0", "0", "0", period.toString()] }], summary, pre, { owner: who });
  return { data: plan, provenance: provenanceFor(pin, [bo]), warnings: [NOTICE] };
}

/** Unsigned plan: revoke every helper on a Trove (remove manager, rate delegate, add manager) in one go. Owner only; only the settings that are currently set get a step. */
export async function planTroveRevokeHelpers(client: PublicClient, branch: BranchId, owner: Address, troveId: bigint | string, options: PlanOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const { b, who, id, pin, h, del, bo } = await troveStart(client, branch, owner, troveId, options);
  let pre = ownerOnly(h, who, b, id);
  const specs: StepSpec[] = [];
  if (del && !pre) {
    if (del.rm.manager) specs.push({ kind: "bo.setRemoveManagerWithReceiver", label: `Remove the remove manager ${del.rm.manager}`, to: bo, args: [id, ZERO, ZERO], display: [id.toString(), ZERO, ZERO] });
    if (!isZero(del.del.account)) specs.push({ kind: "bo.removeInterestIndividualDelegate", label: `Remove the rate delegate ${del.del.account}`, to: bo, args: [id], display: [id.toString()] });
    if (del.add) specs.push({ kind: "bo.setAddManager", label: `Lift the add-manager restriction (${del.add})`, to: bo, args: [id, ZERO], display: [id.toString(), ZERO] });
    if (!specs.length) pre = "No helper is set on this Trove, so there is nothing to revoke.";
  }
  const plan = await buildPlan(client, `Revoke the helpers of ${b} Trove ${id}`, who, pin.blockNumber, specs, [`Remove every helper from Trove ${id}: ${specs.map((x) => x.label).join("; ") || "none set"}.`, "Afterwards only you can withdraw, borrow, close or change the rate; anyone may add collateral or repay again."], pre, { owner: who });
  return { data: plan, provenance: provenanceFor(pin, [bo]), warnings: [NOTICE] };
}

const MIN_REDEMPTION_FEE = 5n * 10n ** 15n; // 0.5%, REDEMPTION_FEE_FLOOR in Constants.sol
const WAD_ONE = 10n ** 18n;
export interface RedeemOptions extends PlanOptions { maxFee?: bigint | string; maxIterationsPerCollateral?: bigint | string }

/**
 * Unsigned plan: redeem BOLD for collateral through the protocol (`CollateralRegistry.redeemCollateral`). It burns the owner's BOLD and
 * returns collateral from the lowest-interest-rate Troves of every redeemable branch, split by each branch's unbacked debt. The
 * per-branch split, the fee and the collateral received are estimates; the contract decides the real result.
 */
export async function planRedeemBold(client: PublicClient, owner: Address, amount: bigint | string, options: RedeemOptions = {}): Promise<ReadResult<TransactionPlan>> {
  const who = parseAddress(owner, "owner"), amt = parseAmount(amount, "amount");
  const iterations = options.maxIterationsPerCollateral === undefined ? 10n : parseUint(options.maxIterationsPerCollateral, "maxIterationsPerCollateral");
  if (iterations < 1n || iterations > 50n) throw new LiquityAgentKitError("INVALID_INPUT", "maxIterationsPerCollateral must be between 1 and 50.");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const registry = getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address), bold = getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address);
  const warnings = [NOTICE];
  const ro = { blockNumber: pin.blockNumber };
  const [balance, branches] = await Promise.all([
    read("BOLD balance", () => client.readContract({ address: bold, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: pin.blockNumber })),
    Promise.all(BRANCH_IDS.map(async (b) => {
      try {
        const [p, px, sp] = await Promise.all([getBranchParameters(client, b, ro), getBranchPrice(client, b, ro), getStabilityPoolState(client, b, ro)]);
        const price = px.data.price, tcr = collateralRatio(p.data.totalCollateral, price, p.data.totalDebt);
        const redeemable = !p.data.isShutdown && (tcr === null || tcr >= p.data.scr);
        const unbacked = p.data.totalDebt > sp.data.totalBoldDeposits ? p.data.totalDebt - sp.data.totalBoldDeposits : 0n;
        return { branch: b, price, redeemable, unbacked, debt: p.data.totalDebt, symbol: getBranchDeployment(b).collateralSymbol };
      } catch (e) {
        warnings.push(`Could not read the ${b} branch (${reasonOf(e)}); it is left out of the estimate.`);
        return null;
      }
    }))]);
  const live = branches.filter((x): x is NonNullable<typeof x> => x !== null && x.redeemable);
  let totalUnbacked = live.reduce((s, x) => s + x.unbacked, 0n);
  // When nothing is unbacked the contract splits by branch size; mirror that for the estimate.
  const weights = totalUnbacked === 0n ? live.map((x) => ({ ...x, unbacked: x.debt })) : live;
  const totalWeight = weights.reduce((s, x) => s + x.unbacked, 0n);
  let effective = amt;
  if (totalUnbacked > 0n && amt > totalUnbacked) {
    effective = totalUnbacked;
    warnings.push(`Only ${fmt(totalUnbacked)} BOLD can be redeemed in one go (the protocol's total unbacked amount), so ${fmt(amt - totalUnbacked)} BOLD would stay in your wallet. Run a second redemption for the rest.`);
  }
  let rate = 0n, feeBold = 0n, pre: string | null = null;
  if (!live.length || totalWeight === 0n) pre = "No branch can be redeemed from right now (shut down, below the shutdown threshold, or unreadable).";
  else {
    [rate, feeBold] = await Promise.all([
      read("the redemption rate", () => client.readContract({ address: registry, abi: collateralRegistryReadAbi, functionName: "getRedemptionRateForRedeemedAmount", args: [effective], blockNumber: pin.blockNumber })) as Promise<bigint>,
      read("the redemption fee", () => client.readContract({ address: registry, abi: collateralRegistryReadAbi, functionName: "getEffectiveRedemptionFeeInBold", args: [effective], blockNumber: pin.blockNumber })) as Promise<bigint>]);
  }
  const maxFee = options.maxFee === undefined ? (() => { const c = rate + rate / 10n; return c < MIN_REDEMPTION_FEE ? MIN_REDEMPTION_FEE : c > WAD_ONE ? WAD_ONE : c; })() : parseUint(options.maxFee, "maxFee");
  if (maxFee < MIN_REDEMPTION_FEE || maxFee > WAD_ONE) throw new LiquityAgentKitError("INVALID_INPUT", "maxFee must be between 0.5% and 100% (1e18 = 100%).");
  if (!pre && balance < amt) pre = `The wallet holds ${fmt(balance)} BOLD, less than the ${fmt(amt)} BOLD to redeem.`;
  if (!pre && rate > maxFee) pre = `The current redemption fee for this amount is about ${pct(rate)}, above your cap of ${pct(maxFee)}; the contract would reject it.`;
  const split = weights.map((x) => {
    const share = totalWeight === 0n ? 0n : (effective * x.unbacked) / totalWeight;
    const drawn = x.price === 0n ? 0n : (share * WAD_ONE) / x.price, received = drawn - (drawn * rate) / WAD_ONE;
    return { ...x, share, received };
  }).filter((x) => x.share > 0n);
  const usdTotal = split.reduce((s, x) => s + (x.received * x.price) / WAD_ONE, 0n);
  const plan = await buildPlan(client, "Redeem BOLD for collateral", who, pin.blockNumber,
    [{ kind: "registry.redeemCollateral", label: `Redeem ${fmt(amt)} BOLD for collateral (fee cap ${pct(maxFee)}, up to ${iterations} Troves per branch)`, to: registry, args: [amt, iterations, maxFee], display: [amt.toString(), iterations.toString(), maxFee.toString()] }],
    [`Swap ${fmt(effective)} BOLD for collateral at face value ($1 of collateral per BOLD, before the fee). The protocol takes it from the lowest-interest-rate Troves.`,
      `Estimated fee: about ${pct(rate)} (${fmt(feeBold)} BOLD worth). Your cap: ${pct(maxFee)}; the contract rejects the redemption if the fee would be higher.`,
      split.length ? `Estimated result, split across branches by unbacked debt: ${split.map((x) => `${fmt(x.received)} ${x.symbol} (from ${fmt(x.share)} BOLD)`).join("; ")}. About $${fmt(usdTotal)} of collateral at oracle prices.` : "No collateral estimate is available.",
      `BOLD in wallet: ${fmt(balance)}. No approval is needed: the redemption burns your BOLD directly.`], pre, {});
  warnings.push("The split, fee and amounts received are estimates: other redemptions or price moves before your transaction is mined change them. The contract's own checks decide.",
    `At most ${iterations} Troves are drawn per branch. If that is not enough to cover the amount, the rest of your BOLD is simply not redeemed and stays in your wallet.`,
    "Redemption pays face value: $1 of collateral per BOLD minus the fee. If BOLD trades above $1 on the market, selling it may give more; below $1 this is usually the better route. Use liquity_analyze_bold_routes to compare the market price with this route after fees and gas.",
    "Redemptions are taken from the lowest-interest-rate Troves, which lose that collateral and debt (they are not liquidated). That is how the protocol holds BOLD at its peg.");
  return { data: plan, provenance: provenanceFor(pin, [registry, bold]), warnings };
}
