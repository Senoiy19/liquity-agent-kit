import { formatUnits, type PublicClient } from "viem";
import { LiquityAgentKitError } from "../core/errors.js";
import { parseBranchId, parseUint } from "../core/branches.js";
import { collateralForTargetRatio, collateralRatio, debtForTargetRatio, WAD } from "../core/math.js";
import type { BranchId, ReadResult, TroveWatch, TroveWatchAlert, TroveWatchStatus, TroveWatchSuggestion } from "../core/types.js";
import { getTroveHealth } from "./reads.js";

/** Bands are measured in percentage points above the branch's minimum collateral ratio. They are a convention of this kit, not Liquity parameters. */
export const WATCH_DANGER_POINTS = 10n * WAD / 100n;
export const WATCH_CAUTION_POINTS = 30n * WAD / 100n;
export const WATCH_DEFAULT_TARGET_POINTS = 50n * WAD / 100n;
const MIN_DEBT = 2_000n * WAD;
const pct = (r: bigint | null) => (r === null ? "n/a" : `${Number(formatUnits(r, 16)).toFixed(2)}%`);
const fmt = (v: bigint) => formatUnits(v, 18);

/**
 * Advisory check of one Trove at one block. Reads only. It never prepares or sends anything; each suggestion names the plan
 * tool that would prepare it. `targetCollateralRatio` (1e18 = 100%) defaults to the branch minimum plus 50 percentage points.
 */
export async function getTroveWatch(client: PublicClient, branch: BranchId, troveId: bigint | string, options?: { blockNumber?: bigint; targetCollateralRatio?: bigint | string }): Promise<ReadResult<TroveWatch>> {
  const b = parseBranchId(branch), id = parseUint(troveId, "troveId");
  const res = await getTroveHealth(client, b, id, options?.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const h = res.data, t = h.trove, mcr = h.mcr, price = h.price.price;
  const target = options?.targetCollateralRatio === undefined ? mcr + WATCH_DEFAULT_TARGET_POINTS : parseUint(options.targetCollateralRatio, "targetCollateralRatio");
  if (target <= mcr) throw new LiquityAgentKitError("INVALID_INPUT", `targetCollateralRatio must be above the branch minimum (${pct(mcr)}).`);
  const ratio = h.collateralRatio;
  const buffer = ratio === null ? null : ratio - mcr;
  const drop = h.liquidationPrice === null || price === 0n ? null : h.liquidationPrice >= price ? 0n : ((price - h.liquidationPrice) * WAD) / price;
  const alerts: TroveWatchAlert[] = [], suggestions: TroveWatchSuggestion[] = [];
  let status: TroveWatchStatus;
  if (t.status === "zombie") {
    status = "zombie";
    alerts.push({ severity: "warning", message: `This Trove is a zombie (fully or partly redeemed): it holds ${fmt(t.collateral)} collateral and ${fmt(t.debt)} BOLD debt and is no longer in the redemption list. Through this kit it can only be closed.` });
    suggestions.push({ action: "close", tool: "liquity_plan_trove_close", amount: null, resultingCollateralRatio: null, note: `Repay ${fmt(t.debt)} BOLD and receive the remaining collateral and gas compensation.` });
  } else if (ratio === null) {
    status = "healthy";
    alerts.push({ severity: "info", message: "The Trove has no debt, so it cannot be liquidated." });
  } else if (ratio < mcr) {
    status = "liquidatable";
    alerts.push({ severity: "critical", message: `Collateral ratio ${pct(ratio)} is below the ${pct(mcr)} minimum: the Trove can be liquidated now.` });
  } else if (buffer! < WATCH_DANGER_POINTS) {
    status = "danger";
    alerts.push({ severity: "critical", message: `Collateral ratio ${pct(ratio)} is only ${pct(buffer)} above the ${pct(mcr)} minimum; a ${pct(drop)} price fall would allow liquidation.` });
  } else if (buffer! < WATCH_CAUTION_POINTS) {
    status = "caution";
    alerts.push({ severity: "warning", message: `Collateral ratio ${pct(ratio)} is ${pct(buffer)} above the ${pct(mcr)} minimum; a ${pct(drop)} price fall would allow liquidation.` });
  } else {
    status = "healthy";
    alerts.push({ severity: "info", message: `Collateral ratio ${pct(ratio)} is ${pct(buffer)} above the ${pct(mcr)} minimum; liquidation needs a ${pct(drop)} price fall.` });
  }
  if (t.status !== "zombie" && ratio !== null && ratio < target) {
    const needColl = collateralForTargetRatio(t.debt, price, target)!;
    const add = needColl > t.collateral ? needColl - t.collateral : 0n;
    if (add > 0n) suggestions.push({ action: "add-collateral", tool: "liquity_plan_trove_add_collateral", amount: add, resultingCollateralRatio: collateralRatio(t.collateral + add, price, t.debt), note: `Add ${fmt(add)} collateral to reach about ${pct(target)}.` });
    const keepDebt = debtForTargetRatio(t.collateral, price, target)!;
    const repayWanted = t.debt > keepDebt ? t.debt - keepDebt : 0n;
    const maxRepay = t.debt > MIN_DEBT ? t.debt - MIN_DEBT : 0n;
    const repay = repayWanted > maxRepay ? maxRepay : repayWanted;
    if (repay > 0n) suggestions.push({ action: "repay-debt", tool: "liquity_plan_trove_repay", amount: repay, resultingCollateralRatio: collateralRatio(t.collateral, price, t.debt - repay), note: repayWanted > maxRepay ? `Repay ${fmt(repay)} BOLD, the most the contract allows (${fmt(MIN_DEBT)} BOLD minimum debt must remain); that reaches about ${pct(collateralRatio(t.collateral, price, t.debt - repay))}, short of ${pct(target)}.` : `Repay ${fmt(repay)} BOLD to reach about ${pct(target)}.` });
  }
  return { data: { branch: b, troveId: id, status, trove: { status: t.status, collateral: t.collateral, debt: t.debt, annualInterestRate: t.annualInterestRate }, price, collateralRatio: ratio, minimumCollateralRatio: mcr, targetCollateralRatio: target,
    bufferToMinimum: buffer, priceDropToLiquidation: drop, liquidationPrice: h.liquidationPrice, alerts, suggestions },
    provenance: res.provenance, warnings: [...res.warnings, "Advisory only: the bands (danger under 10 points above the minimum, caution under 30) are conventions of this kit, not Liquity rules, and this is not financial advice. Prices can move between this read and any transaction."] };
}
