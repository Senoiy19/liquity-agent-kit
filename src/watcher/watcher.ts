/**
 * Trove watcher: checks Troves on a timer, tells the owner when one gets riskier, and (only when switched on) queues a
 * suggested collateral top-up in the local wallet signer. It holds no key and sends nothing on-chain: a queued plan still needs
 * the owner's approval in their wallet. Default is practice mode (alerts only, nothing queued).
 */
import { formatUnits, getAddress, type PublicClient } from "viem";
import { parseBranchId, parseUint } from "../core/branches.js";
import { LiquityAgentKitError } from "../core/errors.js";
import type { BranchId, TroveWatch, TroveWatchStatus } from "../core/types.js";
import { getTroveWatch } from "../evm/watch.js";
import { readSignerConfig } from "../signer/config.js";

export const RANK: Record<TroveWatchStatus, number> = { healthy: 0, caution: 1, danger: 2, liquidatable: 3, zombie: 3 };
export interface WatchEntry { branch: BranchId; troveId: bigint; owner: string; /** 1e18 = 100%. */ targetCollateralRatio?: bigint; /** Queue a top-up when the status is at least this. Default danger. */ queueAt?: TroveWatchStatus; /** Largest top-up (collateral base units) the watcher may ever queue. Required for queueing. */ maxTopUp?: bigint }
export interface Notifier { name: string; send(title: string, message: string, urgent: boolean): Promise<void> }
export type QueueResult = { queued: true } | { queued: false; reason: string };
export interface WatcherDeps {
  client: PublicClient; notifiers: Notifier[];
  /** Asks the signer to queue a plan. Absent or `live: false` means practice mode. */
  queue?: (tool: string, args: Record<string, string>) => Promise<QueueResult>;
  live: boolean; now?: () => number; reminderMs?: number; queueCooldownMs?: number; log?: (line: string) => void;
}
interface TroveState { lastRank: number | null; lastNotifiedAt: number; lastQueuedAt: number | null; failures: number; failureNotified: boolean }

const pct = (r: bigint | null) => (r === null ? "n/a" : `${Number(formatUnits(r, 16)).toFixed(1)}%`);
const fmt = (v: bigint) => Number(formatUnits(v, 18)).toLocaleString("en-US", { maximumFractionDigits: 4 });
const shortId = (id: bigint) => { const s = id.toString(); return s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s; };

export class Watcher {
  private readonly state = new Map<string, TroveState>();
  constructor(private readonly deps: WatcherDeps) {}
  private get now() { return (this.deps.now ?? Date.now)(); }
  private log(l: string) { (this.deps.log ?? console.log)(l); }
  private async notify(title: string, message: string, urgent: boolean) {
    this.log(`[${urgent ? "ALERT" : "info"}] ${title}: ${message}`);
    for (const n of this.deps.notifiers) { try { await n.send(title, message, urgent); } catch (e) { this.log(`[warn] ${n.name} notification failed: ${(e as Error).message.replace(/https?:\/\/\S+/g, "<url>")}`); } }
  }

  /** One pass over every entry. Never throws: a failing Trove is reported and the rest continue. */
  async checkAll(entries: readonly WatchEntry[]): Promise<void> { for (const e of entries) await this.checkOne(e); }

