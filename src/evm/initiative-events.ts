/**
 * Finds newly registered Governance initiatives by reading the Governance contract's logs in small block ranges. The contract
 * keeps no list of initiatives, so this is the only way to discover them. Free RPC plans cap eth_getLogs ranges (Alchemy Free: 10
 * blocks), so the scan is incremental: it only looks FORWARD from a saved block, in tiny chunks, with a request budget per run.
 * Initiatives registered before the first run are not found; supply those addresses by hand.
 */
import { decodeEventLog, getAddress, parseAbi, toEventSelector, type Address, type PublicClient } from "viem";
import { LiquityAgentKitError } from "../core/errors.js";
import { governanceReadAbi } from "../abis/governance.js";
import { LIQUITY_V2_MAINNET } from "./deployments.js";

// The deployed contract may or may not carry the hook-status field; both shapes share a name but have different topic hashes.
const VARIANTS = [
  parseAbi(["event RegisterInitiative(address initiative, address registrant, uint256 atEpoch, uint8 hookStatus)"]),
  parseAbi(["event RegisterInitiative(address initiative, address registrant, uint256 atEpoch)"])
] as const;
const SELECTORS = new Set(VARIANTS.map((v) => toEventSelector(v[0]).toLowerCase()));

export interface RegisteredInitiative { initiative: Address; registrant: Address; atEpoch: bigint; blockNumber: bigint }
export interface InitiativeScan {
  found: RegisteredInitiative[];
  /** Last block fully scanned; save it and continue from the next one. */
  scannedTo: bigint;
  requests: number; logsSeen: number;
  /** Logs that looked like Governance events but were not recognised as registrations. Useful for diagnosing a changed event shape. */
  otherEventTopics: string[];
  /** Every address-shaped value in any Governance log (event shape does not matter). Ask the contract which of them are registered initiatives with `resolveRegisteredInitiatives`. */
  addressesSeen: Address[];
  /** True when the scan stopped before reaching `toBlock` (budget used up or the RPC kept refusing). */
  behind: boolean;
  /** Set when the RPC rate-limited the scan even after retries; progress so far is kept in `scannedTo`. */
  error: string | null;
}
export interface InitiativeScanOptions {
  /** Largest block range the RPC accepts per request. Default 10 (free plans). */
  maxRange?: number; /** Request budget for this run. Default 200 (2,000 blocks at range 10). */ maxRequests?: number; /** Requests in flight at once. Default 2 (free plans reject bursts). */ concurrency?: number;
  /** Retries after a rate-limit answer (HTTP 429), with a growing wait. Default 5. */ retries?: number;
  /** Waits for the given milliseconds; replaceable in tests. */ sleep?: (ms: number) => Promise<void>;
}

export function decodeRegistration(log: { data: `0x${string}`; topics: readonly `0x${string}`[]; blockNumber: bigint | null }): RegisteredInitiative | null {
  if (!log.topics[0] || !SELECTORS.has(log.topics[0].toLowerCase())) return null;
  for (const abi of VARIANTS) {
    try {
      const d = decodeEventLog({ abi, data: log.data, topics: log.topics as [`0x${string}`, ...`0x${string}`[]] });
      const a = d.args as unknown as { initiative: string; registrant: string; atEpoch: bigint };
      return { initiative: getAddress(a.initiative), registrant: getAddress(a.registrant), atEpoch: a.atEpoch, blockNumber: log.blockNumber ?? 0n };
    } catch { /* try the next shape */ }
  }
  return null;
}

