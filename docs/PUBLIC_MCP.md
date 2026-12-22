# Public HTTP MCP server

Lets anyone's AI agent (Claude, ChatGPT-style clients, your own bots) use the kit over the internet: Liquity V2 reads, yield and position advice, and **unsigned** transaction plans. The user's own wallet signs. The server holds no keys, signs nothing and cannot move funds.

```
Any MCP client  --HTTPS-->  your reverse proxy (TLS)  -->  npm run mcp:http  -->  your RPC (free tier is fine)
```

## Run it
```
ETH_RPC_URL=https://...  npm run mcp:http -- --port 3000                     # local, 127.0.0.1 only
ETH_RPC_URL=https://...  npm run mcp:http -- --host 0.0.0.0 --trust-proxy    # behind your proxy, serving the public
```
Endpoint: `POST /mcp` (stateless Streamable HTTP, JSON responses). `GET /` describes the server, `GET /healthz` for monitoring.

Minimal Caddy proxy (TLS handled for you):
```
mcp.example.com {
  reverse_proxy 127.0.0.1:3000
}
```
Connect from a client by adding `https://mcp.example.com/mcp` as a remote MCP server.

## Settings (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `MCP_RATE_PER_MINUTE` | 60 | Budget per client address. Heavy tools (yield advice, history, wallet scans, interest-rate scans) cost 5. |
| `MCP_MAX_CONCURRENT` | 8 | Calls running at once; extra calls get a "busy" error. |
| `MCP_HEAVY_TIMEOUT_SECONDS` | 120 | Time limit for heavy tools (other calls: 60 s). |
| `MCP_CACHE_SECONDS` | 15 | Identical read calls are answered from memory for this long (protects your RPC quota). |
| `MCP_AUTH_TOKEN` | none | If set, clients must send `Authorization: Bearer <token>`. Use it for a private deployment. |

## What is and is not exposed
- 43 tools: reads, calculations, yield overview/advice, and unsigned plans (including redemption). 
- **Not exposed:** `liquity_send_plan_to_wallet` (it talks to a signer on the user's own computer; it makes no sense on a server). Calling it by name returns "unknown tool".
- Plans come back as JSON (target contract, encoded call data, simulation). The user takes them to their wallet. For a friendlier flow, run the local signer or agent on the user's own machine.

## Protections built in
Per-client rate limit, global concurrency cap, 60-second call timeout, 256 KB body cap, clamped scan sizes (interest-rate scans stop at 3000 Troves), read cache, every error scrubbed of URLs (so your RPC key cannot leak), no request arguments logged, constant-time token check, CORS open for browser-based clients.

## Before you go public
- Use a **dedicated** RPC key with its own quota. A free Alchemy key will run out if the server becomes popular; raise the limits only after watching usage.
- Put it behind TLS and a proxy that adds your own abuse protection (Cloudflare etc.). `--trust-proxy` makes the rate limiter use `X-Forwarded-For`; only enable it behind a proxy you control, or clients can spoof their address.
- Say plainly on your page that it is unofficial, unaudited and not financial advice, as `GET /` does.
- The yield numbers are estimates and outside venues are third-party data (DefiLlama): the server fetches that list from `yields.llama.fi`.
