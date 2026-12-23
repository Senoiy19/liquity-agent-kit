import { getAddress } from "viem";
import { LiquityAgentKitError } from "../core/errors.js";
import { LIQUITY_V2_MAINNET } from "./deployments.js";

/** BOLD's market price from DefiLlama's free coin-price API (an aggregate of onchain venues, not a quote you can trade at). */
export interface BoldMarketPrice { priceUsd: number; /** Unix seconds of the observation. */ timestamp: number; source: "defillama-coins"; confidence: number | null }
export interface MarketPriceOptions { fetchImpl?: typeof fetch; now?: () => number; cacheMs?: number; baseUrl?: string }

let cache: { at: number; value: BoldMarketPrice } | undefined;
export const clearMarketPriceCache = () => { cache = undefined; };

export async function fetchBoldMarketPrice(o: MarketPriceOptions = {}): Promise<BoldMarketPrice> {
  const now = (o.now ?? Date.now)();
  if (cache && now - cache.at < (o.cacheMs ?? 60_000)) return cache.value;
  const key = `ethereum:${getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address)}`;
  let res: Response;
  try { res = await (o.fetchImpl ?? fetch)(`${o.baseUrl ?? "https://coins.llama.fi"}/prices/current/${key}?searchWidth=4h`, { signal: AbortSignal.timeout(20_000) }); }
  catch { throw new LiquityAgentKitError("RPC_READ_FAILED", "Could not reach DefiLlama for the BOLD price (network error or timeout)."); }
  if (!res.ok) throw new LiquityAgentKitError("RPC_READ_FAILED", `DefiLlama's price API returned HTTP ${res.status}.`);
  const body = await res.json().catch(() => null) as { coins?: Record<string, { price?: unknown; timestamp?: unknown; confidence?: unknown }> } | null;
  const c = body?.coins?.[key] ?? Object.entries(body?.coins ?? {}).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1];
  const price = c?.price, ts = c?.timestamp;
  if (typeof price !== "number" || !Number.isFinite(price)) throw new LiquityAgentKitError("RPC_READ_FAILED", "DefiLlama returned no usable BOLD price.");
  // BOLD is a USD stablecoin: a figure far from $1 is far more likely a data error than a real price.
  if (price < 0.5 || price > 1.5) throw new LiquityAgentKitError("RPC_READ_FAILED", `DefiLlama returned an implausible BOLD price (${price}); ignoring it.`);
  const value: BoldMarketPrice = { priceUsd: price, timestamp: typeof ts === "number" && Number.isFinite(ts) ? ts : Math.floor(now / 1000), source: "defillama-coins", confidence: typeof c?.confidence === "number" ? c.confidence : null };
  cache = { at: now, value };
  return value;
}
