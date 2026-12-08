import { getAddress, type Address } from "viem";
import { erc20Abi } from "../../src/abis/erc20.js";
import { delegationReadAbi } from "../../src/abis/delegation.js";
import { hintHelpersReadAbi, sortedTrovesReadAbi } from "../../src/abis/hints.js";
import { borrowerOperationsWriteAbi, erc20AllowanceAbi, erc20ApproveAbi, governanceWriteAbi, stabilityPoolWriteAbi } from "../../src/abis/write.js";
import { getBranchDeployment, LIQUITY_V2_MAINNET } from "../../src/evm/deployments.js";
import type { MockContract } from "./mock-chain.js";
import { addGovernance, E18, LQTY_TOKEN, mockProxyOf, type GovWorld, type World } from "./world.js";

export interface PlanWorld {
  gov: GovWorld;
  boldBalance: Map<string, bigint>;
  lqtyBalance: Map<string, bigint>;
  /** owner -> spender -> allowance, all lower-case. */
  allowance: Map<string, bigint>;
  calls: Array<{ fn: string; from: string | undefined }>;
  /** WETH (the WETH branch's collateral token) balances. */
  collBalance: Map<string, bigint>;
  /** Upfront fees the mock HintHelpers predicts, and the rate-change fee. */
  upfrontFee: bigint;
  rateFee: bigint;
  /** Upfront fee the mock HintHelpers predicts for opening a Trove. */
  openFee: bigint;
  /** Delegation settings per Trove ID, as BorrowerOperations stores them. Zero address = unset. */
  delegation: Map<bigint, { add: string; rm: string; receiver: string; delegate: { account: string; min: bigint; max: bigint; period: bigint }; batch: string }>;
}
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
export const delegationOf = (p: PlanWorld, id: bigint) => { let d = p.delegation.get(id); if (!d) { d = { add: ZERO_ADDR, rm: ZERO_ADDR, receiver: ZERO_ADDR, delegate: { account: ZERO_ADDR, min: 0n, max: 0n, period: 0n }, batch: ZERO_ADDR }; p.delegation.set(id, d); } return d; };
const key = (a: unknown) => String(a).toLowerCase();

/** Adds mock BOLD/LQTY balances plus WRITE behaviour (with the real contracts' revert conditions) to the SP and Governance mocks. */
export function addPlanWorld(w: World): PlanWorld {
  const gov = addGovernance(w);
  const p: PlanWorld = { gov, boldBalance: new Map(), lqtyBalance: new Map(), allowance: new Map(), calls: [], collBalance: new Map(), upfrontFee: 3n * E18, rateFee: 0n, openFee: 20n * E18, delegation: new Map() };
  const bold = getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address);
  w.chain.add(bold, { abi: erc20Abi as never, call(fn, [who]) {
    switch (fn) { case "symbol": return "BOLD"; case "decimals": return 18; case "totalSupply": return 26_000_000n * E18; default: return p.boldBalance.get(key(who)) ?? 0n; }
  } });
  w.chain.add(LQTY_TOKEN, { abi: [...erc20Abi, ...erc20AllowanceAbi, ...erc20ApproveAbi] as never, call(fn, args) {
    if (fn === "approve") return true;
    if (fn === "balanceOf") return p.lqtyBalance.get(key(args[0])) ?? 0n;
    if (fn === "allowance") return p.allowance.get(`${key(args[0])}:${key(args[1])}`) ?? 0n;
    throw new Error(`mock LQTY: ${fn}`);
  } });
  const spAddress = getAddress(getBranchDeployment("WETH").contracts.stabilityPool);
  const sp = w.chain.contracts.get(spAddress.toLowerCase())!;
  const revert = (why: string): never => { throw new Error(`execution reverted: ${why}`); };
  const spContract: MockContract = { abi: [...sp.abi, ...stabilityPoolWriteAbi] as never, call(fn, args, ctx) {
    if (fn !== "provideToSP" && fn !== "withdrawFromSP" && fn !== "claimAllCollGains") return sp.call(fn, args, ctx);
    p.calls.push({ fn, from: ctx?.from });
    const d = w.spDeposits.get(key(ctx?.from));
    if (fn === "provideToSP") { if ((p.boldBalance.get(key(ctx?.from)) ?? 0n) < (args[0] as bigint)) revert("ERC20InsufficientBalance"); return undefined; }
    if (fn === "withdrawFromSP") { if (!d || d.initial === 0n) revert("StabilityPool: User must have a non-zero deposit"); return undefined; }
    if (d && (d.initial > 0n || d.compounded > 0n)) revert("StabilityPool: User must have no deposit");
    if ((d?.stashed ?? 0n) === 0n) revert("StabilityPool: Amount must be non-zero");
    return undefined;
  } };
  w.chain.add(spAddress, spContract);
  const govAddress = getAddress(LIQUITY_V2_MAINNET.shared.governance.address);
  const g = w.chain.contracts.get(govAddress.toLowerCase())!;
  w.chain.add(govAddress, { abi: [...g.abi, ...governanceWriteAbi] as never, call(fn, args, ctx) {
    if (fn !== "depositLQTY" && fn !== "withdrawLQTY") return g.call(fn, args, ctx);
    p.calls.push({ fn, from: ctx?.from });
    const amount = args[0] as bigint, from = key(ctx?.from);
    if (fn === "depositLQTY") {
      if ((p.allowance.get(`${from}:${key(mockProxyOf(from))}`) ?? 0n) < amount) revert("ERC20InsufficientAllowance");
      if ((p.lqtyBalance.get(from) ?? 0n) < amount) revert("ERC20InsufficientBalance");
      return undefined;
    }
    const u = gov.users.get(from);
    if (!u || !u.deployed) revert("Governance: user-proxy-not-deployed");
    if (amount > u!.unallocated) revert("Governance: insufficient-unallocated-lqty");
    return undefined;
  } });
  addTrovePlanContracts(w, p);
  return p;
}

