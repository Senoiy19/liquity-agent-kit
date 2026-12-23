/**
 * Public HTTP MCP server (reads + unsigned plans, no keys). Usage:
 *   ETH_RPC_URL=https://... npm run mcp:http -- [--port 3000] [--host 127.0.0.1] [--trust-proxy]
 * Defaults to 127.0.0.1. To serve the public, run it behind a reverse proxy that terminates TLS (Caddy, nginx, Cloudflare) and
 * pass --host 0.0.0.0 --trust-proxy. Optional MCP_AUTH_TOKEN makes it private (clients send Authorization: Bearer <token>).
 * Limits: MCP_HEAVY_TIMEOUT_SECONDS (120), MCP_RATE_PER_MINUTE (default 60), MCP_MAX_CONCURRENT (8), MCP_CACHE_SECONDS (15).
 */
import { configureExternalYields, createLiquityClient, defaultYieldCachePath, startHttpMcp } from "../src/index.js";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : undefined; };
const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl) { console.error("Set ETH_RPC_URL first (see README Quick start)."); process.exit(2); }
configureExternalYields({ diskCache: defaultYieldCachePath() });
const client = createLiquityClient({ rpcUrl });
if ((await client.getChainId()) !== 1) { console.error("Your RPC is not on Ethereum mainnet."); process.exit(1); }
const num = (v: string | undefined, d: number) => (v !== undefined && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const h = await startHttpMcp({
  client, port: num(arg("--port") ?? process.env.PORT, 3000), host: arg("--host") ?? "127.0.0.1", trustProxy: process.argv.includes("--trust-proxy"),
  heavyTimeoutMs: num(process.env.MCP_HEAVY_TIMEOUT_SECONDS, 120) * 1000, ratePerMinute: num(process.env.MCP_RATE_PER_MINUTE, 60), maxConcurrent: num(process.env.MCP_MAX_CONCURRENT, 8), cacheMs: num(process.env.MCP_CACHE_SECONDS, 15) * 1000,
  ...(process.env.MCP_AUTH_TOKEN ? { authToken: process.env.MCP_AUTH_TOKEN } : {})
});
console.log(`Liquity MCP (HTTP) listening on port ${h.port}. Endpoint: /mcp. ${process.env.MCP_AUTH_TOKEN ? "Bearer token required." : "PUBLIC: no token required."}`);
process.on("SIGINT", () => void h.close().then(() => process.exit(0)));
