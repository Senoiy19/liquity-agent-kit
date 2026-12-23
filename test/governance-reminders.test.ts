import { describe, expect, it } from "vitest";
import { executeTool, GovernanceWatcher, getGovernanceReminders, duration, parseAgentConfig, type Notifier } from "../src/index.js";
import { addGovernance, E18, INIT_A, INIT_B, INIT_UNKNOWN, makeWorld, OWNER, setGovUser } from "./helpers/world.js";

function setup(secondsWithinEpoch = 100_000n) {
  const w = makeWorld(); const g = addGovernance(w); g.secondsWithinEpoch = secondsWithinEpoch;
  return { w, g, client: w.chain.client() };
}
const topics = (r: Awaited<ReturnType<typeof getGovernanceReminders>>) => r.data.reminders.map((x) => x.topic);

describe("governance reminders", () => {
  it("formats durations", () => { expect(duration(90)).toBe("1 min"); expect(duration(3 * 3600 + 120)).toBe("3 h 2 min"); expect(duration(2 * 86400 + 5 * 3600)).toBe("2 days 5 h"); });
  it("tells a wallet with no stake there is nothing to do, and reports the PIL budget", async () => {
    const { client, g, w } = setup(); setGovUser(w, g, OWNER, {});
    const r = await getGovernanceReminders(client, OWNER);
    expect(r.data.reminders.map((x) => x.key)).toContain("no-stake");
    const pil = r.data.reminders.find((x) => x.topic === "pil")!.message;
    expect(pil).toMatch(/300 BOLD/); expect(pil).toMatch(/about 2\.0% of all votes/);
  });
  it("reminds about unallocated LQTY with the time left, and escalates in the final day", async () => {
    const a = setup(); setGovUser(a.w, a.g, OWNER, { staked: 1000n * E18, unallocated: 400n * E18 });
    const early = await getGovernanceReminders(a.client, OWNER);
    const e = early.data.reminders.find((x) => x.topic === "unvoted-lqty")!;
    expect(e.severity).toBe("consider"); expect(e.key).toBe("unvoted:50"); expect(e.dueInSeconds).toBe(418_400); expect(e.message).toMatch(/400 of your staked LQTY/);
    const b = setup(450_000n); setGovUser(b.w, b.g, OWNER, { staked: 1000n * E18, unallocated: 400n * E18 });
    const late = (await getGovernanceReminders(b.client, OWNER)).data.reminders.find((x) => x.topic === "unvoted-lqty")!;
    expect(late.severity).toBe("watch"); expect(late.key).toBe("unvoted-final:50"); expect(late.message).toMatch(/Last day/);
  });
  it("explains the closed window after the cutoff", async () => {
    const { client, g, w } = setup(530_000n); setGovUser(w, g, OWNER, { staked: 1000n * E18, unallocated: 400n * E18 });
    const r = await getGovernanceReminders(client, OWNER);
    expect(r.data.secondsUntilVotingCutoff).toBe(0n);
    expect(r.data.reminders.find((x) => x.topic === "voting-window")!.message).toMatch(/closed/);
  });
  it("mentions a new epoch and pending staking rewards", async () => {
    const { client, g, w } = setup(3600n); setGovUser(w, g, OWNER, { staked: 10n * E18, allocated: 10n * E18, pendingLusd: 5n * E18, pendingEth: E18 / 100n });
    const r = await getGovernanceReminders(client, OWNER);
    expect(topics(r)).toContain("new-epoch"); expect(topics(r)).toContain("staking-rewards");
    expect(r.data.reminders.find((x) => x.topic === "staking-rewards")!.message).toMatch(/5 LUSD/);
    expect(r.data.reminders.map((x) => x.key)).toContain("need-initiatives"); // allocated, but no initiative addresses given
  });
  it("flags dead, below-threshold and claimable initiatives the wallet votes for", async () => {
    const { client, g, w } = setup();
    g.initiatives.set(INIT_A.toLowerCase(), { registeredAt: 12n, status: 3, lastEpochClaim: 48n, claimable: 250n * E18, votes: 5n, vetos: 0n, forEpoch: 49n, lastCounted: 49n, voteLQTY: 700n * E18, vetoLQTY: 0n });
    g.initiatives.set(INIT_B.toLowerCase(), { registeredAt: 30n, status: 2, lastEpochClaim: 0n, claimable: 0n, votes: 0n, vetos: 0n, forEpoch: 0n, lastCounted: 0n, voteLQTY: 0n, vetoLQTY: 0n });
    g.initiatives.set(INIT_UNKNOWN.toLowerCase(), { registeredAt: 5n, status: 5, lastEpochClaim: 0n, claimable: 0n, votes: 0n, vetos: 0n, forEpoch: 0n, lastCounted: 0n, voteLQTY: 0n, vetoLQTY: 0n });
    setGovUser(w, g, OWNER, { staked: 2000n * E18, allocated: 1500n * E18, allocations: new Map([
      [INIT_A.toLowerCase(), { voteLQTY: 700n * E18, vetoLQTY: 0n, atEpoch: 49n }], [INIT_B.toLowerCase(), { voteLQTY: 300n * E18, vetoLQTY: 0n, atEpoch: 49n }], [INIT_UNKNOWN.toLowerCase(), { voteLQTY: 500n * E18, vetoLQTY: 0n, atEpoch: 49n }]]) });
    const r = await getGovernanceReminders(client, OWNER, { initiatives: [INIT_A, INIT_B, INIT_UNKNOWN] });
    const by = (t: string) => r.data.reminders.filter((x) => x.topic === t);
    expect(by("claimable")[0]!.message).toMatch(/250 BOLD claimable/);
    expect(by("initiative").map((x) => x.severity).sort()).toEqual(["consider", "watch"]);
    expect(by("initiative").find((x) => x.severity === "watch")!.message).toMatch(/earn nothing/);
    expect(r.data.initiativesChecked).toHaveLength(3);
  });
  it("is available as a tool and rejects a bad address", async () => {
    const { client, g, w } = setup(); setGovUser(w, g, OWNER, { staked: E18, unallocated: E18 });
    expect((await executeTool("liquity_get_governance_reminders", { owner: OWNER }, { client })).ok).toBe(true);
    expect((await executeTool("liquity_get_governance_reminders", { owner: "0x1" }, { client })).ok).toBe(false);
  });
});

