/**
 * New-venue alerts: tells the owner when something new appears that BOLD can earn in, or that governance can direct incentives to.
 *   1. New third-party BOLD venues on DefiLlama's free list (compared with the last run; the first run only records a baseline).
 *   2. New Governance initiatives (registered after the first run), found by small-range log scans that work on free RPC plans.
 *   3. New collateral branches added to the protocol (the registry's collateral count grows).
 * Each part fails on its own. Everything an alert says about a third-party venue is unreviewed data; no plan is built for it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { getAddress, type Address, type PublicClient } from "viem";
import { collateralRegistryReadAbi } from "../abis/multi-trove-getter.js";
import { fetchExternalYieldsDetailed, type ExternalYield, type ExternalYieldOptions } from "../evm/external-yields.js";
import { resolveRegisteredInitiatives, scanInitiativeRegistrations } from "../evm/initiative-events.js";
import { governanceReadAbi } from "../abis/governance.js";
import { LIQUITY_V2_MAINNET } from "../evm/deployments.js";
import { getInitiativeStates } from "../evm/reads.js";
import type { Notifier } from "./watcher.js";

export interface VenueState {
  /** Pool id -> what we saw. */ pools: Record<string, { project: string; symbol: string; tvlUsd: number | null; firstSeen: number }>;
  poolsSeeded: boolean;
  /** Initiative addresses discovered since the first run. */ initiatives: Record<string, { atEpoch: string; blockNumber: string; firstSeen: number }>;
  /** Last block whose Governance logs were scanned (decimal string), null before the first run. */ lastBlock: string | null;
  collaterals: number | null;
}
export const emptyVenueState = (): VenueState => ({ pools: {}, poolsSeeded: false, initiatives: {}, lastBlock: null, collaterals: null });
export const defaultVenueStatePath = () => join(homedir(), ".liquity-agent-kit", "venue-state.json");

const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
/** Loads state defensively: the file is local but not trusted. */
export function loadVenueState(file: string | undefined): VenueState {
  const s = emptyVenueState(); if (!file) return s;
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as Partial<VenueState>;
    for (const [k, v] of Object.entries(j.pools ?? {}).slice(0, 2000)) if (typeof k === "string" && k.length <= 80 && v && typeof v.project === "string") s.pools[k] = { project: v.project.slice(0, 60), symbol: String(v.symbol ?? "").slice(0, 60), tvlUsd: typeof v.tvlUsd === "number" ? v.tvlUsd : null, firstSeen: Number(v.firstSeen) || 0 };
    for (const [k, v] of Object.entries(j.initiatives ?? {}).slice(0, 500)) if (isAddr(k) && v) s.initiatives[getAddress(k)] = { atEpoch: String(v.atEpoch ?? ""), blockNumber: String(v.blockNumber ?? ""), firstSeen: Number(v.firstSeen) || 0 };
    s.poolsSeeded = j.poolsSeeded === true;
    s.lastBlock = typeof j.lastBlock === "string" && /^\d{1,12}$/.test(j.lastBlock) ? j.lastBlock : null;
    s.collaterals = typeof j.collaterals === "number" && Number.isInteger(j.collaterals) && j.collaterals > 0 ? j.collaterals : null;
  } catch { /* first run or unreadable: start fresh */ }
  return s;
}
function saveVenueState(file: string | undefined, s: VenueState) {
  if (!file) return;
  try { mkdirSync(dirname(file), { recursive: true }); const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 }); renameSync(tmp, file); } catch { /* best effort */ }
}

/** Pure: which listed pools are new, comparing with the saved set. Small pools below `minTvlUsd` are ignored (and not remembered, so they alert if they grow). */
export function diffVenues(known: VenueState["pools"], current: readonly ExternalYield[], minTvlUsd: number): ExternalYield[] {
  return current.filter((p) => p.pool && !(p.pool in known) && (p.tvlUsd ?? 0) >= minTvlUsd && (p.apyPercent ?? 0) > 0);
}

