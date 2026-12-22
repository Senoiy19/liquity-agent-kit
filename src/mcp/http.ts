/**
 * Public, stateless Streamable-HTTP MCP server. Anyone's agent can connect to /mcp and use the kit's reads and UNSIGNED plans;
 * the user's own wallet signs, so the server holds no keys and cannot move funds. The operator's RPC key stays on the server.
 *
 * Protections: per-client token bucket (heavy tools cost more), global concurrency cap, per-call timeout, body size cap,
 * short read cache, clamped scan sizes, URL scrubbing of every error, no argument logging, optional bearer token, and the
 * local wallet-signer bridge tool is never exposed. TLS and the public hostname belong to your reverse proxy.
 */
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { PublicClient } from "viem";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { executeTool, getAgentTool, type ToolOutcome } from "../agent-tools/tools.js";
import { createLiquityMcpServer, exposedTools } from "./server.js";

export const PUBLIC_EXCLUDED_TOOLS = ["liquity_send_plan_to_wallet"] as const;
/** Tools that fan out many RPC calls; they cost more of a client's budget. */
export const HEAVY_TOOLS = new Set(["liquity_get_position_advice", "liquity_get_yield_overview", "liquity_analyze_branch_interest_rates", "liquity_get_wallet_troves", "liquity_get_wallet_trove_details", "liquity_plan_redeem_bold", "liquity_analyze_bold_routes", "liquity_get_branch_history", "liquity_get_trove_history"]);
const MAX_SCAN_TROVES = 3000;

export interface HttpMcpOptions {
  client: PublicClient; port?: number; host?: string; version?: string;
  /** Time limit for a heavy tool in ms (default 120000); other calls get callTimeoutMs. */
  heavyTimeoutMs?: number;
  /** Requests per minute per client (default 60). A heavy tool costs 5. */
  ratePerMinute?: number; maxConcurrent?: number; callTimeoutMs?: number; cacheMs?: number; maxBodyBytes?: number;
  /** Trust X-Forwarded-For (only behind your own reverse proxy). */
  trustProxy?: boolean; authToken?: string; now?: () => number;
}
export interface HttpMcpHandle { port: number; close(): Promise<void> }

export const scrub = (s: string): string => s.replace(/https?:\/\/\S+/gi, "<url>").replace(/0x[0-9a-fA-F]{64,}/g, "<hex>").slice(0, 500);
const fail = (code: string, message: string): ToolOutcome => ({ ok: false, error: { code: code as never, message } });

