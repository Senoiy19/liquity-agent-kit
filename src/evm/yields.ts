/**
 * Yield overview and position advice. On-chain numbers come from the verified contracts; outside venues come from DefiLlama and
 * are labelled third-party. Everything is an ESTIMATE for information. Nothing here recommends a trade with certainty, and no plan
 * is ever built for a third-party venue.
 */
import { formatUnits, getAddress, type Address, type PublicClient } from "viem";
import { erc20Abi } from "../abis/erc20.js";
import { BRANCH_IDS, type BranchId, type ReadResult } from "../core/types.js";
import { getBranchDeployment, LIQUITY_V2_MAINNET } from "./deployments.js";
import { fetchExternalYieldsDetailed, type ExternalYield, type ExternalYieldOptions } from "./external-yields.js";
import { parseAddress, pinBlock, provenanceFor } from "./pin.js";
import { analyzeBranchInterestRates, getBranchParameters, getStabilityPoolDeposit, getStabilityPoolState, getTrove, getWalletTroves } from "./reads.js";

/** Share of Trove interest minted to Stability Pools (Liquity V2 SP_YIELD_SPLIT); the rest goes to incentivised-liquidity initiatives. */
export const SP_YIELD_SPLIT_PERCENT = 75n;

export interface StabilityPoolYield {
  branch: BranchId; collateral: string;
  /** BOLD deposited in the pool. */
  poolDeposits: bigint; branchDebt: bigint;
  /** Debt-weighted mean Trove rate over the scanned Troves, 1e18 = 100%. */
  meanRate: bigint | null; scannedTroves: bigint; scanComplete: boolean;
  /** Estimated annual yield on BOLD deposited, 1e18 = 100%. Interest only: excludes collateral gains from liquidations and rate changes. */
  estimatedApr: bigint | null;
}
export interface YieldOverview { stabilityPools: StabilityPoolYield[]; external: ExternalYield[] | null; notes: string[] }
export interface YieldOverviewOptions { blockNumber?: bigint; maxTroves?: number; external?: ExternalYieldOptions | false }