export interface VenueWatchDeps {
  client: PublicClient; notifiers: Notifier[]; statePath?: string; now?: () => number; log?: (l: string) => void;
  /** Ignore new third-party pools below this TVL (default 250,000 USD). */ minTvlUsd?: number;
  external?: ExternalYieldOptions; /** Largest eth_getLogs range the RPC accepts. Default 10. */ maxRange?: number; maxRequests?: number;
}
export interface VenueCheckResult { newPools: number; newInitiatives: number; newBranches: number; notes: string[] }

export class VenueWatcher {
  private state: VenueState;
  /** Addresses already checked and found not to be initiatives (kept in memory only). */
  private readonly notInitiatives = new Set<string>();
  constructor(private readonly d: VenueWatchDeps) { this.state = loadVenueState(d.statePath); }
  /** Records initiatives found by a manual scan (for example a backfill) without alerting, and saves them. */
  adopt(found: ReadonlyArray<{ initiative: Address; registeredAtEpoch: bigint }>, now = (this.d.now ?? Date.now)()): number {
    let n = 0;
    for (const f of found) if (!(f.initiative in this.state.initiatives)) { this.state.initiatives[f.initiative] = { atEpoch: f.registeredAtEpoch.toString(), blockNumber: "", firstSeen: now }; n++; }
    saveVenueState(this.d.statePath, this.state);
    return n;
  }
  /** Initiatives found so far, for the governance reminders to check. */
  initiatives(): Address[] { return Object.keys(this.state.initiatives) as Address[]; }
  private async notify(title: string, msg: string) {
    (this.d.log ?? (() => {}))(`[venues] ${title}: ${msg}`);
    await Promise.all(this.d.notifiers.map((n) => n.send(title, msg, false).catch((e) => (this.d.log ?? (() => {}))(`[warn] ${n.name} failed: ${(e as Error).message}`))));
  }

