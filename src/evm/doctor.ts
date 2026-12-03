import { getAddress, type PublicClient } from "viem";
import { LIQUITY_V2_MAINNET } from "./deployments.js";

/** One probe's outcome. `reason` is a short, URL-free provider message (RPC URLs embed API keys and are never echoed). */
export interface DoctorProbe { label: string; ok: boolean; reason?: string }
export interface DoctorReport {
  chainId: number;
  headBlock: bigint;
  /** Round-trip time of one eth_blockNumber call, in ms. */
  latencyMs: number;
  /** eth_getLogs probes on the BOLD token, widest range that worked first-to-last tested. Null when every probe failed. */
  logs: { probes: DoctorProbe[]; maxRangeTested: bigint | null; wideLogsOk: boolean };
  /** eth_getBalance at older blocks: a non-archive node refuses state older than roughly 128 blocks. */
  history: { probes: DoctorProbe[]; archiveOk: boolean };
  /** What this RPC can serve. Core tools need only recent eth_call reads. */
  capabilities: { coreTools: boolean; governanceTools: boolean; walletTrovesSortedListMode: boolean; walletTrovesLogMode: boolean; blockPinnedHistory: boolean };
  advice: string[];
}

const reasonOf = (error: unknown): string => {
  const e = error as { shortMessage?: unknown; details?: unknown; message?: unknown } | null;
  const parts = [e?.shortMessage, e?.details].filter((x): x is string => typeof x === "string" && x.length > 0);
  const raw = parts.length ? parts.join(" - ") : typeof e?.message === "string" ? e.message : "unknown error";
  return raw.replace(/https?:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").trim().slice(0, 200);
};

export const DOCTOR_LOG_RANGES = [10n, 100n, 1_000n, 10_000n] as const;
export const DOCTOR_HISTORY_DEPTHS = [1_000n, 100_000n, 1_000_000n] as const;

/**
 * Probes what an Ethereum RPC endpoint can do for this kit, read-only. Cheap: about 10 requests, none of which scan
 * contracts. Use it to learn, before relying on the tools, whether wide eth_getLogs and old-state reads work.
 */
export async function runDoctor(client: PublicClient): Promise<DoctorReport> {
  const t0 = Date.now();
  const headBlock = await client.getBlockNumber();
  const latencyMs = Date.now() - t0;
  const chainId = await client.getChainId();
  const advice: string[] = [];

  // Recent eth_call: the one thing every core and governance tool needs.
  let recentCall = false;
  try { await client.readContract({ address: getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address), abi: [{ type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] }] as const, functionName: "totalSupply", blockNumber: headBlock }); recentCall = true; }
  catch (e) { advice.push(`A basic contract read failed (${reasonOf(e)}). Check the URL and that the key is active.`); }

  // Logs: ranges ending at head, widest last; stop at the first failure (limits are monotonic in practice).
  const logProbes: DoctorProbe[] = [];
  let maxRangeTested: bigint | null = null;
  const boldAddress = getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address);
  for (const range of DOCTOR_LOG_RANGES) {
    const label = `eth_getLogs over ${range} blocks`;
    try {
      await client.getLogs({ address: boldAddress, fromBlock: headBlock - range + 1n, toBlock: headBlock });
      logProbes.push({ label, ok: true }); maxRangeTested = range;
    } catch (e) { logProbes.push({ label, ok: false, reason: reasonOf(e) }); break; }
  }
  const wideLogsOk = maxRangeTested !== null && maxRangeTested >= 10_000n;

  // Old state: eth_getBalance of an arbitrary address at older blocks.
  const historyProbes: DoctorProbe[] = [];
  let archiveOk = true;
  for (const depth of DOCTOR_HISTORY_DEPTHS) {
    const label = `state ${depth} blocks back`;
    try { await client.getBalance({ address: boldAddress, blockNumber: headBlock - depth }); historyProbes.push({ label, ok: true }); }
    catch (e) { historyProbes.push({ label, ok: false, reason: reasonOf(e) }); archiveOk = false; break; }
  }

  if (!wideLogsOk) advice.push(maxRangeTested === null
    ? "This RPC refused even a 10-block eth_getLogs. Tools that scan logs will not work; the log-free tools are unaffected."
    : `eth_getLogs worked up to ${maxRangeTested} blocks but not further. Wallet lookups use the log-free sorted-list mode automatically; do not pass fromBlock.`);
  if (!archiveOk) advice.push("Old-state reads failed, so block-pinned history will be limited to recent blocks. Current-state tools are unaffected.");
  if (latencyMs > 1500) advice.push(`One request took ${latencyMs} ms. Tools that make many reads (sorted-list walks) will feel slow.`);

  return {
    chainId, headBlock, latencyMs,
    logs: { probes: logProbes, maxRangeTested, wideLogsOk },
    history: { probes: historyProbes, archiveOk },
    capabilities: { coreTools: recentCall && chainId === 1, governanceTools: recentCall && chainId === 1, walletTrovesSortedListMode: recentCall && chainId === 1, walletTrovesLogMode: wideLogsOk, blockPinnedHistory: archiveOk },
    advice
  };
}
