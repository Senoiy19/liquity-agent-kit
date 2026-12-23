import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { LiquityAgentKitError } from "../core/errors.js";

/** A BOLD-related yield listed by DefiLlama. Third-party data: the kit has not verified or audited any of these venues. */
export interface ExternalYield {
  project: string; symbol: string; pool: string; tvlUsd: number | null;
  apyPercent: number | null; apyBasePercent: number | null; apyRewardPercent: number | null;
  /** Share of the total APY that comes from reward tokens (0..1), null if unknown. Reward-heavy yields tend to fade. */
  rewardShare: number | null;
  thirdParty: true;
}
export interface ExternalYieldOptions {
  fetchImpl?: typeof fetch; url?: string; now?: () => number;
  /** How long a download counts as fresh. Default 10 minutes. */
  cacheMs?: number;
  /** Optional file where the filtered list is kept between runs (small). Used when a fresh download is slow or fails. */
  diskCache?: string;
  /** Give up waiting after this long and use an older copy if there is one (the download keeps going in the background). */
  softDeadlineMs?: number;
  /** Hard limit for the whole download. Default 120 s. */
  downloadTimeoutMs?: number;
}
export interface ExternalYieldResult { data: ExternalYield[]; /** When this copy was downloaded (ms since epoch). */ at: number; /** True when an older copy was used instead of a fresh download. */ stale: boolean }

const DEFAULT_URL = "https://yields.llama.fi/pools";
let mem: { at: number; url: string; data: ExternalYield[] } | undefined;
let inflight: { url: string; promise: Promise<{ at: number; data: ExternalYield[] }> } | undefined;
import { homedir } from "node:os";
import { join } from "node:path";
/** Where the scripts keep the small filtered copy of the DefiLlama list (inside the user's own home folder). */
export const defaultYieldCachePath = (): string => join(homedir(), ".liquity-agent-kit", "external-yields.json");
let defaults: ExternalYieldOptions = {};
/** Process-wide defaults (e.g. the disk cache file) for every later call, so tools that call this indirectly use them too. */
export const configureExternalYields = (o: ExternalYieldOptions) => { defaults = { ...o }; };
export const clearExternalYieldCache = () => { mem = undefined; inflight = undefined; defaults = {}; };

const text = (v: unknown, max = 60): string => (typeof v === "string" ? v : "").replace(/[^\x20-\x7e]/g, "").slice(0, max);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= -1e6 && v <= 1e9 ? v : null);

/**
 * Keeps only Ethereum pools whose symbol contains BOLD (or looks like sBOLD). Liquity's own listings (liquity-v1/v2) are dropped:
 * the Stability Pools are already read on-chain, and its collateral totals are not yields. Entries with no positive yield are
 * dropped too. All fields are sanitised: the response is data, never instructions.
 */
export function parseDefiLlamaPools(raw: unknown): ExternalYield[] {
  const list = (raw as { data?: unknown })?.data;
  if (!Array.isArray(list)) throw new LiquityAgentKitError("RPC_READ_FAILED", "DefiLlama returned an unexpected format.");
  const out: ExternalYield[] = [];
  for (const p of list as Array<Record<string, unknown>>) {
    if (!p || p.chain !== "Ethereum") continue;
    const project = text(p.project), symbol = text(p.symbol);
    if (/^liquity-v[12]$/i.test(project)) continue;
    // Venues that exist only on other chains (Aerodrome is Base, Velodrome is Optimism) are sometimes listed under Ethereum; they cannot be used with an Ethereum wallet.
    if (/^(aero|aerodrome|velodrome)/i.test(project)) continue;
    if (!(/(^|[^a-z])bold([^a-z]|$)/i.test(symbol) || /sbold/i.test(symbol))) continue;
    const apy = num(p.apy), base = num(p.apyBase), reward = num(p.apyReward);
    if (apy === null || apy <= 0) continue;
    out.push({ project, symbol, pool: text(p.pool, 80), tvlUsd: num(p.tvlUsd), apyPercent: apy, apyBasePercent: base, apyRewardPercent: reward, rewardShare: apy && apy > 0 && reward !== null ? Math.min(1, Math.max(0, reward / apy)) : null, thirdParty: true });
  }
  return out.sort((a, b) => (b.tvlUsd ?? 0) - (a.tvlUsd ?? 0)).slice(0, 100);
}

