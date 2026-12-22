/**
 * Governance and PIL (protocol-incentivised liquidity) reminders for one wallet: what to do this epoch and by when.
 * Read-only. The Governance contract keeps no list of initiatives, so per-initiative checks need the addresses of the
 * initiatives the wallet votes for (or cares about); without them only wallet-level reminders can be given, and the
 * output says so. Uses no event logs.
 */
import { formatUnits, type Address, type PublicClient } from "viem";
import type { ReadResult } from "../core/types.js";
import { parseAddress } from "./pin.js";
import { getGovernancePosition, getGovernanceState, getInitiativeStates } from "./reads.js";

export interface GovReminder {
  severity: "info" | "consider" | "watch";
  topic: "voting-window" | "unvoted-lqty" | "initiative" | "claimable" | "staking-rewards" | "new-epoch" | "pil" | "setup";
  /** Stable identity for de-duplication: includes the epoch for per-epoch reminders. */
  key: string;
  message: string;
  /** Kit tools that relate to it (none when the kit cannot act on it yet). */
  tools: string[];
  /** Seconds until the deadline this reminder is about, when there is one. */
  dueInSeconds: number | null;
}
export interface GovernanceReminders {
  owner: Address; epoch: bigint; secondsUntilNextEpoch: bigint;
  /** Seconds left to add new votes this epoch; 0 once only vetoes and resets are accepted. */
  secondsUntilVotingCutoff: bigint;
  initiativesChecked: Address[];
  reminders: GovReminder[];
}
export interface GovernanceReminderOptions { blockNumber?: bigint; initiatives?: readonly Address[] }

const L = (v: bigint) => Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 2 });
export function duration(seconds: bigint | number): string {
  let s = Math.max(0, Number(seconds)); const d = Math.floor(s / 86400); s -= d * 86400; const h = Math.floor(s / 3600); s -= h * 3600; const m = Math.floor(s / 60);
  if (d > 0) return `${d} day${d === 1 ? "" : "s"}${h ? ` ${h} h` : ""}`;
  if (h > 0) return `${h} h${m ? ` ${m} min` : ""}`;
  return `${Math.max(1, m)} min`;
}
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const DAY = 86_400n;

