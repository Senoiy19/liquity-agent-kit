import type { PublicClient } from "viem";
import { LiquityAgentKitError } from "../core/errors.js";
import { parseBranchId } from "../core/branches.js";
import { collateralRatio } from "../core/math.js";
import type { BranchHistory, BranchHistoryPoint, BranchId, ReadResult, TroveHistory, TroveHistoryPoint } from "../core/types.js";
import { pinBlock, provenanceFor } from "./pin.js";
import { getBranchParameters, getBranchPrice, getStabilityPoolState, getTroveHealth } from "./reads.js";

/** Ethereum produces about one block every 12 seconds; used only to space samples, never to label them. */
export const BLOCKS_PER_DAY = 7_200n;
export const HISTORY_MAX_DAYS = 365;
export const HISTORY_MAX_SAMPLES = 12;
const HISTORY_CONCURRENCY = 3;

export interface HistoryOptions { daysBack?: number; samples?: number; blockNumber?: bigint }

const reasonOf = (e: unknown): string => {
  const m = e instanceof LiquityAgentKitError ? `${e.code}: ${e.message}` : String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  return m.replace(/https?:\/\/\S+/gi, "<url>").replace(/\s+/g, " ").slice(0, 240);
};

function plan(options: HistoryOptions | undefined, head: bigint): { daysBack: number; samples: number; blocks: bigint[] } {
  const daysBack = options?.daysBack ?? 30, samples = options?.samples ?? 8;
  if (!Number.isInteger(daysBack) || daysBack < 1 || daysBack > HISTORY_MAX_DAYS) throw new LiquityAgentKitError("INVALID_INPUT", `daysBack must be a whole number from 1 to ${HISTORY_MAX_DAYS}.`);
  if (!Number.isInteger(samples) || samples < 2 || samples > HISTORY_MAX_SAMPLES) throw new LiquityAgentKitError("INVALID_INPUT", `samples must be a whole number from 2 to ${HISTORY_MAX_SAMPLES}.`);
  const span = BigInt(daysBack) * BLOCKS_PER_DAY;
  const blocks = new Set<bigint>();
  for (let i = 0; i < samples; i++) {
    const back = (span * BigInt(samples - 1 - i)) / BigInt(samples - 1);
    blocks.add(head > back ? head - back : 0n);
  }
  return { daysBack, samples, blocks: [...blocks].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}

async function sampleAll<T extends { blockNumber: bigint }>(blocks: bigint[], one: (block: bigint) => Promise<T>, failed: (block: bigint, error: string) => T): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < blocks.length; i += HISTORY_CONCURRENCY) {
    out.push(...await Promise.all(blocks.slice(i, i + HISTORY_CONCURRENCY).map((b) => one(b).catch((e) => failed(b, reasonOf(e))))));
  }
  return out;
}

const SAMPLING_WARNING = "Sampled at evenly spaced blocks (about 12 s per block): it shows the state at those moments only and can miss changes between them, such as a liquidation or a short price spike.";
const FAILED_WARNING = (n: number) => `${n} sample(s) could not be read (see each point's error); common causes are a block before the contract existed or an RPC that does not serve old state.`;

/** Branch price, total debt and collateral, total collateral ratio and Stability Pool deposits at evenly spaced past blocks. No event logs. */
export async function getBranchHistory(client: PublicClient, branch: BranchId, options?: HistoryOptions): Promise<ReadResult<BranchHistory>> {
  const b = parseBranchId(branch);
  const pin = await pinBlock(client, options?.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const { daysBack, samples, blocks } = plan(options, pin.blockNumber);
  const contracts: `0x${string}`[] = [];
  const points = await sampleAll<BranchHistoryPoint>(blocks, async (blockNumber) => {
    const at = { blockNumber };
    const [params, price, sp] = await Promise.all([getBranchParameters(client, b, at), getBranchPrice(client, b, at), getStabilityPoolState(client, b, at)]);
    contracts.push(...params.provenance.contractAddresses, ...price.provenance.contractAddresses, ...sp.provenance.contractAddresses);
    return { blockNumber, blockHash: params.provenance.blockHash, timestamp: params.provenance.blockTimestamp, ok: true, error: null,
      price: price.data.price, totalCollateral: params.data.totalCollateral, totalDebt: params.data.totalDebt,
      totalCollateralRatio: collateralRatio(params.data.totalCollateral, price.data.price, params.data.totalDebt), stabilityPoolBold: sp.data.totalBoldDeposits, isShutdown: params.data.isShutdown };
  }, (blockNumber, error) => ({ blockNumber, blockHash: null, timestamp: null, ok: false, error, price: null, totalCollateral: null, totalDebt: null, totalCollateralRatio: null, stabilityPoolBold: null, isShutdown: null }));
  const failedSamples = points.filter((p) => !p.ok).length;
  const warnings = [SAMPLING_WARNING, ...(failedSamples ? [FAILED_WARNING(failedSamples)] : [])];
  return { data: { branch: b, daysBack, requestedSamples: samples, points, failedSamples, complete: failedSamples === 0 && points.length === samples }, provenance: provenanceFor(pin, contracts), warnings };
}

/** One Trove's collateral, debt, rate and health at evenly spaced past blocks. Samples where the Trove was not open are marked, not fatal. */
export async function getTroveHistory(client: PublicClient, branch: BranchId, troveId: bigint, options?: HistoryOptions): Promise<ReadResult<TroveHistory>> {
  const b = parseBranchId(branch);
  const pin = await pinBlock(client, options?.blockNumber === undefined ? undefined : { blockNumber: options.blockNumber });
  const { daysBack, samples, blocks } = plan(options, pin.blockNumber);
  const contracts: `0x${string}`[] = [];
  const points = await sampleAll<TroveHistoryPoint>(blocks, async (blockNumber) => {
    const r = await getTroveHealth(client, b, troveId, { blockNumber });
    contracts.push(...r.provenance.contractAddresses);
    const t = r.data.trove;
    return { blockNumber, blockHash: r.provenance.blockHash, timestamp: r.provenance.blockTimestamp, ok: true, error: null, status: t.status, collateral: t.collateral, debt: t.debt,
      annualInterestRate: t.annualInterestRate, price: r.data.price.price, collateralRatio: r.data.collateralRatio, liquidationPrice: r.data.liquidationPrice, isBelowMcr: r.data.isBelowMcr };
  }, (blockNumber, error) => ({ blockNumber, blockHash: null, timestamp: null, ok: false, error: error.includes("TROVE_NOT_FOUND") ? `Not an open Trove at this block (not yet opened, or already closed). ${error}` : error,
    status: null, collateral: null, debt: null, annualInterestRate: null, price: null, collateralRatio: null, liquidationPrice: null, isBelowMcr: null }));
  const failedSamples = points.filter((p) => !p.ok).length;
  const warnings = [SAMPLING_WARNING, ...(failedSamples ? [FAILED_WARNING(failedSamples)] : [])];
  return { data: { branch: b, troveId, daysBack, requestedSamples: samples, points, failedSamples, complete: failedSamples === 0 && points.length === samples }, provenance: provenanceFor(pin, contracts), warnings };
}