export async function scanInitiativeRegistrations(client: PublicClient, fromBlock: bigint, toBlock: bigint, o: InitiativeScanOptions = {}): Promise<InitiativeScan> {
  const range = BigInt(o.maxRange ?? 10), budget = o.maxRequests ?? 200, conc = Math.max(1, o.concurrency ?? 2), sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))), retries = o.retries ?? 5;
  if (range < 1n || range > 100_000n) throw new LiquityAgentKitError("INVALID_INPUT", "maxRange must be between 1 and 100000.");
  if (fromBlock > toBlock) return { found: [], scannedTo: toBlock, requests: 0, logsSeen: 0, otherEventTopics: [], addressesSeen: [], behind: false, error: null };
  const gov = getAddress(LIQUITY_V2_MAINNET.shared.governance.address);
  const chunks: Array<[bigint, bigint]> = [];
  for (let s = fromBlock; s <= toBlock && chunks.length < budget; s += range) chunks.push([s, s + range - 1n > toBlock ? toBlock : s + range - 1n]);
  const found: RegisteredInitiative[] = [], other = new Set<string>(); const seen = new Set<Address>(); let logsSeen = 0, doneUpTo = fromBlock - 1n, error: string | null = null, requests = 0;
  const isRateLimit = (e: unknown) => /429|rate.?limit|too many requests|compute units|throughput|capacity/i.test(`${(e as Error).message} ${(e as { details?: string }).details ?? ""} ${(e as { status?: number }).status ?? ""}`);
  const fetchChunk = async (f: bigint, t: bigint) => {
    for (let attempt = 0; ; attempt++) {
      requests++;
      try { return await client.getLogs({ address: gov, fromBlock: f, toBlock: t }); }
      catch (e) {
        if (isRateLimit(e)) { if (attempt < retries) { await sleep(Math.min(8000, 500 * 2 ** attempt)); continue; } throw Object.assign(new Error("rate limited"), { rateLimited: true }); }
        throw new LiquityAgentKitError("RPC_READ_FAILED", `Could not read Governance logs for blocks ${f}-${t}: ${(e as Error).message.replace(/https?:\/\/\S+/g, "<url>").slice(0, 200)}. If your RPC plan limits log ranges, lower maxRange.`);
      }
    }
  };
  for (let i = 0; i < chunks.length; i += conc) {
    const batch = chunks.slice(i, i + conc);
    let results: Awaited<ReturnType<typeof fetchChunk>>[];
    try { results = await Promise.all(batch.map(([f, t]) => fetchChunk(f, t))); }
    catch (e) {
      if ((e as { rateLimited?: boolean }).rateLimited) { error = "The RPC kept rate-limiting the scan (HTTP 429), so it stopped early. Progress so far is kept; the rest follows on the next run. A paid key or a lower request rate avoids this."; break; }
      throw e;
    }
    for (const logs of results) for (const l of logs) {
      logsSeen++;
      for (const a of addressWords([...l.topics.slice(1), ...wordsOf(l.data)])) if (seen.size < 500) seen.add(a);
      const r = decodeRegistration(l as never);
      if (r) found.push(r); else if (l.topics[0]) other.add(l.topics[0]);
    }
    doneUpTo = batch[batch.length - 1]![1];
  }
  return { found, scannedTo: doneUpTo, requests, logsSeen, otherEventTopics: [...other].slice(0, 10), addressesSeen: [...seen], behind: doneUpTo < toBlock, error };
}

const wordsOf = (data: string): string[] => { const h = data.startsWith("0x") ? data.slice(2) : data; const out: string[] = []; for (let i = 0; i + 64 <= h.length; i += 64) out.push(`0x${h.slice(i, i + 64)}`); return out; };
/**
 * Address-shaped 32-byte words: twelve zero bytes of padding, then a 20-byte value whose first four bytes are not all zero. Amounts,
 * epochs and small numbers never pass this test; a real address fails it with probability 2^-32. A few vote-weight values can still
 * pass, which is harmless: each candidate is checked with the contract before anything is reported.
 */
export function addressWords(words: readonly string[]): Address[] {
  const out: Address[] = [];
  for (const w of words) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(w) || !/^0x0{24}/.test(w) || /^0x0{24}0{8}/.test(w)) continue;
    out.push(getAddress(`0x${w.slice(26)}`));
  }
  return out;
}

/** Governance stores this value for an initiative that was registered and later unregistered. */
export const UNREGISTERED_INITIATIVE = 2n ** 256n - 1n;
export interface ResolvedInitiative { initiative: Address; registeredAtEpoch: bigint }
/** Asks Governance `registeredInitiatives(address)` for each candidate (up to `limit`). Addresses that were never registered, or were unregistered later (the contract stores the maximum number for those), are returned in `notInitiatives` so callers can remember them. */
export async function resolveRegisteredInitiatives(client: PublicClient, candidates: readonly Address[], o: { blockNumber?: bigint; limit?: number } = {}): Promise<{ registered: ResolvedInitiative[]; notInitiatives: Address[]; unchecked: number }> {
  const gov = getAddress(LIQUITY_V2_MAINNET.shared.governance.address), list = candidates.slice(0, o.limit ?? 60);
  const registered: ResolvedInitiative[] = [], notInitiatives: Address[] = [];
  for (let i = 0; i < list.length; i += 4) {
    const chunk = list.slice(i, i + 4);
    const epochs = await Promise.all(chunk.map((a) => client.readContract({ address: gov, abi: governanceReadAbi, functionName: "registeredInitiatives", args: [a], ...(o.blockNumber === undefined ? {} : { blockNumber: o.blockNumber }) }) as Promise<bigint>));
    chunk.forEach((a, j) => { if (epochs[j]! > 0n && epochs[j]! !== UNREGISTERED_INITIATIVE) registered.push({ initiative: a, registeredAtEpoch: epochs[j]! }); else notInitiatives.push(a); });
  }
  return { registered, notInitiatives, unchecked: Math.max(0, candidates.length - list.length) };
}