describe("governance watcher", () => {
  const rec = () => { const sent: Array<[string, string, boolean]> = []; const n: Notifier = { name: "t", async send(t, m, u) { sent.push([t, m, u]); } }; return { sent, n }; };
  it("sends each actionable reminder once, ignores info, escalates in the last day, and repeats after the repeat window", async () => {
    const a = setup(); setGovUser(a.w, a.g, OWNER, { staked: 1000n * E18, unallocated: 400n * E18 });
    const { sent, n } = rec(); let t = 0;
    const gw = new GovernanceWatcher({ client: a.client, notifiers: [n], owner: OWNER, now: () => t, repeatMs: 1000 });
    expect(await gw.check()).toBe(1); expect(await gw.check()).toBe(0);
    expect(sent).toHaveLength(1); expect(sent[0]![2]).toBe(false); expect(sent[0]![1]).toMatch(/400/);
    a.g.secondsWithinEpoch = 450_000n; expect(await gw.check()).toBe(1);
    expect(sent[1]![2]).toBe(true); expect(sent[1]![0]).toMatch(/act soon/);
    t = 5000; expect(await gw.check()).toBe(1); // sent keys expired
  });
  it("logs a failing check instead of throwing", async () => {
    const logs: string[] = []; const gw = new GovernanceWatcher({ client: makeWorld().chain.client(), notifiers: [], owner: OWNER, log: (l) => logs.push(l) });
    expect(await gw.check()).toBe(0); expect(logs.join(" ")).toMatch(/governance check failed/);
  });
  it("is configurable through the agent config", () => {
    const c = parseAgentConfig({ wallets: [OWNER], governanceReminders: true, governanceInitiatives: [INIT_A], governanceEverySeconds: 5 });
    expect(c.venueAlerts).toBe(false); expect(c.maxLogRange).toBe(10);
    expect(parseAgentConfig({ wallets: [OWNER], venueAlerts: true, maxLogRange: 5000, venueEverySeconds: 1 })).toMatchObject({ venueAlerts: true, maxLogRange: 5000, venueEverySeconds: 600 });
    expect(() => parseAgentConfig({ wallets: [OWNER], maxLogRange: 0 })).toThrow(/maxLogRange/);
    expect(c.governanceReminders).toBe(true); expect(c.governanceInitiatives).toEqual([INIT_A]); expect(c.governanceEverySeconds).toBe(600);
    expect(() => parseAgentConfig({ wallets: [OWNER], governanceInitiatives: ["nope"] })).toThrow(/initiative/);
  });
});
