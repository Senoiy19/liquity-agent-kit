import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { parseWatchEntries, Watcher, ntfyNotifier, telegramNotifier, type Notifier, type QueueResult, type WatchEntry } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { addTrove, E18, makeWorld, OWNER, TROVE_ID } from "./helpers/world.js";

// price 2000, MCR 110%, coll 2 -> value 4000. debt 1000 healthy(400%), 3000 caution(133%), 3500 danger(114%), 3700 liquidatable.
function rig(opts: { live?: boolean; queue?: (t: string, a: Record<string, string>) => Promise<QueueResult>; failNotifier?: boolean } = {}) {
  const w = makeWorld(); addPlanWorld(w); addTrove(w, TROVE_ID, {});
  const sent: Array<{ title: string; message: string; urgent: boolean }> = [], logs: string[] = [], queued: Array<{ tool: string; args: Record<string, string> }> = [];
  let t = 1_000_000;
  const notifier: Notifier = { name: "test", async send(title, message, urgent) { if (opts.failNotifier) throw new Error("boom https://secret.example/key"); sent.push({ title, message, urgent }); } };
  const queue = opts.queue ?? (async (tool, args) => { queued.push({ tool, args }); return { queued: true } as const; });
  const watcher = new Watcher({ client: w.chain.client(), notifiers: [notifier], live: opts.live ?? false, queue, now: () => t, log: (l) => logs.push(l) });
  const setDebt = (d: bigint) => { w.troves.get(TROVE_ID)!.debt = d; };
  return { w, watcher, sent, logs, queued, setDebt, advance: (ms: number) => { t += ms; } };
}
const entry = (patch: Partial<WatchEntry> = {}): WatchEntry => ({ branch: "WETH", troveId: TROVE_ID, owner: OWNER, maxTopUp: 5n * E18, ...patch });

describe("watcher alerts", () => {
  it("is quiet while healthy, speaks when it gets worse, and says when it recovers", async () => {
    const r = rig();
    await r.watcher.checkOne(entry()); expect(r.sent).toHaveLength(0);
    r.setDebt(3000n * E18); await r.watcher.checkOne(entry());
    expect(r.sent).toHaveLength(1); expect(r.sent[0]).toMatchObject({ urgent: false }); expect(r.sent[0]!.title).toMatch(/got riskier: caution/);
    r.setDebt(3500n * E18); await r.watcher.checkOne(entry());
    expect(r.sent[1]).toMatchObject({ urgent: true }); expect(r.sent[1]!.message).toMatch(/Suggested: Add/);
    r.setDebt(1000n * E18); await r.watcher.checkOne(entry());
    expect(r.sent[2]!.title).toMatch(/healthy again/); expect(r.sent).toHaveLength(3);
  });
  it("does not repeat itself until the reminder time passes", async () => {
    const r = rig(); r.setDebt(3000n * E18);
    await r.watcher.checkOne(entry()); await r.watcher.checkOne(entry()); expect(r.sent).toHaveLength(1);
    r.advance(7 * 3600_000); await r.watcher.checkOne(entry());
    expect(r.sent).toHaveLength(2); expect(r.sent[1]!.title).toMatch(/still caution/);
  });
  it("speaks on the first look when the Trove is already risky", async () => {
    const r = rig(); r.setDebt(3500n * E18);
    await r.watcher.checkOne(entry());
    expect(r.sent[0]).toMatchObject({ urgent: true }); expect(r.sent[0]!.title).toMatch(/needs attention/);
  });
  it("reports unreadable chain data once after three failures, and never throws", async () => {
    const r = rig();
    for (let i = 0; i < 4; i++) await r.watcher.checkOne(entry({ troveId: 999n }));
    expect(r.sent).toHaveLength(1); expect(r.sent[0]!.title).toMatch(/cannot read the chain/);
  });
  it("survives a failing notifier and hides URLs from the log", async () => {
    const r = rig({ failNotifier: true }); r.setDebt(3500n * E18);
    await expect(r.watcher.checkOne(entry())).resolves.toBeUndefined();
    const warn = r.logs.find((l) => l.includes("notification failed"))!;
    expect(warn).toContain("<url>"); expect(warn).not.toContain("secret.example");
  });
});