  async checkOne(e: WatchEntry): Promise<void> {
    const key = `${e.branch}:${e.troveId}`, st = this.state.get(key) ?? { lastRank: null, lastNotifiedAt: 0, lastQueuedAt: null, failures: 0, failureNotified: false };
    this.state.set(key, st);
    const name = `${e.branch} Trove ${shortId(e.troveId)}`;
    let w: TroveWatch;
    try { w = (await getTroveWatch(this.deps.client, e.branch, e.troveId, e.targetCollateralRatio === undefined ? undefined : { targetCollateralRatio: e.targetCollateralRatio })).data; }
    catch (err) {
      st.failures++;
      this.log(`[warn] could not read ${name} (${st.failures} in a row): ${(err as Error).message.replace(/https?:\/\/\S+/g, "<url>")}`);
      if (st.failures >= 3 && !st.failureNotified) { st.failureNotified = true; await this.notify("Watcher cannot read the chain", `${name} could not be checked ${st.failures} times in a row. Your RPC may be down or rate-limited. Nothing is being watched until it recovers.`, true); }
      return;
    }
    st.failures = 0; st.failureNotified = false;
    const rank = RANK[w.status], t = this.now, reminderMs = this.deps.reminderMs ?? 6 * 3600_000;
    const summary = w.alerts[0]?.message ?? w.status;
    const tip = w.suggestions.find((s) => s.action === "add-collateral");
    const advice = w.status === "zombie" ? " It can only be closed." : tip ? ` Suggested: ${tip.note}` : "";
    if (st.lastRank === null) {
      if (rank >= 1) { await this.notify(`${name} needs attention`, `${summary}${advice}`, rank >= 2); st.lastNotifiedAt = t; }
      else this.log(`[ok] ${name}: ${summary}`);
    } else if (rank > st.lastRank) { await this.notify(`${name} got riskier: ${w.status}`, `${summary}${advice}`, rank >= 2); st.lastNotifiedAt = t; }
    else if (rank < st.lastRank) { await this.notify(rank === 0 ? `${name} is healthy again` : `${name} improved: ${w.status}`, summary, false); st.lastNotifiedAt = t; }
    else if (rank >= 1 && t - st.lastNotifiedAt >= reminderMs) { await this.notify(`${name} is still ${w.status}`, `${summary}${advice}`, rank >= 2); st.lastNotifiedAt = t; }
    else if (rank === 0) this.log(`[ok] ${name}: ${summary}`);
    st.lastRank = rank;
    await this.maybeQueue(e, w, st, name);
  }

  private async maybeQueue(e: WatchEntry, w: TroveWatch, st: TroveState, name: string): Promise<void> {
    const threshold = RANK[e.queueAt ?? "danger"];
    if (w.status === "zombie" || RANK[w.status] < threshold) return;
    const tip = w.suggestions.find((s) => s.action === "add-collateral");
    if (!tip?.amount) return;
    if (e.maxTopUp === undefined) { this.log(`[info] ${name}: no maxTopUp set, so no top-up will be queued.`); return; }
    const amount = tip.amount > e.maxTopUp ? e.maxTopUp : tip.amount;
    const capped = amount < tip.amount ? ` (capped at your limit of ${fmt(e.maxTopUp)}; ${fmt(tip.amount)} would reach the target)` : "";
    if (st.lastQueuedAt !== null && this.now - st.lastQueuedAt < (this.deps.queueCooldownMs ?? 30 * 60_000)) return;
    if (!this.deps.live || !this.deps.queue) { this.log(`[practice] ${name}: would queue a top-up of ${fmt(amount)}${capped}. Run with --live to do it.`); return; }
    st.lastQueuedAt = this.now;
    const r = await this.deps.queue("liquity_plan_trove_add_collateral", { branch: e.branch, owner: getAddress(e.owner), troveId: e.troveId.toString(), amount: amount.toString() });
    if (r.queued) await this.notify(`Top-up waiting for your approval`, `A plan to add ${fmt(amount)} collateral to ${name} is in your wallet signer${capped}. Open the signer page, press Check now, then Send to wallet and approve in your wallet.`, true);
    else await this.notify(`Could not prepare a top-up for ${name}`, r.reason, true);
  }
}