const MCR = 11n * E18 / 10n;
/** Mock WETH collateral token, HintHelpers, SortedTroves and BorrowerOperations write behaviour (with the real revert conditions) for the WETH branch. */
function addTrovePlanContracts(w: World, p: PlanWorld) {
  const d = getBranchDeployment("WETH");
  const weth = getAddress(d.collateralToken), boAddr = getAddress(d.contracts.borrowerOperations);
  const revert = (why: string): never => { throw new Error(`execution reverted: ${why}`); };
  w.chain.add(weth, { abi: [...erc20Abi, ...erc20AllowanceAbi, ...erc20ApproveAbi] as never, call(fn, args) {
    if (fn === "approve") return true;
    if (fn === "balanceOf") return p.collBalance.get(key(args[0])) ?? 0n;
    if (fn === "allowance") return p.allowance.get(`${key(args[0])}:${key(args[1])}`) ?? 0n;
    return ({ symbol: "WETH", decimals: 18 } as Record<string, unknown>)[fn];
  } });
  w.chain.add(getAddress(LIQUITY_V2_MAINNET.shared.hintHelpers.address), { abi: hintHelpersReadAbi as never, call(fn) {
    if (fn === "getApproxHint") return [777n, 0n, 1n];
    if (fn === "predictOpenTroveUpfrontFee") return p.openFee;
    if (fn === "predictAdjustTroveUpfrontFee") return p.upfrontFee;
    return p.rateFee;
  } });
  w.chain.add(getAddress(d.contracts.sortedTroves), { abi: sortedTrovesReadAbi as never, call() { return [111n, 222n]; } });
  const bo = w.chain.contracts.get(boAddr.toLowerCase())!;
  w.chain.add(boAddr, { abi: [...bo.abi, ...borrowerOperationsWriteAbi, ...delegationReadAbi] as never, call(fn, args, ctx) {
    if (fn === "addManagerOf") return delegationOf(p, args[0] as bigint).add;
    if (fn === "removeManagerReceiverOf") { const d = delegationOf(p, args[0] as bigint); return [d.rm, d.receiver]; }
    if (fn === "getInterestIndividualDelegateOf") { const d = delegationOf(p, args[0] as bigint).delegate; return { account: d.account, minInterestRate: d.min, maxInterestRate: d.max, minInterestRateChangePeriod: d.period }; }
    if (fn === "interestBatchManagerOf") return delegationOf(p, args[0] as bigint).batch;
    if (["setAddManager", "setRemoveManagerWithReceiver", "setInterestIndividualDelegate", "removeInterestIndividualDelegate"].includes(fn)) {
      p.calls.push({ fn, from: ctx?.from });
      const id0 = args[0] as bigint, t0 = w.troves.get(id0);
      if (!t0 || key(t0.owner) !== key(ctx?.from)) revert("NotBorrower");
      const d = delegationOf(p, id0);
      if (fn === "setAddManager") d.add = String(args[1]);
      else if (fn === "setRemoveManagerWithReceiver") { if (String(args[1]) === ZERO_ADDR && String(args[2]) !== ZERO_ADDR) revert("EmptyManager"); d.rm = String(args[1]); d.receiver = String(args[2]); }
      else if (fn === "setInterestIndividualDelegate") { if ((args[2] as bigint) > (args[3] as bigint)) revert("MinGeMax"); d.delegate = { account: String(args[1]), min: args[2] as bigint, max: args[3] as bigint, period: args[8] as bigint }; }
      else d.delegate = { account: ZERO_ADDR, min: 0n, max: 0n, period: 0n };
      return undefined;
    }
    if (!["openTrove", "addColl", "withdrawColl", "withdrawBold", "repayBold", "adjustTroveInterestRate", "closeTrove"].includes(fn)) return bo.call(fn, args, ctx);
    p.calls.push({ fn, from: ctx?.from });
    if (fn === "openTrove") {
      const [coll, debt, maxFee] = [args[2] as bigint, args[3] as bigint, args[7] as bigint];
      const from0 = key(ctx?.from), allowed = p.allowance.get(`${from0}:${key(boAddr)}`) ?? 0n, gas = 37_500_000_000_000_000n;
      if (maxFee < p.openFee) revert("UpfrontFeeTooHigh");
      if (debt + p.openFee < 2000n * E18) revert("DebtBelowMin");
      if ((coll * w.price) / (debt + p.openFee) < MCR) revert("ICR below MCR");
      if (allowed < coll + gas) revert("ERC20InsufficientAllowance");
      if ((p.collBalance.get(from0) ?? 0n) < coll + gas) revert("ERC20InsufficientBalance");
      return 1n;
    }
    const from = key(ctx?.from), id = args[0] as bigint, t = w.troves.get(id)!;
    if (!w.troves.has(id) || (t.status !== 1 && !(fn === "closeTrove" && t.status === 4))) revert("BorrowerOperations: Trove not active");
    const dl = delegationOf(p, id), isOwner = key(t.owner) === from, isRm = dl.rm !== ZERO_ADDR && key(dl.rm) === from;
    if ((fn === "addColl" || fn === "repayBold") && dl.add !== ZERO_ADDR && !isOwner && key(dl.add) !== from && !isRm) revert("NotOwnerNorAddManager");
    const icrOk = (coll: bigint, debt: bigint) => debt === 0n || (coll * w.price) / debt >= MCR;
    switch (fn) {
      case "addColl": {
        const amt = args[1] as bigint;
        if ((p.allowance.get(`${from}:${key(boAddr)}`) ?? 0n) < amt) revert("ERC20InsufficientAllowance");
        if ((p.collBalance.get(from) ?? 0n) < amt) revert("ERC20InsufficientBalance");
        return undefined;
      }
      case "withdrawColl": if (!isOwner && !isRm) revert("NotOwnerNorRemoveManager"); if (!icrOk(t.coll - (args[1] as bigint), t.debt)) revert("ICR below MCR"); return undefined;
      case "withdrawBold": if (!isOwner && !isRm) revert("NotOwnerNorRemoveManager"); if ((args[2] as bigint) < p.upfrontFee) revert("UpfrontFeeTooHigh"); if (!icrOk(t.coll, t.debt + (args[1] as bigint) + p.upfrontFee)) revert("ICR below MCR"); return undefined;
      case "repayBold": { const eff = t.debt > 2000n * E18 ? (args[1] as bigint) > t.debt - 2000n * E18 ? t.debt - 2000n * E18 : (args[1] as bigint) : 0n; if (eff === 0n) revert("ZeroAdjustment"); if ((p.boldBalance.get(from) ?? 0n) < eff) revert("ERC20InsufficientBalance"); return undefined; }
      case "adjustTroveInterestRate": { const isDel = dl.delegate.account !== ZERO_ADDR && key(dl.delegate.account) === from; if (!isOwner && !isDel) revert("NotOwnerNorInterestManager"); if (!isOwner && isDel && ((args[1] as bigint) < dl.delegate.min || (args[1] as bigint) > dl.delegate.max)) revert("InterestNotInRange"); } if ((args[4] as bigint) < p.rateFee) revert("UpfrontFeeTooHigh"); return undefined;
      default: if (!isOwner) revert("NotOwnerNorRemoveManager"); if ((p.boldBalance.get(from) ?? 0n) < t.debt) revert("ERC20InsufficientBalance"); return undefined;
    }
  } });
}
export const proxyOf = (who: Address) => mockProxyOf(who);
