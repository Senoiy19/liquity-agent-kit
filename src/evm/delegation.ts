import { formatUnits, getAddress, zeroAddress, type Address, type PublicClient } from "viem";
import { delegationReadAbi } from "../abis/delegation.js";
import { parseBranchId, parseUint } from "../core/branches.js";
import { LiquityAgentKitError } from "../core/errors.js";
import type { BranchId, ReadResult, TroveDelegation } from "../core/types.js";
import { getBranchDeployment } from "./deployments.js";
import { pinBlock, provenanceFor } from "./pin.js";
import { getTrove } from "./reads.js";

const pct = (r: bigint) => `${Number(formatUnits(r, 16)).toFixed(2)}%`;
const nz = (a: string): Address | null => (a.toLowerCase() === zeroAddress ? null : getAddress(a));

/** Raw delegation settings of one Trove at one block. Reads only (no logs). */
export async function readDelegation(client: PublicClient, branch: BranchId, troveId: bigint, blockNumber: bigint) {
  const address = getAddress(getBranchDeployment(branch).contracts.borrowerOperations);
  const call = { address, abi: delegationReadAbi, blockNumber, args: [troveId] } as const;
  try {
    const [add, rm, del, batch] = await Promise.all([
      client.readContract({ ...call, functionName: "addManagerOf" }), client.readContract({ ...call, functionName: "removeManagerReceiverOf" }),
      client.readContract({ ...call, functionName: "getInterestIndividualDelegateOf" }), client.readContract({ ...call, functionName: "interestBatchManagerOf" })]);
    return { add: nz(add), rm: { manager: nz(rm[0]), receiver: nz(rm[1]) }, del, batch: nz(batch) };
  } catch (e) { throw new LiquityAgentKitError("RPC_READ_FAILED", "Could not read the Trove's delegation settings.", e); }
}

/** Who can act on a Trove besides its owner, with a plain-language description of each helper's powers. */
export async function getTroveDelegation(client: PublicClient, branch: BranchId, troveId: bigint | string, options?: { blockNumber?: bigint }): Promise<ReadResult<TroveDelegation>> {
  const b = parseBranchId(branch), id = parseUint(troveId, "troveId");
  const pin = await pinBlock(client, options?.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const t = await getTrove(client, b, id, { blockNumber: pin.blockNumber });
  const owner = getAddress(t.data.owner);
  const r = await readDelegation(client, b, id, pin.blockNumber);
  const removeManager = r.rm.manager ? { manager: r.rm.manager, receiver: r.rm.receiver ?? owner } : null;
  const rateDelegate = r.del.account.toLowerCase() === zeroAddress ? null : { account: getAddress(r.del.account), minRate: r.del.minInterestRate, maxRate: r.del.maxInterestRate, minChangePeriodSeconds: r.del.minInterestRateChangePeriod };
  const powers: string[] = [];
  if (r.add === null) powers.push("Add manager: none set, so ANY address can add collateral to or repay debt on this Trove.");
  else if (r.add === owner) powers.push("Add manager: the owner itself, so only the owner (and any remove manager) can add collateral or repay.");
  else powers.push(`Add manager ${r.add}: only this address, the owner and any remove manager can add collateral or repay (everyone else is blocked). It can only give money to the Trove, never take it out.`);
  if (removeManager) powers.push(`Remove manager ${removeManager.manager}: can withdraw collateral, borrow BOLD (up to the minimum ratio) and CLOSE the Trove. Everything it withdraws goes to ${removeManager.receiver}. It cannot take funds for itself while the receiver is the owner, but it can push the Trove toward liquidation. It also has add-manager rights.`);
  else powers.push("Remove manager: none, so only the owner can withdraw, borrow or close.");
  if (r.batch) powers.push(`Interest batch manager ${r.batch} controls this Trove's rate.`);
  else if (rateDelegate) powers.push(`Rate delegate ${rateDelegate.account}: can change the annual rate only between ${pct(rateDelegate.minRate)} and ${pct(rateDelegate.maxRate)}, at most once every ${rateDelegate.minChangePeriodSeconds} seconds. A low rate saves interest but sits early in the redemption queue; changing rates can cost an upfront fee.`);
  else powers.push("Rate delegate: none, so only the owner can change the rate.");
  return { data: { branch: b, troveId: id, owner, addManager: r.add, removeManager, rateDelegate, batchManager: r.batch, powers }, provenance: provenanceFor(pin, [getBranchDeployment(b).contracts.borrowerOperations]), warnings: t.warnings };
}