/** Posts a queue request to the local signer, the same way the MCP tool does. */
export async function queueViaSigner(tool: string, args: Record<string, string>): Promise<QueueResult> {
  const cfg = readSignerConfig();
  if (!cfg) return { queued: false, reason: "The wallet signer is not running, so nothing could be queued. Start it with `npm run signer`." };
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.port}/api/queue`, { method: "POST", headers: { "content-type": "application/json", "x-signer-token": cfg.token }, body: JSON.stringify({ tool, arguments: args }), signal: AbortSignal.timeout(30_000) });
    const body = await res.json().catch(() => ({})) as { error?: string };
    return res.ok ? { queued: true } : { queued: false, reason: body.error ?? `The signer answered ${res.status}.` };
  } catch { return { queued: false, reason: "Could not reach the wallet signer. Is `npm run signer` still running?" }; }
}

export const consoleNotifier: Notifier = { name: "console", async send() { /* the watcher already logs every notification */ } };
/** ntfy.sh: free push notifications with no account. The topic name is the secret: use a long random one. */
export function ntfyNotifier(topic: string, server = "https://ntfy.sh"): Notifier {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(topic)) throw new LiquityAgentKitError("INVALID_INPUT", "NTFY_TOPIC must be 8-64 letters, digits, - or _ (use a long random one: it is the only secret).");
  return { name: "ntfy", async send(title, message, urgent) {
    const res = await fetch(`${server.replace(/\/$/, "")}/${topic}`, { method: "POST", body: message, headers: { Title: title.replace(/[^\x20-\x7e]/g, "?"), Priority: urgent ? "high" : "default", Tags: urgent ? "warning" : "information_source" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
  } };
}
/** Telegram bot: free. Create a bot with @BotFather, send it a message, and use the chat id from getUpdates. */
export function telegramNotifier(botToken: string, chatId: string): Notifier {
  if (!/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(botToken)) throw new LiquityAgentKitError("INVALID_INPUT", "TELEGRAM_BOT_TOKEN does not look like a bot token.");
  if (!/^-?[0-9]+$/.test(chatId)) throw new LiquityAgentKitError("INVALID_INPUT", "TELEGRAM_CHAT_ID must be a number.");
  return { name: "telegram", async send(title, message) {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text: `${title}\n\n${message}`, disable_web_page_preview: true }), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Telegram answered ${res.status}`);
  } };
}

/** Parses the watch config file's trove entries. Throws a readable error for anything off. */
export function parseWatchEntries(raw: unknown): WatchEntry[] {
  const list = (raw as { troves?: unknown })?.troves;
  if (!Array.isArray(list) || !list.length) throw new LiquityAgentKitError("INVALID_INPUT", 'The config needs a non-empty "troves" list.');
  return list.map((r: Record<string, unknown>, i) => {
    const where = `troves[${i}]`;
    const status = r.queueAt as TroveWatchStatus | undefined;
    if (status !== undefined && !["caution", "danger", "liquidatable"].includes(status)) throw new LiquityAgentKitError("INVALID_INPUT", `${where}.queueAt must be caution, danger or liquidatable.`);
    const entry: WatchEntry = { branch: parseBranchId(r.branch), troveId: parseUint(String(r.troveId), `${where}.troveId`), owner: getAddress(String(r.owner)) };
    if (r.targetRatioPercent !== undefined) { const n = Number(r.targetRatioPercent); if (!(n > 100 && n < 1000)) throw new LiquityAgentKitError("INVALID_INPUT", `${where}.targetRatioPercent must be between 100 and 1000.`); entry.targetCollateralRatio = BigInt(Math.round(n * 100)) * 10n ** 14n; }
    if (status) entry.queueAt = status;
    if (r.maxTopUp !== undefined) { const m = /^\d+(\.\d{1,18})?$/.exec(String(r.maxTopUp)); if (!m) throw new LiquityAgentKitError("INVALID_INPUT", `${where}.maxTopUp must be a plain number like 0.5.`); const [whole, frac = ""] = String(r.maxTopUp).split("."); entry.maxTopUp = BigInt(whole!) * 10n ** 18n + BigInt(frac.padEnd(18, "0")); }
    return entry;
  });
}
