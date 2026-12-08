/**
 * Live smoke test against a real Ethereum mainnet RPC. Not run in CI. Usage:
 *   ETH_RPC_URL=https://... npm run smoke
 * Confirms every address in the registry has contract code and that each branch's readers return sane values.
 */
import { getAddress } from "viem";
import { BRANCH_IDS, createLiquityClient, getBoldTokenInfo, getBranchParameters, getBranchHistory, getBranchPrice, getGovernancePosition, LQTY_TOKEN_MAINNET, planLqtyStake, planStabilityPoolDeposit, planTroveAddCollateral, planTroveBorrow, planTroveOpen, getTroveDelegation, planTroveSetRemoveManager, planTroveRevokeHelpers, planTroveChangeRate, getTroveWatch, getGovernanceState, getSortedTrovesPage, getStabilityPoolState, getTroveRedemptionPosition, LIQUITY_V2_MAINNET } from "../src/index.js";

const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl) { console.error("Set ETH_RPC_URL."); process.exit(2); }
const client = createLiquityClient({ rpcUrl });
let failures = 0;
const check = (ok: boolean, label: string, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  " + detail : ""}`); if (!ok) failures++; };

const addresses = [
  ...Object.entries(LIQUITY_V2_MAINNET.shared).map(([k, v]) => [`shared.${k}`, v.address] as const),
  ...BRANCH_IDS.flatMap((b) => Object.entries(LIQUITY_V2_MAINNET.branches[b].contracts).map(([k, a]) => [`${b}.${k}`, a] as const))
];
for (const [label, address] of addresses) {
  const code = await client.getCode({ address: getAddress(address) });
  check(!!code && code !== "0x", `contract code at ${label}`, address);
}
const bold = await getBoldTokenInfo(client);
check(bold.data.symbol === "BOLD" && bold.data.decimals === 18, "BOLD token metadata", `supply=${bold.data.totalSupply}`);
for (const branch of BRANCH_IDS) {
  const p = await getBranchParameters(client, branch, { blockNumber: bold.provenance.blockNumber });
  check(p.data.mcr > 10n ** 18n && p.data.ccr > p.data.mcr, `${branch} parameters`, `MCR=${p.data.mcr} CCR=${p.data.ccr} shutdown=${p.data.isShutdown}`);
  const price = await getBranchPrice(client, branch, { blockNumber: bold.provenance.blockNumber });
  check(price.data.price > 0n, `${branch} oracle price`, `price=${price.data.price} source=${price.data.priceSource}`);
  const sp = await getStabilityPoolState(client, branch, { blockNumber: bold.provenance.blockNumber });
  check(sp.data.totalBoldDeposits >= 0n, `${branch} Stability Pool`, `deposits=${sp.data.totalBoldDeposits}`);

  // Sorted-list ordering: descending by rate from the head, so redemption (tail first) hits the lowest rate.
  const at = { blockNumber: bold.provenance.blockNumber };
  const head = await getSortedTrovesPage(client, branch, 0n, 20n, at);
  const tail = await getSortedTrovesPage(client, branch, -1n, 20n, at);
  if (head.data.troves.length > 1) {
    const nonIncreasing = head.data.troves.every((t, i, a) => i === 0 || a[i - 1]!.annualInterestRate >= t.annualInterestRate);
    const nonDecreasing = tail.data.troves.every((t, i, a) => i === 0 || a[i - 1]!.annualInterestRate <= t.annualInterestRate);
    check(nonIncreasing, `${branch} list head is non-increasing in rate`, `first=${head.data.troves[0]!.annualInterestRate}`);
    check(nonDecreasing, `${branch} list tail walk is non-decreasing in rate`, `first=${tail.data.troves[0]!.annualInterestRate}`);
    const tailTrove = tail.data.troves[0]!;
    const pos = await getTroveRedemptionPosition(client, branch, tailTrove.id, { ...at, maxTroves: 5 });
    check(pos.data.rank === 1n && pos.data.debtAhead === 0n, `${branch} tail Trove is first in the redemption queue`, `id=${tailTrove.id}`);
  } else {
    console.log(`SKIP  ${branch} ordering checks (fewer than 2 Troves in list)`);
  }
}
// Governance (docs-sourced address; reads only, no logs): proves the address, ABI and block-pinned reads work on-chain.
{
  const at = { blockNumber: bold.provenance.blockNumber };
  const gov = await getGovernanceState(client, at);
  const d = gov.data;
  check(d.epoch > 0n && d.epochDuration === 604_800n, "Governance epoch and duration", `epoch=${d.epoch} elapsed=${d.secondsWithinEpoch}s`);
  check(d.secondsWithinEpoch < d.epochDuration + 1n, "Governance seconds-within-epoch is inside the epoch");
  check(getAddress(d.boldToken) === getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address), "Governance BOLD matches the manifest", d.boldToken);
  check(d.totalLQTYStakedV1 > 0n, "V1 LQTY staking total is readable", `staked=${d.totalLQTYStakedV1}`);
  const pos = await getGovernancePosition(client, getAddress("0x000000000000000000000000000000000000dEaD"), at);
  check(pos.data.userProxyDeployed === false && pos.data.stakedLQTY === 0n, "Governance position for an unused wallet is empty, not an error");
}
// Sampled history: 3 block-pinned samples over 14 days (old-state reads, no logs). Skipped, not failed, if the RPC does not serve old state.
{
  const h = await getBranchHistory(client, "WETH", { daysBack: 14, samples: 3, blockNumber: bold.provenance.blockNumber });
  if (h.data.failedSamples === h.data.points.length - 1 && !h.data.points[0]!.ok) console.log(`SKIP  branch history (old state not served): ${h.data.points[0]!.error}`);
  else {
    check(h.data.complete, "WETH branch history: 3 samples over 14 days all read", `ratios=${h.data.points.map((p) => p.totalCollateralRatio).join(",")}`);
    check(h.data.points.every((p, i, a) => i === 0 || a[i - 1]!.blockNumber < p.blockNumber), "history samples are in ascending block order");
  }
}
// Unsigned transaction plans: real simulation against mainnet from an unfunded address. Nothing is signed or sent.
{
  const at = { blockNumber: bold.provenance.blockNumber };
  const nobody = getAddress("0x000000000000000000000000000000000000dEaD");
  check((await client.getCode({ address: LQTY_TOKEN_MAINNET, blockNumber: at.blockNumber })) !== undefined, "LQTY token address has code on-chain", LQTY_TOKEN_MAINNET);
  const dep = await planStabilityPoolDeposit(client, "WETH", nobody, "1000000000000000000", at);
  check(!dep.data.ready && dep.data.steps[0]!.simulation.status === "reverted", "deposit plan from an unfunded wallet is rejected by simulation", dep.data.steps[0]!.simulation.reason ?? "");
  const stake = await planLqtyStake(client, nobody, "1000000000000000000", at); // throws ONCHAIN_MISMATCH if Governance's LQTY differs
  check(stake.data.steps.map((s) => s.functionName).join(",") === "approve,depositLQTY" && stake.data.steps[1]!.simulation.status === "blocked", "stake plan is approve then deposit, deposit blocked until approval", stake.data.steps[0]!.simulation.status);
  // 10^30 base units (1e12 tokens) exceeds any real balance, so this does not depend on what the burn address happens to hold.
  const hugeStake = await planLqtyStake(client, nobody, "1000000000000000000000000000000", at);
  check(!hugeStake.data.ready, "stake plan for more LQTY than exists is not ready", hugeStake.data.notReadyReason ?? "ready was true");
}
// Trove plans and watch against a real Trove (taken from the live sorted list), simulated from an unfunded address. Nothing is signed or sent.
{
  const at = { blockNumber: bold.provenance.blockNumber };
  const nobody = getAddress("0x000000000000000000000000000000000000dEaD");
  const page = await getSortedTrovesPage(client, "WETH", 0n, 1n, at);
  const first = page.data.troves[0];
  if (!first) check(false, "found a live WETH Trove for plan checks", "sorted list empty");
  else {
    const id = first.id;
    const watch = await getTroveWatch(client, "WETH", id, at);
    check(["healthy", "caution", "danger", "liquidatable", "zombie"].includes(watch.data.status) && watch.data.alerts.length > 0, "Trove watch returns a status and alert for a live Trove", watch.data.status);
    const add = await planTroveAddCollateral(client, "WETH", nobody, id, "1000000000000000000000000000000", at);
    check(!add.data.ready && add.data.impact !== null, "add-collateral plan for more WETH than exists is not ready and shows impact", add.data.notReadyReason ?? "ready was true");
    const delegation = await getTroveDelegation(client, "WETH", id, at);
    check(delegation.data.powers.length === 3, "Trove delegation read returns three role descriptions for a live Trove", `add=${delegation.data.addManager} remove=${delegation.data.removeManager?.manager ?? "none"} rate=${delegation.data.rateDelegate?.account ?? "none"}`);
    const helper = await planTroveSetRemoveManager(client, "WETH", nobody, id, "0x00000000000000000000000000000000000000aa", at);
    check(!helper.data.ready && /Only the Trove's owner/.test(helper.data.notReadyReason ?? ""), "remove-manager plan by a non-owner is blocked", helper.data.notReadyReason ?? "ready was true");
    const revoke = await planTroveRevokeHelpers(client, "WETH", nobody, id, at);
    check(!revoke.data.ready, "revoke-helpers plan by a non-owner is blocked", revoke.data.notReadyReason ?? "ready was true");
    const borrow = await planTroveBorrow(client, "WETH", nobody, id, "1000000000000000000", at);
    check(!borrow.data.ready, "borrow plan by a non-owner is blocked", borrow.data.notReadyReason ?? "");
    const rate = await planTroveChangeRate(client, "WETH", nobody, id, "50000000000000000", at);
    check(!rate.data.ready, "rate-change plan by a non-owner is blocked", rate.data.notReadyReason ?? "");
  }
}
// Open-Trove plans: simulated live on every branch from the burn address with an impossible amount, so nothing depends on its balances.
for (const branch of BRANCH_IDS) {
  const at = { blockNumber: bold.provenance.blockNumber };
  const nobody = getAddress("0x000000000000000000000000000000000000dEaD");
  const open = await planTroveOpen(client, branch, nobody, { collateral: "1000000000000000000000000000000", debt: "3000000000000000000000", annualInterestRate: "50000000000000000" }, at);
  const names = open.data.steps.map((s) => s.functionName).join(",");
  check(!open.data.ready && names.endsWith("openTrove") && open.data.steps.every((s) => s.contract !== "BorrowerOperations" || s.simulation.status === "blocked" || s.simulation.status === "reverted"), `${branch} open-Trove plan builds (${names}) and is not ready for an impossible amount`, open.data.notReadyReason ?? "ready was true");
}
console.log(failures === 0 ? "\nAll live checks passed." : `\n${failures} live check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
