/** The heartbeat: runs jobs on their own timers so the agent can speak first. A failing job is logged and never stops the others. */
export interface Job { name: string; everyMs: number; run(): Promise<void> }
export class Scheduler {
  private readonly last = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly jobs: readonly Job[], private readonly deps: { now?: () => number; log?: (l: string) => void } = {}) {}
  private get now() { return (this.deps.now ?? Date.now)(); }
  /** Runs every job that is due. Exposed for tests; start() calls it on a timer. */
  async tick(): Promise<void> {
    for (const j of this.jobs) {
      const t = this.now, prev = this.last.get(j.name);
      if (prev !== undefined && t - prev < j.everyMs) continue;
      this.last.set(j.name, t);
      try { await j.run(); } catch (e) { (this.deps.log ?? console.log)(`[warn] job ${j.name} failed: ${(e as Error).message.replace(/https?:\/\/\S+/g, "<url>")}`); }
    }
  }
  start(tickMs = 15_000): void { void this.tick(); this.timer = setInterval(() => void this.tick(), tickMs); }
  stop(): void { if (this.timer) clearInterval(this.timer); }
}
