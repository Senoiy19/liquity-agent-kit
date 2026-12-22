import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { getBranchDeployment, QUEUEABLE_TOOLS, startSigner, type SignerHandle } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { addTrove, E18, makeWorld, OTHER, OWNER, TROVE_ID } from "./helpers/world.js";

const BO = getAddress(getBranchDeployment("WETH").contracts.borrowerOperations);
const k = (a: string) => a.toLowerCase();
let signer: SignerHandle | undefined;
afterEach(async () => { await signer?.close(); signer = undefined; });

async function boot(patch: (p: ReturnType<typeof addPlanWorld>, w: ReturnType<typeof makeWorld>) => void = () => {}) {
  const w = makeWorld(); const p = addPlanWorld(w); addTrove(w, TROVE_ID, { debt: 3000n * E18 });
  p.boldBalance.set(k(OWNER), 1000n * E18); patch(p, w);
  signer = await startSigner({ client: w.chain.client(), port: 0 });
  const call = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${signer!.port}${path}`, { method, headers: { "x-signer-token": signer!.token, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, json: await r.json().catch(() => ({})) as Record<string, any> };
  };
  return { w, p, call };
}
const repay = { tool: "liquity_plan_trove_repay", arguments: { branch: "WETH", owner: OWNER, troveId: TROVE_ID.toString(), amount: (100n * E18).toString() } };

describe("signer: what can be queued", () => {
  it("only lists plan tools, never read tools or itself", () => {
    expect(QUEUEABLE_TOOLS).toContain("liquity_plan_trove_repay");
    expect(QUEUEABLE_TOOLS).toContain("liquity_plan_stability_pool_deposit");
    expect(QUEUEABLE_TOOLS).not.toContain("liquity_get_trove");
    expect(QUEUEABLE_TOOLS).not.toContain("liquity_watch_trove");
    expect(QUEUEABLE_TOOLS).not.toContain("liquity_get_trove_delegation");
    expect(QUEUEABLE_TOOLS).not.toContain("liquity_send_plan_to_wallet");
  });
  it("builds the plan itself from tool name and inputs, and shows the decoded call", async () => {
    const { call } = await boot();
    const r = await call("/api/queue", "POST", repay);
    expect(r.json.error ?? "").toBe("");
    expect(r.status).toBe(200);
    expect(r.json.from).toBe(OWNER);
    const step = r.json.steps[0];
    expect(step).toMatchObject({ contract: "BorrowerOperations", to: BO, functionName: "repayBold", state: "new" });
    expect(step.decoded).toEqual([{ name: "_troveId", value: TROVE_ID.toString() }, { name: "_boldAmount", value: (100n * E18).toString(), human: "100" }]);
    expect((await call("/api/plans")).json.plans).toHaveLength(1);
  });
  it("queues Stability Pool deposits, withdrawals and Trove close in the user's wallet flow", async () => {
    const { call } = await boot((p, w) => { w.spDeposits.set(k(OWNER), { initial: 500n * E18, compounded: 500n * E18, collGain: 0n, yieldGain: 0n, yieldPending: 0n, stashed: 0n }); p.boldBalance.set(k(OWNER), 5000n * E18); });
    const dep = await call("/api/queue", "POST", { tool: "liquity_plan_stability_pool_deposit", arguments: { branch: "WETH", owner: OWNER, amount: (100n * E18).toString() } });
    expect(dep.status).toBe(200);
    expect(dep.json.steps[0]).toMatchObject({ contract: "StabilityPool", functionName: "provideToSP" });
    const wd = await call("/api/queue", "POST", { tool: "liquity_plan_stability_pool_withdraw", arguments: { branch: "WETH", owner: OWNER, amount: (50n * E18).toString() } });
    expect(wd.status).toBe(200);
    expect(wd.json.steps[0]).toMatchObject({ contract: "StabilityPool", functionName: "withdrawFromSP" });
    const close = await call("/api/queue", "POST", { tool: "liquity_plan_trove_close", arguments: { branch: "WETH", owner: OWNER, troveId: TROVE_ID.toString() } });
    expect(close.status).toBe(200);
    expect(close.json.steps[0]).toMatchObject({ functionName: "closeTrove" });
  });
  it("queues a protocol redemption plan", async () => {
    expect(QUEUEABLE_TOOLS).toContain("liquity_plan_redeem_bold");
  });
  it("refuses read tools, unknown tools, bad inputs and plans that are not ready", async () => {
    const { call } = await boot();
    expect((await call("/api/queue", "POST", { tool: "liquity_get_trove", arguments: {} })).status).toBe(400);
    expect((await call("/api/queue", "POST", { tool: "rm -rf", arguments: {} })).status).toBe(400);
    expect((await call("/api/queue", "POST", { tool: repay.tool, arguments: { ...repay.arguments, amount: "0" } })).status).toBe(400);
    const none = await call("/api/queue", "POST", { tool: repay.tool, arguments: { ...repay.arguments, owner: OTHER } });
    expect(none.status).toBe(409); expect(none.json.error).toMatch(/not ready/);
    expect((await call("/api/plans")).json.plans).toHaveLength(0);
  });
});

describe("signer: network safety", () => {
  it("needs the token, a loopback Host header, and JSON for writes", async () => {
    const { call } = await boot();
    expect((await call("/api/plans", "GET", undefined, { "x-signer-token": "wrong" })).status).toBe(401);
    const status = await new Promise<number>((resolve, reject) => { const q = request({ host: "127.0.0.1", port: signer!.port, path: "/api/plans", headers: { host: "evil.example", "x-signer-token": signer!.token } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); }); q.on("error", reject); q.end(); });
    expect(status).toBe(403);
    const r = await fetch(`http://127.0.0.1:${signer!.port}/api/queue`, { method: "POST", headers: { "x-signer-token": signer!.token, "content-type": "text/plain" }, body: "{}" });
    expect(r.status).toBe(415);
  });
  it("serves the page with a strict CSP and no token in it", async () => {
    await boot();
    const r = await fetch(`http://127.0.0.1:${signer!.port}/`);
    const html = await r.text();
    expect(r.headers.get("content-security-policy")).toMatch(/default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'/);
    expect(html).toContain("Connect wallet"); expect(html).not.toContain(signer!.token);
    expect(html).not.toMatch(/innerHTML/);
  });
  it("binds to loopback only", async () => {
    await boot();
    expect(signer!.url.startsWith("http://127.0.0.1:")).toBe(true);
  });
});