  async check(): Promise<VenueCheckResult> {
    const log = this.d.log ?? (() => {}), now = (this.d.now ?? Date.now)(), res: VenueCheckResult = { newPools: 0, newInitiatives: 0, newBranches: 0, notes: [] };
    const clean = (e: unknown) => (e as Error).message.replace(/https?:\/\/\S+/g, "<url>");
    // 1. third-party venues
    try {
      const got = await fetchExternalYieldsDetailed({ softDeadlineMs: 20_000, ...(this.d.external ?? {}) });
      const min = this.d.minTvlUsd ?? 250_000;
      if (!this.state.poolsSeeded) {
        for (const p of got.data) if (p.pool) this.state.pools[p.pool] = { project: p.project, symbol: p.symbol, tvlUsd: p.tvlUsd, firstSeen: now };
        this.state.poolsSeeded = true; res.notes.push(`Recorded ${got.data.length} existing BOLD venues as the baseline; only venues listed after this will alert.`);
      } else for (const p of diffVenues(this.state.pools, got.data, min)) {
        this.state.pools[p.pool] = { project: p.project, symbol: p.symbol, tvlUsd: p.tvlUsd, firstSeen: now }; res.newPools++;
        await this.notify("New BOLD venue", `${p.project} lists a new ${p.symbol} pool with about $${Math.round(p.tvlUsd ?? 0).toLocaleString("en-US")} deposited and ${p.apyPercent!.toFixed(1)}% APY${p.rewardShare !== null && p.rewardShare > 0.5 ? " (mostly reward tokens, which tend to fade)" : ""}. This is third-party data the kit has not reviewed; research the venue and its contracts before depositing. The kit cannot prepare a deposit there.`);
      }
    } catch (e) { log(`[warn] venue list check failed: ${clean(e)}`); res.notes.push(`Venue list unavailable: ${clean(e)}`); }
    // 2. new governance initiatives
    try {
      const head = await this.d.client.getBlockNumber({ cacheTime: 0 });
      if (this.state.lastBlock === null) { this.state.lastBlock = head.toString(); res.notes.push("Started watching for new governance initiatives from the current block."); }
      else {
        const scan = await scanInitiativeRegistrations(this.d.client, BigInt(this.state.lastBlock) + 1n, head, { maxRange: this.d.maxRange ?? 10, maxRequests: this.d.maxRequests ?? 200 });
        // Shape-independent discovery: every address seen in any Governance log is asked of the contract.
        const gov = getAddress(LIQUITY_V2_MAINNET.shared.governance.address);
        const cands = [...new Set([...scan.found.map((f) => f.initiative), ...scan.addressesSeen])].filter((x) => x.toLowerCase() !== gov.toLowerCase() && !(x in this.state.initiatives) && !this.notInitiatives.has(x));
        if (cands.length) {
          const [resolved, epochNow] = await Promise.all([resolveRegisteredInitiatives(this.d.client, cands), this.d.client.readContract({ address: gov, abi: governanceReadAbi, functionName: "epoch" }) as Promise<bigint>]);
          for (const n of resolved.notInitiatives) if (this.notInitiatives.size < 5000) this.notInitiatives.add(n);
          for (const r of resolved.registered) {
            const info = scan.found.find((f) => f.initiative === r.initiative);
            this.state.initiatives[r.initiative] = { atEpoch: r.registeredAtEpoch.toString(), blockNumber: (info?.blockNumber ?? scan.scannedTo).toString(), firstSeen: now };
            if (r.registeredAtEpoch + 1n < epochNow) { res.notes.push(`Found initiative ${r.initiative} (registered in epoch ${r.registeredAtEpoch}); it is not new, so it was added to the governance reminders without an alert.`); continue; }
            res.newInitiatives++;
            let status = "unknown";
            try { status = (await getInitiativeStates(this.d.client, [r.initiative])).data.initiatives[0]?.status ?? "unknown"; } catch { /* best effort */ }
            await this.notify("New governance initiative", `A new initiative ${r.initiative} was registered in epoch ${r.registeredAtEpoch} (status: ${status}). Initiatives receive part of the protocol-incentivised-liquidity BOLD by vote. The address alone does not say what it does: check voting.liquity.org before voting.`);
          }
          if (resolved.unchecked > 0) res.notes.push(`${resolved.unchecked} more addresses in the logs will be checked on the next run.`);
        }
        this.state.lastBlock = scan.scannedTo.toString();
        if (scan.error) res.notes.push(scan.error);
        else if (scan.behind) res.notes.push("Governance log scan is catching up (request budget used); the rest follows on the next run.");
        if (scan.logsSeen > 0 && scan.found.length === 0 && scan.otherEventTopics.length) res.notes.push(`Governance emitted ${scan.logsSeen} other events (no registrations) in this range.`);
      }
    } catch (e) { log(`[warn] initiative scan failed: ${clean(e)}`); res.notes.push(`Initiative scan failed: ${clean(e)}`); }
    // 3. new collateral branches
    try {
      const total = Number(await this.d.client.readContract({ address: getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address), abi: collateralRegistryReadAbi, functionName: "totalCollaterals" }));
      if (this.state.collaterals === null) this.state.collaterals = total;
      else if (total > this.state.collaterals) {
        res.newBranches = total - this.state.collaterals; this.state.collaterals = total;
        await this.notify("New Liquity collateral branch", `The protocol now has ${total} collateral branches (was ${total - res.newBranches}). Every branch has its own Stability Pool and interest market. This kit does not support the new branch yet; treat any figures for it from this kit as missing, and check Liquity's announcement.`);
      }
    } catch (e) { log(`[warn] branch check failed: ${clean(e)}`); res.notes.push(`Branch check failed: ${clean(e)}`); }
    saveVenueState(this.d.statePath, this.state);
    return res;
  }
}