export async function getGovernanceReminders(client: PublicClient, owner: Address, options: GovernanceReminderOptions = {}): Promise<ReadResult<GovernanceReminders>> {
  const who = parseAddress(owner, "owner");
  const given = [...new Set((options.initiatives ?? []).map((a) => parseAddress(a, "initiative")))];
  const ro = options.blockNumber === undefined ? {} : { blockNumber: options.blockNumber };
  const gs = await getGovernanceState(client, ro);
  const pin = { blockNumber: gs.provenance.blockNumber };
  const [pos, ini] = await Promise.all([
    getGovernancePosition(client, who, { ...pin, ...(given.length ? { initiatives: given } : {}) }),
    given.length ? getInitiativeStates(client, given, pin) : Promise.resolve(null)
  ]);
  const g = gs.data, p = pos.data, epoch = g.epoch;
  const cutoffLeft = g.upvotesOpen ? g.votingCutoff - g.secondsWithinEpoch : 0n;
  const out: GovReminder[] = [], warnings = [...gs.warnings, ...pos.warnings, ...(ini?.warnings ?? [])];
  const add = (r: Omit<GovReminder, "dueInSeconds"> & { dueInSeconds?: number | null }) => out.push({ dueInSeconds: null, ...r });

  if (g.secondsWithinEpoch < DAY && g.upvotesOpen)
    add({ severity: "info", topic: "new-epoch", key: `new-epoch:${epoch}`, tools: [], dueInSeconds: Number(cutoffLeft), message: `Epoch ${epoch} started ${duration(g.secondsWithinEpoch)} ago. Votes carry over from last epoch, so nothing resets, but it is a good moment to review them. New votes are accepted for another ${duration(cutoffLeft)}.` });

  if (g.boldAccrued > 0n)
    add({ severity: "info", topic: "pil", key: `pil:${epoch}`, tools: ["liquity_get_initiative_states"], message: `${L(g.boldAccrued)} BOLD has accrued so far this epoch for initiatives (the protocol-incentivised liquidity budget, funded by Trove interest). Initiatives that reach the vote threshold${g.totalVotes > 0n ? ` (about ${(Number((g.votingThreshold * 10_000n) / g.totalVotes) / 100).toFixed(1)}% of all votes)` : ""} can claim a share, split by votes.` });

  if (p.stakedLQTY === 0n && p.allocatedLQTY === 0n)
    add({ severity: "info", topic: "setup", key: "no-stake", tools: ["liquity_plan_lqty_stake"], message: "This wallet has no LQTY staked in Liquity V2 Governance, so it has no vote on where incentive funding goes. Nothing to do unless you want a say." });
  else {
    if (p.unallocatedLQTY > 0n) {
      if (g.upvotesOpen) {
        const final = cutoffLeft <= DAY;
        add({ severity: final ? "watch" : "consider", topic: "unvoted-lqty", key: `${final ? "unvoted-final" : "unvoted"}:${epoch}`, tools: [], dueInSeconds: Number(cutoffLeft),
          message: `${L(p.unallocatedLQTY)} of your staked LQTY is not allocated to any initiative. ${final ? `Last day: new votes close in ${duration(cutoffLeft)}.` : `New votes close in ${duration(cutoffLeft)}.`} Votes you already cast carry over. (The kit cannot prepare vote allocations yet: vote at voting.liquity.org.)` });
      } else add({ severity: "info", topic: "voting-window", key: `window-closed:${epoch}`, tools: [], dueInSeconds: Number(g.secondsUntilNextEpoch), message: `New votes are closed for this epoch (only vetoes and resets are accepted). ${L(p.unallocatedLQTY)} of your LQTY is unallocated; the next epoch opens in ${duration(g.secondsUntilNextEpoch)}.` });
    }
    if (p.pendingLusdGain > 0n || p.pendingEthGain > 0n)
      add({ severity: "info", topic: "staking-rewards", key: `rewards:${epoch}`, tools: ["liquity_plan_lqty_unstake"], message: `Your governance proxy has pending LQTY staking rewards: ${L(p.pendingLusdGain)} LUSD and ${L(p.pendingEthGain)} ETH. They are paid out when you unstake (the unstake plan can include claiming them).` });
    if (!given.length && p.allocatedLQTY > 0n)
      add({ severity: "info", topic: "setup", key: "need-initiatives", tools: ["liquity_get_initiative_states"], message: `You have ${L(p.allocatedLQTY)} LQTY allocated, but the Governance contract keeps no list of initiatives, so I cannot tell which ones without their addresses. Give me the addresses (the voting site lists them) and I will check each one for problems.` });
  }

  for (const i of ini?.data.initiatives ?? []) {
    const mine = p.allocations.find((a) => a.initiative === i.initiative);
    const hasVotes = (mine?.voteLQTY ?? 0n) > 0n, name = short(i.initiative);
    if (i.status === "unregisterable" || i.status === "disabled" || i.status === "nonexistent")
      add({ severity: hasVotes ? "watch" : "info", topic: "initiative", key: `init:${i.initiative}:${i.status}`, tools: [], message: `Initiative ${name} is ${i.status === "unregisterable" ? "eligible to be unregistered (it kept missing the vote threshold)" : i.status === "disabled" ? "disabled" : "not registered"}.${hasVotes ? ` Your ${L(mine!.voteLQTY)} LQTY of votes there earn nothing; consider moving them.` : ""}` });
    else if (i.status === "skip" && hasVotes)
      add({ severity: "consider", topic: "initiative", key: `init:${i.initiative}:skip:${epoch}`, tools: [], message: `Initiative ${name} did not reach the vote threshold last epoch, so it receives no BOLD. Your ${L(mine!.voteLQTY)} LQTY of votes there is not earning for anyone unless it gets enough support; repeated misses lead to unregistration.` });
    else if (i.status === "claimable" && i.claimableBold > 0n)
      add({ severity: "info", topic: "claimable", key: `claim:${i.initiative}:${epoch}`, tools: [], message: `Initiative ${name} has ${L(i.claimableBold)} BOLD claimable now${hasVotes ? " (you voted for it)" : ""}. If you run it, claim before the epoch ends to be safe. The kit cannot prepare that claim yet.` });
  }
  if (!out.length) add({ severity: "info", topic: "setup", key: `all-clear:${epoch}`, tools: [], message: "Nothing needs your attention in governance right now." });
  return { data: { owner: who, epoch, secondsUntilNextEpoch: g.secondsUntilNextEpoch, secondsUntilVotingCutoff: cutoffLeft, initiativesChecked: given, reminders: out }, provenance: gs.provenance, warnings };
}