const pct = (r: bigint | null) => (r === null ? "n/a" : `${Number(formatUnits(r, 16)).toFixed(2)}%`);
const fmt = (v: bigint) => Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 2 });
const usd = (v: number | null) => (v === null ? "n/a" : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v).toLocaleString("en-US")}`);

/** Stability Pool yield per branch (on-chain) plus BOLD yields elsewhere (DefiLlama, if reachable). A branch that cannot be read is skipped with a warning. */
export async function getYieldOverview(client: PublicClient, options: YieldOverviewOptions = {}): Promise<ReadResult<YieldOverview>> {
  return (await overviewWithScans(client, options)).result;
}

type RateScan = Awaited<ReturnType<typeof analyzeBranchInterestRates>>["data"];
async function overviewWithScans(client: PublicClient, options: YieldOverviewOptions): Promise<{ result: ReadResult<YieldOverview>; scans: Map<BranchId, RateScan>; timings: Record<string, number> }> {
  const t0 = Date.now(), timings: Record<string, number> = {}, scans = new Map<BranchId, RateScan>();
  // Start the (large) outside download first so it runs while the chain is read.
  const extStart = Date.now();
  const extPromise = options.external === false ? null : fetchExternalYieldsDetailed({ softDeadlineMs: 20_000, ...(options.external ?? {}) }).then((r) => ({ r }), (e: unknown) => ({ e }));
  const pin = await pinBlock(client, options.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const ro = { blockNumber: pin.blockNumber }, warnings: string[] = [];
  const pools = (await Promise.all(BRANCH_IDS.map(async (b): Promise<StabilityPoolYield | null> => {
    try {
      const [sp, params, rates] = await Promise.all([getStabilityPoolState(client, b, ro), getBranchParameters(client, b, ro), analyzeBranchInterestRates(client, b, { ...ro, maxTroves: options.maxTroves ?? 3000 })]);
      const deposits = sp.data.totalBoldDeposits, mean = rates.data.debtWeightedMeanRate;
      scans.set(b, rates.data);
      if (!rates.data.complete) warnings.push(`${b}: only the first ${rates.data.scannedTroves} Troves (highest rates first) were scanned, so the ${b} yield estimate is biased upward.`);
      return { branch: b, collateral: getBranchDeployment(b).collateralSymbol, poolDeposits: deposits, branchDebt: params.data.totalDebt, meanRate: mean, scannedTroves: rates.data.scannedTroves, scanComplete: rates.data.complete,
        estimatedApr: mean === null || deposits === 0n ? null : (mean * params.data.totalDebt * SP_YIELD_SPLIT_PERCENT) / (deposits * 100n) };
    } catch (e) { warnings.push(`Could not read the ${b} branch: ${(e as Error).message}`); return null; }
  }))).filter((x): x is StabilityPoolYield => x !== null);
  timings.onChainMs = Date.now() - t0;
  let external: ExternalYield[] | null = null;
  if (extPromise) {
    const got = await extPromise;
    if ("r" in got) {
      external = got.r.data.slice(0, 25);
      if (got.r.stale) warnings.push(`Outside yields come from a saved copy about ${Math.max(1, Math.round((Date.now() - got.r.at) / 60_000))} minutes old; a fresh download is still running.`);
    } else warnings.push(`Outside yields (DefiLlama) are unavailable right now: ${(got.e as Error).message}`);
  }
  timings.outsideMs = Date.now() - extStart;
  const notes = [
    `Stability Pool yield is estimated as ${SP_YIELD_SPLIT_PERCENT}% of the interest all Troves on the branch pay, shared by everyone in that pool. It moves when borrowers change rates, when debt changes and when people join or leave the pool.`,
    "It excludes collateral gains and losses: when a Trove is liquidated, pool depositors receive collateral at a discount but their BOLD shrinks. That is the main risk of the Stability Pool.",
    "Outside venues (DefiLlama) are third-party and unaudited by this kit. Reward-token yields can fade quickly. This kit never builds transactions for them."
  ];
  return { result: { data: { stabilityPools: pools, external, notes }, provenance: provenanceFor(pin, [getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address)]), warnings }, scans, timings };
}

export interface Observation { severity: "info" | "consider" | "watch"; topic: "idle-bold" | "pool-choice" | "trove-rate" | "carry" | "outside-venue" | "claim"; message: string; tools: string[] }
export interface PositionAdvice {
  owner: Address; walletBold: bigint;
  stabilityPoolPositions: Array<{ branch: BranchId; deposit: bigint; pendingYield: bigint; stashedCollateral: bigint }>;
  troves: Array<{ branch: BranchId; id: bigint; debt: bigint; rate: bigint; /** Share of scanned branch debt paying a lower rate, 0..1; null when unknown. A low share means this Trove is near the front of the redemption queue. */ debtShareBelowRate: number | null }>;
  overview: YieldOverview; observations: Observation[];
}

/** Personal yield and position intelligence for one wallet, in plain language. Information only. */
export async function getPositionAdvice(client: PublicClient, owner: Address, options: YieldOverviewOptions & { onTiming?: (phase: string, ms: number) => void } = {}): Promise<ReadResult<PositionAdvice>> {
  const who = parseAddress(owner, "owner");
  const tAll = Date.now();
  const { result: ov, scans, timings } = await overviewWithScans(client, options);
  options.onTiming?.("pool yields (on-chain)", timings.onChainMs ?? 0); options.onTiming?.("outside yields", timings.outsideMs ?? 0);
  const tPos = Date.now();
  const warnings = [...ov.warnings], ro = { blockNumber: ov.provenance.blockNumber };
  const bold = getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address);
  const walletBold = await client.readContract({ address: bold, abi: erc20Abi, functionName: "balanceOf", args: [who], blockNumber: ro.blockNumber }) as bigint;
  const live = ov.data.stabilityPools;
  const sp: PositionAdvice["stabilityPoolPositions"] = [], troves: PositionAdvice["troves"] = [];
  await Promise.all(live.map(async (p) => {
    try {
      const [dep, found] = await Promise.all([getStabilityPoolDeposit(client, p.branch, who, ro), getWalletTroves(client, p.branch, who, ro)]);
      const d = dep.data;
      if (d.compoundedBoldDeposit > 0n || d.stashedColl > 0n || d.yieldGainWithPending > 0n) sp.push({ branch: p.branch, deposit: d.compoundedBoldDeposit, pendingYield: d.yieldGainWithPending, stashedCollateral: d.stashedColl });
      if (!found.data.complete) warnings.push(`${p.branch}: could not confirm every Trove of this wallet; the list may be incomplete.`);
      const rates = scans.get(p.branch);
      const open = found.data.troves.filter((x) => x.status === "active" || x.status === "zombie");
      const total = rates ? rates.buckets.reduce((s, b) => s + b.totalDebt, 0n) : 0n;
      const loaded = await Promise.all(open.map(async (t) => ({ t, tr: (await getTrove(client, p.branch, t.id, ro)).data })));
      for (const { t, tr } of loaded) {
        const below = rates ? rates.buckets.filter((b) => b.upperRateExclusive <= tr.annualInterestRate).reduce((s, b) => s + b.totalDebt, 0n) : 0n;
        troves.push({ branch: p.branch, id: t.id, debt: tr.debt, rate: tr.annualInterestRate, debtShareBelowRate: total > 0n ? Number((below * 10_000n) / total) / 10_000 : null });
      }
    } catch (e) { warnings.push(`Could not read the ${p.branch} positions: ${(e as Error).message}`); }
  }));
  options.onTiming?.("your wallet's positions", Date.now() - tPos); options.onTiming?.("total", Date.now() - tAll);
  sp.sort((a, b) => a.branch.localeCompare(b.branch)); troves.sort((a, b) => a.branch.localeCompare(b.branch) || (a.id < b.id ? -1 : 1));

  const obs: Observation[] = [];
  const ranked = live.filter((p) => p.estimatedApr !== null).sort((a, b) => (a.estimatedApr! < b.estimatedApr! ? 1 : -1));
  const best = ranked[0];
  if (walletBold > 0n && best) obs.push({ severity: "consider", topic: "idle-bold", tools: ["liquity_plan_stability_pool_deposit"],
    message: `You hold ${fmt(walletBold)} BOLD in your wallet, earning nothing. Right now the ${best.collateral} Stability Pool has the highest estimated yield, about ${pct(best.estimatedApr)} a year. It is an estimate and it can fall. The risk is liquidations: your BOLD can shrink as you receive discounted collateral in exchange.` });
  for (const p of sp) {
    const mine = live.find((x) => x.branch === p.branch), mineApr = mine?.estimatedApr ?? null;
    if (best && mine && mineApr !== null && best.branch !== p.branch && best.estimatedApr! - mineApr >= 2n * 10n ** 16n)
      obs.push({ severity: "info", topic: "pool-choice", tools: ["liquity_plan_stability_pool_withdraw", "liquity_plan_stability_pool_deposit"], message: `Your ${fmt(p.deposit)} BOLD in the ${mine.collateral} pool earns about ${pct(mineApr)}, while the ${best.collateral} pool pays about ${pct(best.estimatedApr)}. Moving costs gas, and the pools differ in which collateral you would receive if liquidations happen, so a higher number is not automatically better.` });
    if (p.stashedCollateral > 0n) obs.push({ severity: "info", topic: "claim", tools: ["liquity_plan_stability_pool_claim"], message: `You have ${fmt(p.stashedCollateral)} ${mine?.collateral ?? ""} of collateral gains stashed in the ${p.branch} pool.` });
  }
  const bestApr = best?.estimatedApr ?? null;
  for (const t of troves) {
    const pool = live.find((x) => x.branch === t.branch);
    if (t.debtShareBelowRate !== null && t.debtShareBelowRate < 0.05) obs.push({ severity: "watch", topic: "trove-rate", tools: ["liquity_get_trove_redemption_position", "liquity_plan_trove_change_rate"], message: `Your ${t.branch} Trove ${t.id.toString().slice(0, 8)}… pays ${pct(t.rate)}, and under 5% of the branch's debt pays less. That puts it near the front of the redemption queue: if BOLD trades under $1, redemptions would hit it first and take some of your collateral at face value. Raising the rate costs more interest but moves it back.` });
    else if (pool?.meanRate && t.rate > pool.meanRate * 15n / 10n && t.debtShareBelowRate !== null && t.debtShareBelowRate > 0.8) obs.push({ severity: "consider", topic: "trove-rate", tools: ["liquity_plan_trove_change_rate"], message: `Your ${t.branch} Trove pays ${pct(t.rate)}, well above the branch average of ${pct(pool.meanRate)}, and over 80% of the debt pays less. You may be overpaying for redemption protection. Lowering it saves interest but moves you closer to the redemption queue.` });
    if (bestApr !== null && t.rate > bestApr) obs.push({ severity: "info", topic: "carry", tools: [], message: `Your ${t.branch} Trove costs ${pct(t.rate)} a year, more than the best Stability Pool currently earns (${pct(bestApr)}), so borrowing to deposit in a pool would lose money at today's numbers.` });
  }
  const topExt = (ov.data.external ?? []).filter((e) => (e.tvlUsd ?? 0) >= 1_000_000 && e.apyPercent !== null).sort((a, b) => b.apyPercent! - a.apyPercent!)[0];
  if (topExt && bestApr !== null && topExt.apyPercent! > Number(formatUnits(bestApr, 16)) + 1)
    obs.push({ severity: "info", topic: "outside-venue", tools: [], message: `${topExt.project} (${topExt.symbol}) lists about ${topExt.apyPercent!.toFixed(1)}% with ${usd(topExt.tvlUsd)} deposited${topExt.rewardShare !== null && topExt.rewardShare > 0.5 ? ", but most of that is paid in reward tokens, which tend to fade" : ""}. It is a third-party venue this kit has not reviewed, with its own smart-contract and (for pools) price-movement risks. I can compare but not prepare a deposit there.` });
  if (!obs.length) obs.push({ severity: "info", topic: "idle-bold", tools: [], message: "Nothing stands out: no idle BOLD, no pool much better than where you are, and no Trove rate that looks off." });
  return { data: { owner: who, walletBold, stabilityPoolPositions: sp, troves, overview: ov.data, observations: obs }, provenance: ov.provenance, warnings };
}
