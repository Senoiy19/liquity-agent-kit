/**
 * Route comparison for BOLD: what the same amount earns (or costs) in each place over a horizon, after gas, plus the cost of staying
 * put and whether the redemption route pays when BOLD trades under par. INFORMATION ONLY: the numbers rest on listed assumptions
 * (gas units are rough, prices move, yields change, pool depth and slippage are not modelled beyond the stated basis points).
 */
import { formatUnits, getAddress, type PublicClient } from "viem";
import { collateralRegistryReadAbi } from "../abis/multi-trove-getter.js";
import { BRANCH_IDS, type BranchId, type ReadResult } from "../core/types.js";
import { LiquityAgentKitError } from "../core/errors.js";
import { LIQUITY_V2_MAINNET } from "./deployments.js";
import { fetchBoldMarketPrice, type BoldMarketPrice, type MarketPriceOptions } from "./market-price.js";
import { parseUint } from "../core/branches.js";
import { pinBlock, provenanceFor } from "./pin.js";
import { getBranchPrice } from "./reads.js";
import { getYieldOverview, type YieldOverviewOptions } from "./yields.js";

/** Rough gas units. The real figure depends on the state at execution; these only size the cost. */
export const GAS_UNITS = { spDeposit: 250_000n, spWithdraw: 220_000n, outsideEnter: 300_000n, outsideExit: 250_000n, redeem: 700_000n, dexSwap: 180_000n } as const;
export type RouteFrom = "wallet" | BranchId;

export interface RouteOption {
  id: string; label: string; kind: "hold" | "stability-pool" | "outside-venue";
  branch?: BranchId; thirdParty: boolean;
  /** Annual yield in percent, null when none. */ aprPercent: number | null;
  /** Yield over the horizon in USD, before gas. */ grossUsd: number;
  /** Gas to get here from where the BOLD is now (0 for the current place). */ switchGasUsd: number;
  netUsd: number;
  /** Days of extra yield (versus staying) needed to pay the switch gas; null for the current place or when it never pays. */ breakevenDays: number | null;
  risks: string[]; /** True when the kit can prepare the transaction. */ actionable: boolean; tools: string[];
}
export interface PegRoute {
  status: "pays" | "does-not-pay" | "unknown";
  boldPriceUsd: number; redemptionFeePercent: number;
  /** Profit in USD for the whole amount after fee, gas and the stated slippage/exit costs. */ netUsd: number;
  /** The BOLD price at or below which the round trip breaks even, for this amount. */ breakevenPriceUsd: number;
  /** Smallest amount for which gas is covered at the current price, null if no size can cover it. */ minAmountBold: number | null;
  steps: string[];
}
export interface BoldRouteAnalysis {
  amountBold: number; from: RouteFrom; horizonDays: number;
  inputs: { ethPriceUsd: number; gasPriceGwei: number; boldMarketPriceUsd: number | null; redemptionFeePercent: number | null; slippageBps: number; exitCostBps: number };
  options: RouteOption[]; current: RouteOption; /** Highest net result of all options, including third-party venues the kit cannot act on. */ best: RouteOption; /** Highest net result among options the kit can prepare transactions for. */ bestActionable: RouteOption;
  /** What staying in the current place costs per day versus the best option, in USD (0 when current is best). */ opportunityCostUsdPerDay: number;
  /** Same, but against the best option the kit can act on (Stability Pools). */ opportunityCostActionableUsdPerDay: number;
  peg: PegRoute | null; assumptions: string[];
}
export interface RouteInputs {
  amountBold: number; from: RouteFrom; horizonDays: number; ethPriceUsd: number; gasPriceGwei: number;
  stabilityPools: Array<{ branch: BranchId; collateral: string; aprPercent: number | null }>;
  outside: Array<{ project: string; symbol: string; pool: string; aprPercent: number; rewardShare: number | null; tvlUsd: number | null }>;
  boldPriceUsd: number | null; redemptionFeePercent: number | null; slippageBps: number; exitCostBps: number;
}

