import type { Address, PublicClient } from "viem";
import { getGovernanceReminders } from "../evm/governance-reminders.js";
import type { Notifier } from "./watcher.js";

export interface GovernanceWatchDeps {
  client: PublicClient; notifiers: Notifier[]; owner: Address; initiatives?: readonly Address[] | (() => readonly Address[]);
  now?: () => number; log?: (l: string) => void;
  /** How long before the same reminder key may be sent again (default 7 days). */
  repeatMs?: number;
}

/**
 * Sends each governance reminder at most once (per key, which carries the epoch for per-epoch reminders). Only reminders that
 * need attention are pushed; "info" items stay available on request through the read tool. A failing check is logged and retried
 * on the next run, never thrown.
 */
export class GovernanceWatcher {
  private readonly sent = new Map<string, number>();
  constructor(private readonly d: GovernanceWatchDeps) {}
  async check(): Promise<number> {
    const now = (this.d.now ?? Date.now)(), log = this.d.log ?? (() => {});
    let r;
    const ini = typeof this.d.initiatives === "function" ? this.d.initiatives() : this.d.initiatives;
    try { r = await getGovernanceReminders(this.d.client, this.d.owner, { ...(ini?.length ? { initiatives: ini.slice(0, 25) } : {}) }); }
    catch (e) { log(`[warn] governance check failed: ${(e as Error).message.replace(/https?:\/\/\S+/g, "<url>")}`); return 0; }
    for (const [k, t] of this.sent) if (now - t > (this.d.repeatMs ?? 7 * 86_400_000)) this.sent.delete(k);
    let n = 0;
    for (const x of r.data.reminders) {
      if (x.severity === "info" || this.sent.has(x.key)) continue;
      this.sent.set(x.key, now); n++;
      const title = x.severity === "watch" ? "Liquity governance: act soon" : "Liquity governance reminder";
      log(`[governance] ${title}: ${x.message}`);
      await Promise.all(this.d.notifiers.map((nt) => nt.send(title, x.message, x.severity === "watch").catch((e) => log(`[warn] ${nt.name} failed: ${(e as Error).message}`))));
    }
    return n;
  }
}
