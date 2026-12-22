import { describe, expect, it } from "vitest";
import { AgentRuntime, anthropicBrain, parseAgentConfig, Scheduler, splitMessage, telegramChannel, type Brain, type Msg } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { E18, makeWorld, OTHER, OWNER } from "./helpers/world.js";

const setup = (brain: Brain) => { const w = makeWorld(); addPlanWorld(w); return new AgentRuntime({ brain, client: w.chain.client(), profile: { wallets: [OWNER] }, now: () => new Date("2026-12-09") }); };
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], stopReason: "end_turn" });
const use = (name: string, input: Record<string, unknown>) => ({ content: [{ type: "tool_use" as const, id: "t1", name, input }], stopReason: "tool_use" });
const lastResult = (m: Msg[]) => { const c = m[m.length - 1]!.content; return Array.isArray(c) && c[0]!.type === "tool_result" ? c[0] : undefined; };

describe("agent runtime", () => {
  it("answers directly and remembers the chat", async () => {
    const seen: number[] = [];
    const rt = setup(async (r) => { seen.push(r.messages.length); return text("hello"); });
    expect(await rt.handle("c", "hi")).toBe("hello");
    await rt.handle("c", "again");
    expect(seen).toEqual([1, 3]);
  });
  it("runs a tool and feeds the result back", async () => {
    let n = 0, res: unknown;
    const rt = setup(async (r) => { if (n++ === 0) return use("liquity_get_supported_deployments", {}); res = lastResult(r.messages); return text("done"); });
    expect(await rt.handle("c", "what is supported")).toBe("done");
    expect(res).toMatchObject({ type: "tool_result", tool_use_id: "t1" });
    expect((res as { is_error?: boolean }).is_error).toBeUndefined();
  });
  it("refuses plans for a wallet that is not registered, in code", async () => {
    let n = 0, res: any;
    const rt = setup(async (r) => { if (n++ === 0) return use("liquity_plan_stability_pool_deposit", { branch: "WETH", owner: OTHER, amount: String(E18) }); res = lastResult(r.messages); return text("ok"); });
    await rt.handle("c", "deposit for someone else");
    expect(res.is_error).toBe(true);
    expect(res.content).toMatch(/registered wallets/);
  });
  it("applies the same wallet rule inside the send-to-wallet tool", async () => {
    let n = 0, res: any;
    const rt = setup(async (r) => { if (n++ === 0) return use("liquity_send_plan_to_wallet", { planTool: "liquity_plan_stability_pool_deposit", arguments: JSON.stringify({ branch: "WETH", owner: OTHER, amount: "1" }) }); res = lastResult(r.messages); return text("ok"); });
    await rt.handle("c", "x");
    expect(res.is_error).toBe(true);
  });
  it("allows plans for a registered wallet and reports unknown tools as errors", async () => {
    let n = 0; const res: any[] = [];
    const rt = setup(async (r) => { n++; if (n === 1) return use("liquity_plan_stability_pool_deposit", { branch: "WETH", owner: OWNER, amount: String(E18) }); if (n === 2) { res.push(lastResult(r.messages)); return use("nope", {}); } res.push(lastResult(r.messages)); return text("ok"); });
    await rt.handle("c", "x");
    expect(res[0].content).toMatch(/provideToSP/); expect(res[1].is_error).toBe(true);
  });
  it("stops runaway tool loops and survives model failure", async () => {
    const loop = setup(async () => use("liquity_get_supported_deployments", {}));
    expect(await loop.handle("c", "x")).toMatch(/too many steps/);
    const dead = setup(async () => { throw new Error("boom https://secret.example/key"); });
    const out = await dead.handle("c", "x");
    expect(out).toMatch(/Nothing was sent/); expect(out).not.toMatch(/secret/);
  });
  it("only gives the model the kit's tools", () => {
    const names = setup(async () => text("")).tools().map((t) => t.name);
    expect(names).toContain("liquity_plan_redeem_bold"); expect(names.every((n) => n.startsWith("liquity_"))).toBe(true);
  });
});

describe("anthropic brain", () => {
  it("posts to the messages API with the key header only and parses content", async () => {
    let seen: any;
    const f = (async (url: string, init: any) => { seen = { url, init }; return new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" }), { status: 200 }); }) as unknown as typeof fetch;
    const r = await anthropicBrain({ apiKey: "sk-test", fetchImpl: f })({ system: "s", messages: [{ role: "user", content: "x" }], tools: [] });
    expect(r.content[0]).toEqual({ type: "text", text: "hi" });
    expect(seen.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seen.init.headers["x-api-key"]).toBe("sk-test");
    expect(String(seen.init.body)).not.toContain("sk-test");
  });
  it("turns API errors into a clean error", async () => {
    const f = (async () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 })) as unknown as typeof fetch;
    await expect(anthropicBrain({ apiKey: "k", fetchImpl: f })({ system: "", messages: [], tools: [] })).rejects.toThrow(/401/);
  });
});

describe("telegram channel", () => {
  it("answers listed chats, ignores others, and never logs the token", async () => {
    const sent: any[] = [], logs: string[] = [];
    const f = (async (url: string, init: any) => {
      if (url.endsWith("getUpdates")) return new Response(JSON.stringify({ ok: true, result: [{ update_id: 1, message: { chat: { id: 42 }, text: "hello" } }, { update_id: 2, message: { chat: { id: 99 }, text: "evil" } }] }));
      sent.push(JSON.parse(init.body)); return new Response("{}");
    }) as unknown as typeof fetch;
    const ch = telegramChannel({ botToken: "123:SECRET", allowedChatIds: ["42"], fetchImpl: f, log: (l) => logs.push(l) });
    const got: string[] = [];
    await ch.poll(async (id, t) => { got.push(`${id}:${t}`); return "reply"; });
    expect(got).toEqual(["42:hello"]);
    expect(sent).toEqual([{ chat_id: "42", text: "reply" }]);
    expect(logs.join(" ")).toMatch(/unlisted chat 99/);
    expect(logs.join(" ")).not.toContain("SECRET");
  });
  it("splits long replies", () => { expect(splitMessage("a".repeat(8500)).map((s) => s.length)).toEqual([4000, 4000, 500]); });
});

describe("scheduler and config", () => {
  it("runs jobs when due and survives a failing job", async () => {
    let t = 0, a = 0, b = 0; const logs: string[] = [];
    const s = new Scheduler([{ name: "a", everyMs: 100, run: async () => { a++; } }, { name: "b", everyMs: 50, run: async () => { b++; throw new Error("x"); } }], { now: () => t, log: (l) => logs.push(l) });
    await s.tick(); t = 60; await s.tick(); t = 120; await s.tick();
    expect([a, b]).toEqual([2, 3]); expect(logs).toHaveLength(3);
  });
  it("validates the config", () => {
    expect(() => parseAgentConfig({})).toThrow(/wallets/);
    expect(() => parseAgentConfig({ wallets: ["nope"] })).toThrow(/not a valid/);
    const c = parseAgentConfig({ wallets: [OWNER], telegramAllowedChatIds: [42], watchEverySeconds: 5, watch: [{ branch: "WETH", troveId: "1", owner: OWNER }] });
    expect(c.telegramAllowedChatIds).toEqual(["42"]); expect(c.watchEverySeconds).toBe(60); expect(c.watch).toHaveLength(1); expect(c.live).toBe(false);
  });
});