const usd = (gas: bigint, gasPriceGwei: number, ethUsd: number) => (Number(gas) * gasPriceGwei * 1e-9) * ethUsd;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Pure and deterministic: every number in the answer follows from `i`. */
export function compareRoutes(i: RouteInputs): Omit<BoldRouteAnalysis, "inputs" | "assumptions"> {
  const g = (u: bigint) => usd(u, i.gasPriceGwei, i.ethPriceUsd), gross = (apr: number | null) => (apr === null ? 0 : i.amountBold * (apr / 100) * (i.horizonDays / 365));
  const exitCurrent = i.from === "wallet" ? 0 : g(GAS_UNITS.spWithdraw);
  const mk = (o: Omit<RouteOption, "grossUsd" | "switchGasUsd" | "netUsd" | "breakevenDays">, enterGas: bigint, isCurrent: boolean): RouteOption => {
    const grossUsd = gross(o.aprPercent), switchGasUsd = isCurrent ? 0 : exitCurrent + g(enterGas);
    return { ...o, grossUsd: r2(grossUsd), switchGasUsd: r2(switchGasUsd), netUsd: r2(grossUsd - switchGasUsd), breakevenDays: null };
  };
  const options: RouteOption[] = [mk({ id: "hold", label: "Keep BOLD in the wallet", kind: "hold", thirdParty: false, aprPercent: null, risks: ["Earns nothing. BOLD can drift from $1."], actionable: true, tools: [] }, 0n, i.from === "wallet")];
  for (const p of i.stabilityPools) options.push(mk({ id: `sp-${p.branch}`, label: `${p.collateral} Stability Pool`, kind: "stability-pool", branch: p.branch, thirdParty: false, aprPercent: p.aprPercent,
    risks: ["Liquidations shrink your BOLD in exchange for discounted collateral.", "Yield is an estimate and moves with borrower rates and pool size."], actionable: true, tools: ["liquity_plan_stability_pool_deposit"] }, GAS_UNITS.spDeposit, i.from === p.branch));
  for (const v of i.outside) options.push(mk({ id: `out-${v.pool}`, label: `${v.project} ${v.symbol}`, kind: "outside-venue", thirdParty: true, aprPercent: v.aprPercent,
    risks: ["Third-party contract, not reviewed by this kit.", ...(v.rewardShare !== null && v.rewardShare > 0.5 ? ["Mostly paid in reward tokens, which tend to fade."] : []), ...(/-/.test(v.symbol) ? ["Liquidity pool: price movement between the paired assets can cost you (impermanent loss), and a depeg hurts."] : [])], actionable: false, tools: [] }, GAS_UNITS.outsideEnter + (i.from === "wallet" ? 0n : 0n), false));
  const current = options.find((o) => (i.from === "wallet" ? o.id === "hold" : o.id === `sp-${i.from}`)) ?? options[0]!;
  const curGross = current.grossUsd;
  for (const o of options) if (o !== current) { const extraPerDay = (o.grossUsd - curGross) / i.horizonDays; o.breakevenDays = extraPerDay > 0 ? r2(o.switchGasUsd / extraPerDay) : null; }
  const sorted = [...options].sort((a, b) => b.netUsd - a.netUsd);
  const best = sorted[0]!;
  const bestActionable = sorted.find((o) => o.actionable) ?? current;
  const opportunityCostUsdPerDay = r2(Math.max(0, (best.grossUsd - current.grossUsd) / i.horizonDays));
  const opportunityCostActionableUsdPerDay = r2(Math.max(0, (bestActionable.grossUsd - current.grossUsd) / i.horizonDays));

  let peg: PegRoute | null = null;
  if (i.boldPriceUsd !== null && i.redemptionFeePercent !== null) {
    const f = i.redemptionFeePercent / 100, slip = i.slippageBps / 1e4, exit = i.exitCostBps / 1e4, A = i.amountBold, p = i.boldPriceUsd;
    const gasUsd = g(GAS_UNITS.redeem + GAS_UNITS.dexSwap * 2n), unitGain = (1 - f) * (1 - exit) - p * (1 + slip);
    const netUsd = A * unitGain - gasUsd, breakevenPriceUsd = ((1 - f) * (1 - exit) - (A > 0 ? gasUsd / A : 0)) / (1 + slip);
    peg = { status: netUsd > 0 ? "pays" : "does-not-pay", boldPriceUsd: p, redemptionFeePercent: i.redemptionFeePercent, netUsd: r2(netUsd), breakevenPriceUsd: Math.round(breakevenPriceUsd * 1e4) / 1e4, minAmountBold: unitGain > 0 ? Math.ceil(gasUsd / unitGain) : null,
      steps: [`Buy ${A} BOLD on the market at about $${p.toFixed(4)} (assuming ${i.slippageBps} bps slippage).`, `Redeem it through the protocol for $1 of collateral per BOLD minus a ${i.redemptionFeePercent.toFixed(2)}% fee.`, `Sell the collateral (assuming ${i.exitCostBps} bps in swap costs).`, `Gas for the redemption and two swaps: about $${r2(gasUsd)}.`] };
  }
  return { amountBold: i.amountBold, from: i.from, horizonDays: i.horizonDays, options: sorted, current, best, bestActionable, opportunityCostUsdPerDay, opportunityCostActionableUsdPerDay, peg };
}

export interface RouteAnalysisOptions extends YieldOverviewOptions {
  from?: RouteFrom; horizonDays?: number; slippageBps?: number; exitCostBps?: number; includeOutside?: boolean; price?: MarketPriceOptions;
}