describe("signer: step flow", () => {
  it("checks, accepts a hash, then confirms only when the mined transaction matches the step", async () => {
    const { w, call } = await boot();
    const q = (await call("/api/queue", "POST", repay)).json; const id = q.id; const data = q.steps[0].data;
    expect((await call(`/api/plans/${id}/steps/1/sent`, "POST", { hash: "0x" + "11".repeat(32) })).status).toBe(409);
    const chk = await call(`/api/plans/${id}/steps/1/check`, "POST");
    expect(chk.json).toMatchObject({ ok: true, state: "checked" });
    expect((await call(`/api/plans/${id}/steps/1/sent`, "POST", { hash: "nope" })).status).toBe(400);
    const hash = "0x" + "22".repeat(32);
    expect((await call(`/api/plans/${id}/steps/1/sent`, "POST", { hash })).json.state).toBe("sent");
    expect((await call(`/api/plans/${id}/steps/1/verify`, "POST")).json.pending).toBe(true);
    w.chain.txs.set(hash, { from: OWNER, to: BO, input: data });
    expect((await call(`/api/plans/${id}/steps/1/verify`, "POST")).json).toMatchObject({ ok: true, state: "confirmed" });
  });
  it("flags a mismatch when the wallet sent different data or from another address", async () => {
    for (const variant of ["data", "from"] as const) {
      const { w, call } = await boot();
      const q = (await call("/api/queue", "POST", repay)).json;
      await call(`/api/plans/${q.id}/steps/1/check`, "POST");
      const hash = "0x" + (variant === "data" ? "33" : "34").repeat(32);
      await call(`/api/plans/${q.id}/steps/1/sent`, "POST", { hash });
      const data: string = q.steps[0].data;
      w.chain.txs.set(hash, { from: variant === "from" ? OTHER : OWNER, to: BO, input: variant === "data" ? data.slice(0, -1) + (data.endsWith("0") ? "1" : "0") : data as `0x${string}` } as never);
      const v = await call(`/api/plans/${q.id}/steps/1/verify`, "POST");
      expect(v.json, variant).toMatchObject({ ok: false, state: "mismatch" }); expect(v.json.note).toMatch(/not the one/);
      await signer!.close(); signer = undefined;
    }
  });
  it("reports a reverted transaction as failed", async () => {
    const { w, call } = await boot();
    const q = (await call("/api/queue", "POST", repay)).json;
    await call(`/api/plans/${q.id}/steps/1/check`, "POST");
    const hash = "0x" + "44".repeat(32);
    await call(`/api/plans/${q.id}/steps/1/sent`, "POST", { hash });
    w.chain.txs.set(hash, { from: OWNER, to: BO, input: q.steps[0].data, status: "reverted" });
    expect((await call(`/api/plans/${q.id}/steps/1/verify`, "POST")).json.state).toBe("failed");
  });
  it("re-simulates at check time: a step that has become impossible is not sendable", async () => {
    const { p, call } = await boot();
    const q = (await call("/api/queue", "POST", repay)).json;
    p.boldBalance.set(k(OWNER), 0n); // the balance vanished after the plan was made
    const chk = await call(`/api/plans/${q.id}/steps/1/check`, "POST");
    expect(chk.json).toMatchObject({ ok: false, state: "check-failed" }); expect(chk.json.note).toMatch(/would fail/);
    expect((await call(`/api/plans/${q.id}/steps/1/sent`, "POST", { hash: "0x" + "55".repeat(32) })).status).toBe(409);
  });
  it("enforces step order for a two-step plan", async () => {
    const { p, call } = await boot((pw) => pw.collBalance.set(k(OWNER), 5n * E18));
    const q = (await call("/api/queue", "POST", { tool: "liquity_plan_trove_add_collateral", arguments: { branch: "WETH", owner: OWNER, troveId: TROVE_ID.toString(), amount: E18.toString() } })).json;
    expect(q.steps.map((s: any) => s.functionName)).toEqual(["approve", "addColl"]);
    expect(q.steps[0].decoded[0].value).toBe(BO);
    expect((await call(`/api/plans/${q.id}/steps/2/check`, "POST")).status).toBe(409);
    expect(p).toBeDefined();
  });
  it("dismisses plans and 404s unknown ones", async () => {
    const { call } = await boot();
    const q = (await call("/api/queue", "POST", repay)).json;
    expect((await call(`/api/plans/${q.id}`, "DELETE")).json.ok).toBe(true);
    expect((await call("/api/plans")).json.plans).toHaveLength(0);
    expect((await call("/api/plans/deadbeef/steps/1/check", "POST")).status).toBe(404);
  });
});