describe("watcher top-ups", () => {
  it("practice mode never queues", async () => {
    const r = rig({ live: false }); r.setDebt(3500n * E18);
    await r.watcher.checkOne(entry());
    expect(r.queued).toHaveLength(0); expect(r.logs.join("\n")).toMatch(/\[practice\].*would queue a top-up/);
  });
  it("live mode queues an add-collateral plan only, within the cap, and tells the owner", async () => {
    const r = rig({ live: true }); r.setDebt(3500n * E18);
    await r.watcher.checkOne(entry({ targetCollateralRatio: 2n * E18 }));
    expect(r.queued).toHaveLength(1);
    expect(r.queued[0]).toMatchObject({ tool: "liquity_plan_trove_add_collateral", args: { branch: "WETH", owner: getAddress(OWNER), troveId: TROVE_ID.toString() } });
    const need = BigInt(r.queued[0]!.args.amount!); expect(need > 0n && need <= 5n * E18).toBe(true);
    expect(r.sent.some((s) => /Top-up waiting for your approval/.test(s.title))).toBe(true);
  });
  it("caps the amount at maxTopUp and says so", async () => {
    const r = rig({ live: true }); r.setDebt(3500n * E18);
    await r.watcher.checkOne(entry({ targetCollateralRatio: 3n * E18, maxTopUp: E18 / 10n }));
    expect(r.queued[0]!.args.amount).toBe((E18 / 10n).toString());
    expect(r.sent.find((s) => /Top-up waiting/.test(s.title))!.message).toMatch(/capped at your limit/);
  });
  it("needs maxTopUp, waits for the queueAt level, and respects the cooldown", async () => {
    const a = rig({ live: true }); a.setDebt(3500n * E18);
    await a.watcher.checkOne(({ branch: "WETH", troveId: TROVE_ID, owner: OWNER } as WatchEntry)); expect(a.queued).toHaveLength(0);
    const b = rig({ live: true }); b.setDebt(3000n * E18); // caution, below the default "danger" trigger
    await b.watcher.checkOne(entry()); expect(b.queued).toHaveLength(0);
    const c = rig({ live: true }); c.setDebt(3500n * E18);
    await c.watcher.checkOne(entry()); await c.watcher.checkOne(entry()); expect(c.queued).toHaveLength(1);
    c.advance(31 * 60_000); await c.watcher.checkOne(entry()); expect(c.queued).toHaveLength(2);
  });
  it("tells the owner when a top-up could not be prepared", async () => {
    const r = rig({ live: true, queue: async () => ({ queued: false, reason: "This plan is not ready: the wallet holds 0 WETH." }) }); r.setDebt(3500n * E18);
    await r.watcher.checkOne(entry());
    expect(r.sent.some((s) => /Could not prepare a top-up/.test(s.title) && /holds 0 WETH/.test(s.message))).toBe(true);
  });
});

describe("watcher config and notifiers", () => {
  it("parses a good config and explains bad ones", () => {
    const e = parseWatchEntries({ troves: [{ branch: "WETH", troveId: "5", owner: OWNER, targetRatioPercent: 180, queueAt: "danger", maxTopUp: "0.5" }] })[0]!;
    expect(e).toMatchObject({ branch: "WETH", troveId: 5n, targetCollateralRatio: 18n * E18 / 10n, maxTopUp: E18 / 2n });
    expect(() => parseWatchEntries({})).toThrow(/troves/);
    expect(() => parseWatchEntries({ troves: [{ branch: "WETH", troveId: "5", owner: "nope" }] })).toThrow();
    expect(() => parseWatchEntries({ troves: [{ branch: "WETH", troveId: "5", owner: OWNER, maxTopUp: "-1" }] })).toThrow(/maxTopUp/);
    expect(() => parseWatchEntries({ troves: [{ branch: "WETH", troveId: "5", owner: OWNER, queueAt: "healthy" }] })).toThrow(/queueAt/);
    expect(() => parseWatchEntries({ troves: [{ branch: "WETH", troveId: "5", owner: OWNER, targetRatioPercent: 50 }] })).toThrow(/targetRatioPercent/);
  });
  it("validates notifier settings", () => {
    expect(() => ntfyNotifier("short")).toThrow(/NTFY_TOPIC/);
    expect(ntfyNotifier("a-long-random-topic-123").name).toBe("ntfy");
    expect(() => telegramNotifier("bad", "1")).toThrow(/bot token/);
    expect(() => telegramNotifier("123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_0123456789", "abc")).toThrow(/number/);
    expect(telegramNotifier("123456789:ABCdefGHIjklMNOpqrSTUvwxYZ_0123456789", "-100123").name).toBe("telegram");
  });
});