/** Reads yields, gas, ETH price, BOLD's market price and the redemption fee, then compares the routes for `amountBold`. */
export async function analyzeBoldRoutes(client: PublicClient, amountBold: bigint | string, options: RouteAnalysisOptions = {}): Promise<ReadResult<BoldRouteAnalysis>> {
  const amount = parseUint(amountBold, "amount");
  if (amount === 0n) throw new LiquityAgentKitError("INVALID_INPUT", "amount must be greater than zero.");
  const horizon = options.horizonDays ?? 30;
  if (!Number.isFinite(horizon) || horizon < 1 || horizon > 365) throw new LiquityAgentKitError("INVALID_INPUT", "horizonDays must be between 1 and 365.");
  const from = options.from ?? "wallet";
  if (from !== "wallet" && !BRANCH_IDS.includes(from)) throw new LiquityAgentKitError("INVALID_INPUT", `from must be "wallet" or one of ${BRANCH_IDS.join(", ")}.`);
  const slip = options.slippageBps ?? 5, exit = options.exitCostBps ?? 10;
  if (![slip, exit].every((x) => Number.isFinite(x) && x >= 0 && x <= 5000)) throw new LiquityAgentKitError("INVALID_INPUT", "slippageBps and exitCostBps must be between 0 and 5000.");
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const warnings: string[] = [];
  const [ov, ethPrice, gasPrice, market] = await Promise.all([
    getYieldOverview(client, { blockNumber: pin.blockNumber, ...(options.maxTroves === undefined ? {} : { maxTroves: options.maxTroves }), ...(options.includeOutside === false ? { external: false as const } : options.external === undefined ? {} : { external: options.external }) }),
    getBranchPrice(client, "WETH", { blockNumber: pin.blockNumber }),
    client.getGasPrice(),
    fetchBoldMarketPrice(options.price).then((v) => v, (e: unknown) => { warnings.push(`BOLD's market price is unavailable (${(e as Error).message}), so the redemption route was not evaluated.`); return null as BoldMarketPrice | null; })
  ]);
  warnings.push(...ov.warnings);
  const amountNum = Number(formatUnits(amount, 18)), ethUsd = Number(formatUnits(ethPrice.data.price, 18)), gasGwei = Number(gasPrice) / 1e9;
  let feePct: number | null = null;
  if (market) {
    try {
      const rate = await client.readContract({ address: getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address), abi: collateralRegistryReadAbi, functionName: "getRedemptionRateForRedeemedAmount", args: [amount], blockNumber: pin.blockNumber }) as bigint;
      feePct = Number(formatUnits(rate, 16));
    } catch (e) { warnings.push(`The redemption fee could not be read (${(e as Error).message}), so the redemption route was not evaluated.`); }
  }
  if (market && Date.now() / 1000 - market.timestamp > 1800) warnings.push("BOLD's market price is more than 30 minutes old.");
  const r = compareRoutes({ amountBold: amountNum, from, horizonDays: horizon, ethPriceUsd: ethUsd, gasPriceGwei: gasGwei,
    stabilityPools: ov.data.stabilityPools.map((p) => ({ branch: p.branch, collateral: p.collateral, aprPercent: p.estimatedApr === null ? null : Number(formatUnits(p.estimatedApr, 16)) })),
    outside: (ov.data.external ?? []).filter((e) => e.apyPercent !== null && e.apyPercent > 0).map((e) => ({ project: e.project, symbol: e.symbol, pool: e.pool, aprPercent: e.apyPercent!, rewardShare: e.rewardShare, tvlUsd: e.tvlUsd })),
    boldPriceUsd: market?.priceUsd ?? null, redemptionFeePercent: feePct, slippageBps: slip, exitCostBps: exit });
  const assumptions = [
    `Amount: ${amountNum} BOLD, starting from ${from === "wallet" ? "the wallet" : `the ${from} Stability Pool`}, held for ${horizon} days at today's yields. Yields change; this is not a forecast.`,
    `Gas is priced at ${gasGwei.toFixed(2)} gwei and ETH at $${ethUsd.toFixed(0)}. Gas units are rough estimates (Stability Pool deposit ${GAS_UNITS.spDeposit}, withdraw ${GAS_UNITS.spWithdraw}, outside venue entry ${GAS_UNITS.outsideEnter}, redemption ${GAS_UNITS.redeem}, each swap ${GAS_UNITS.dexSwap}).`,
    "Only the cost of getting into each place is counted, not the cost of leaving it later.",
    "Outside venues are third-party data (DefiLlama): the kit cannot prepare transactions for them and has not reviewed them. Their gas cost is a generic guess.",
    `Redemption route: assumes ${slip} bps slippage buying BOLD and ${exit} bps swap cost selling the collateral. Pool depth is not modelled, so large sizes will do worse. Redemptions are capped by the protocol's unbacked BOLD and draw from the lowest-rate Troves. True arbitrage also depends on execution speed; this is a calculation, not a promise of profit.`
  ];
  return { data: { ...r, inputs: { ethPriceUsd: r2(ethUsd), gasPriceGwei: r2(gasGwei), boldMarketPriceUsd: market?.priceUsd ?? null, redemptionFeePercent: feePct === null ? null : r2(feePct), slippageBps: slip, exitCostBps: exit }, assumptions }, provenance: provenanceFor(pin, ov.provenance.contractAddresses), warnings };
}