/** Token bucket per client key. Exposed for tests. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly perMinute: number, private readonly now: () => number = Date.now) {}
  take(key: string, cost: number): boolean {
    const t = this.now(), b = this.buckets.get(key) ?? { tokens: this.perMinute, at: t };
    b.tokens = Math.min(this.perMinute, b.tokens + ((t - b.at) / 60_000) * this.perMinute); b.at = t;
    const ok = b.tokens >= cost; if (ok) b.tokens -= cost;
    this.buckets.set(key, b);
    if (this.buckets.size > 10_000) for (const [k, v] of this.buckets) if (t - v.at > 120_000) this.buckets.delete(k);
    return ok;
  }
}

export async function startHttpMcp(o: HttpMcpOptions): Promise<HttpMcpHandle> {
  const now = o.now ?? Date.now, limiter = new RateLimiter(o.ratePerMinute ?? 60, now), maxConcurrent = o.maxConcurrent ?? 8;
  const cache = new Map<string, { at: number; outcome: ToolOutcome }>(), inflight = { n: 0 };
  const version = o.version ?? "0.16.1", maxBody = o.maxBodyBytes ?? 256 * 1024;
  const tools = exposedTools(o.client, PUBLIC_EXCLUDED_TOOLS);

  /** The per-request runner. `clientKey` is the caller's address (never logged or returned). */
  const runner = (clientKey: string) => async (name: string, rawArgs: Record<string, unknown>): Promise<ToolOutcome> => {
    const tool = getAgentTool(name);
    if (!tool) return fail("UNKNOWN_TOOL", `Unknown tool: ${name}.`);
    if (!limiter.take(clientKey, HEAVY_TOOLS.has(name) ? 5 : 1)) return fail("RATE_LIMITED", "Too many requests. Please slow down and try again in a minute.");
    const args = { ...rawArgs };
    if (name === "liquity_analyze_branch_interest_rates") { const m = args.maxTroves === undefined ? undefined : Number(args.maxTroves); if (m === undefined || !(m <= MAX_SCAN_TROVES)) args.maxTroves = String(MAX_SCAN_TROVES); }
    const cacheable = tool.group !== "plan" && args.blockNumber === undefined, key = `${name}:${JSON.stringify(args)}`;
    if (cacheable) { const hit = cache.get(key); if (hit && now() - hit.at < (o.cacheMs ?? 15_000)) return hit.outcome; }
    if (inflight.n >= maxConcurrent) return fail("RATE_LIMITED", "The server is busy. Please retry in a few seconds.");
    inflight.n++;
    try {
      const outcome = await Promise.race([
        executeTool(name, args, { client: o.client }),
        new Promise<ToolOutcome>((resolve) => setTimeout(() => resolve(fail("RPC_READ_FAILED", "The request took too long and was cancelled.")), (HEAVY_TOOLS.has(name) ? (o.heavyTimeoutMs ?? 120_000) : (o.callTimeoutMs ?? 60_000))).unref())
      ]);
      const safe: ToolOutcome = outcome.ok ? outcome : { ok: false, error: { ...outcome.error, message: scrub(outcome.error.message) } };
      if (cacheable && safe.ok) { cache.set(key, { at: now(), outcome: safe }); if (cache.size > 500) cache.delete(cache.keys().next().value as string); }
      return safe;
    } finally { inflight.n--; }
  };

  const clientKey = (req: IncomingMessage) => (o.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim() : undefined) || req.socket.remoteAddress || "unknown";
  const send = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store", ...extra }); res.end(JSON.stringify(body)); };
  const authorised = (req: IncomingMessage) => {
    if (!o.authToken) return true;
    const got = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "")), want = Buffer.from(o.authToken);
    return got.length === want.length && timingSafeEqual(got, want);
  };
  const readBody = (req: IncomingMessage) => new Promise<string | null>((resolve) => {
    const chunks: Buffer[] = []; let n = 0, over = false;
    // Keep draining (without storing) so the 413 can be delivered; the connection is closed afterwards.
    req.on("data", (c: Buffer) => { n += c.length; if (n > maxBody) over = true; else if (!over) chunks.push(c); });
    req.on("end", () => resolve(over ? null : Buffer.concat(chunks).toString("utf8"))); req.on("error", () => resolve(null));
  });

  const server: HttpServer = createServer(async (req, res) => {
    try {
      const path = (req.url ?? "/").split("?")[0];
      if (req.method === "OPTIONS") { res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type, authorization, mcp-protocol-version, accept", "access-control-max-age": "600" }); res.end(); return; }
      if (path === "/healthz") return send(res, 200, { ok: true });
      if (path === "/" || path === "/info") return send(res, 200, { name: "liquity-agent-kit", version, unofficial: true, mcpEndpoint: "/mcp", transport: "streamable-http (stateless)", tools: tools.map((t) => t.name), note: "Reads and UNSIGNED transaction plans only. This server holds no keys and cannot send transactions; your own wallet signs. Unofficial and not audited; not affiliated with Liquity." });
      if (path !== "/mcp") return send(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
      if (!authorised(req)) return send(res, 401, { error: "Missing or wrong bearer token." }, { "www-authenticate": "Bearer" });
      if (req.method !== "POST") return send(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. POST JSON-RPC to /mcp." }, id: null }, { allow: "POST" });
      if (!/application\/json/i.test(String(req.headers["content-type"] ?? ""))) return send(res, 415, { error: "Content-Type must be application/json." });
      const text = await readBody(req);
      if (text === null) return send(res, 413, { error: `Request body too large (limit ${maxBody} bytes).` }, { connection: "close" });
      let body: unknown; try { body = JSON.parse(text); } catch { return send(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }); }
      const mcp = createLiquityMcpServer({ client: o.client, version, excludeTools: PUBLIC_EXCLUDED_TOOLS, execute: runner(clientKey(req)) });
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      res.on("close", () => { void transport.close(); void mcp.close(); });
      res.setHeader("access-control-allow-origin", "*");
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch { if (!res.headersSent) send(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null }); else res.end(); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(o.port ?? 3000, o.host ?? "127.0.0.1", resolve); });
  return { port: (server.address() as AddressInfo).port, close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}