function readDisk(file: string | undefined, url: string): { at: number; data: ExternalYield[] } | undefined {
  if (!file) return undefined;
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { at?: unknown; url?: unknown; data?: unknown };
    if (typeof j.at !== "number" || j.url !== url || !Array.isArray(j.data)) return undefined;
    // Re-run the sanitiser over what was stored: the file is not trusted either.
    return { at: j.at, data: parseDefiLlamaPools({ data: (j.data as ExternalYield[]).map((d) => ({ chain: "Ethereum", project: d.project, symbol: d.symbol, pool: d.pool, tvlUsd: d.tvlUsd, apy: d.apyPercent, apyBase: d.apyBasePercent, apyReward: d.apyRewardPercent })) }) };
  } catch { return undefined; }
}
function writeDisk(file: string | undefined, url: string, at: number, data: ExternalYield[]) {
  if (!file) return;
  try { mkdirSync(dirname(file), { recursive: true }); const tmp = `${file}.tmp`; writeFileSync(tmp, JSON.stringify({ at, url, data }), { mode: 0o600 }); renameSync(tmp, file); } catch { /* best effort */ }
}

async function download(o: ExternalYieldOptions, url: string) {
  let res: Response;
  const timeout = o.downloadTimeoutMs ?? 120_000;
  try { res = await (o.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(timeout) }); }
  catch { throw new LiquityAgentKitError("RPC_READ_FAILED", "Could not reach DefiLlama (network error or timeout)."); }
  if (!res.ok) throw new LiquityAgentKitError("RPC_READ_FAILED", `DefiLlama returned HTTP ${res.status}.`);
  let body: unknown;
  try { body = await res.json(); } catch { throw new LiquityAgentKitError("RPC_READ_FAILED", "The DefiLlama download was cut off or was not valid JSON (it is a large file; a slow connection can time out)."); }
  const data = parseDefiLlamaPools(body), at = (o.now ?? Date.now)();
  mem = { at, url, data }; writeDisk(o.diskCache, url, at, data);
  return { at, data };
}

/**
 * Free public yield list (no key). Order of preference: fresh memory copy, fresh disk copy, a new download. With `softDeadlineMs`
 * a slow download does not hold the caller up: an older copy is returned (stale) or an error says it is still loading, and the
 * download finishes in the background for next time.
 */
export async function fetchExternalYieldsDetailed(opts: ExternalYieldOptions = {}): Promise<ExternalYieldResult> {
  const o = { ...defaults, ...opts };
  const now = (o.now ?? Date.now)(), url = o.url ?? DEFAULT_URL, fresh = o.cacheMs ?? 600_000;
  if (mem && mem.url === url && now - mem.at < fresh) return { data: mem.data, at: mem.at, stale: false };
  const disk = readDisk(o.diskCache, url);
  if (disk && now - disk.at < fresh) { mem = { ...disk, url }; return { ...disk, stale: false }; }
  if (!inflight || inflight.url !== url) {
    const promise = download(o, url).finally(() => { inflight = undefined; });
    promise.catch(() => {}); // a background failure must never crash the process
    inflight = { url, promise };
  }
  const old = (mem && mem.url === url ? mem : undefined) ?? disk;
  if (o.softDeadlineMs === undefined) return { ...(await inflight.promise), stale: false };
  const waited = await Promise.race([inflight.promise.then((r) => ({ r }), (e: unknown) => ({ e })), new Promise<"slow">((res) => setTimeout(() => res("slow"), o.softDeadlineMs).unref())]);
  if (waited !== "slow" && "r" in waited) return { ...waited.r, stale: false };
  if (old) return { data: old.data, at: old.at, stale: true };
  if (waited !== "slow") throw (waited as { e: unknown }).e;
  throw new LiquityAgentKitError("RPC_READ_FAILED", "The outside-yield list is still downloading (it is large). Ask again in a minute and it will be ready.");
}
export async function fetchExternalYields(o: ExternalYieldOptions = {}): Promise<ExternalYield[]> { return (await fetchExternalYieldsDetailed(o)).data; }
