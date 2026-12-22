import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { RateLimiter, scrub, startHttpMcp, type HttpMcpHandle } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { makeWorld, OWNER } from "./helpers/world.js";

let h: HttpMcpHandle | undefined;
afterEach(async () => { await h?.close(); h = undefined; });
const boot = async (extra: Partial<Parameters<typeof startHttpMcp>[0]> = {}) => { const w = makeWorld(); addPlanWorld(w); h = await startHttpMcp({ client: w.chain.client(), port: 0, ...extra }); return `http://127.0.0.1:${h.port}`; };
const rpc = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const call = (name: string, args: unknown = {}, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const text = async (r: Response) => JSON.parse(((await r.json()) as any).result.content[0].text);

describe("public HTTP MCP", () => {
  it("works with the real MCP client, lists tools without the signer bridge, and runs a read", async () => {
    const url = await boot();
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("liquity_plan_redeem_bold"); expect(names).toContain("liquity_get_yield_overview");
    expect(names).not.toContain("liquity_send_plan_to_wallet");
    const r = await c.callTool({ name: "liquity_get_bold_token_info", arguments: {} });
    expect(JSON.parse((r.content as any)[0].text)).toMatchObject({ ok: true });
    await c.close();
  });
  it("refuses to run the hidden signer tool even if called by name", async () => {
    const url = await boot();
    const out = await text(await rpc(url, call("liquity_send_plan_to_wallet", { planTool: "liquity_plan_trove_close", arguments: "{}" })));
    expect(out.ok).toBe(false); expect(out.error.code).toBe("UNKNOWN_TOOL");
  });
  it("serves info and health, 404s elsewhere, 405 on GET /mcp", async () => {
    const url = await boot();
    expect(await (await fetch(`${url}/healthz`)).json()).toEqual({ ok: true });
    const info = await (await fetch(`${url}/`)).json() as any;
    expect(info.mcpEndpoint).toBe("/mcp"); expect(info.note).toMatch(/holds no keys/); expect(info.tools).not.toContain("liquity_send_plan_to_wallet");
    expect((await fetch(`${url}/nope`)).status).toBe(404);
    expect((await fetch(`${url}/mcp`)).status).toBe(405);
  });
  it("rejects bad content type, bad JSON and oversized bodies", async () => {
    const url = await boot({ maxBodyBytes: 1000 });
    expect((await fetch(`${url}/mcp`, { method: "POST", headers: { "content-type": "text/plain" }, body: "x" })).status).toBe(415);
    expect((await rpc(url, "{nope")).status).toBe(400);
    expect((await rpc(url, JSON.stringify({ pad: "x".repeat(5000) }))).status).toBe(413);
  });
  it("rate limits per client, charging heavy tools more", async () => {
    const url = await boot({ ratePerMinute: 6, cacheMs: 0 });
    expect((await text(await rpc(url, call("liquity_get_yield_overview", { includeOutside: "false" })))).ok).toBe(true); // cost 5
    expect((await text(await rpc(url, call("liquity_get_yield_overview", { includeOutside: "false" }, 2)))).error.code).toBe("RATE_LIMITED");
  });
  it("requires the bearer token when configured", async () => {
    const url = await boot({ authToken: "s3cret" });
    expect((await rpc(url, call("liquity_get_bold_token_info"))).status).toBe(401);
    expect((await rpc(url, call("liquity_get_bold_token_info"), { authorization: "Bearer wrong!" })).status).toBe(401);
    expect((await rpc(url, call("liquity_get_bold_token_info"), { authorization: "Bearer s3cret" })).status).toBe(200);
  });
  it("scrubs RPC URLs from errors and serves plans for anyone (unsigned)", async () => {
    expect(scrub("failed at https://eth-mainnet.g.alchemy.com/v2/KEY123 now")).toBe("failed at <url> now");
    const url = await boot();
    const out = await text(await rpc(url, call("liquity_plan_stability_pool_deposit", { branch: "WETH", owner: OWNER, amount: "1" })));
    expect(out.ok).toBe(true); expect(JSON.stringify(out)).not.toMatch(/privateKey|mnemonic/i);
  });
  it("answers CORS preflight", async () => {
    const url = await boot();
    const r = await fetch(`${url}/mcp`, { method: "OPTIONS" });
    expect(r.status).toBe(204); expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("rate limiter", () => {
  it("refills over time and tracks clients separately", () => {
    let t = 0; const l = new RateLimiter(60, () => t);
    for (let i = 0; i < 60; i++) expect(l.take("a", 1)).toBe(true);
    expect(l.take("a", 1)).toBe(false); expect(l.take("b", 1)).toBe(true);
    t = 2000; expect(l.take("a", 1)).toBe(true);
  });
});
