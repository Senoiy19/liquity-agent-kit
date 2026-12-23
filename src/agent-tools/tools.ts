import type { Address, PublicClient } from "viem";
import { LiquityAgentKitError, type LiquityAgentKitErrorCode } from "../core/errors.js";
import { parseBranchId, parseUint } from "../core/branches.js";
import { collateralRatio, estimateSimpleInterest, liquidationPrice } from "../core/math.js";
import { BRANCH_IDS, type SideEffect } from "../core/types.js";
import { LIQUITY_V2_MAINNET } from "../evm/deployments.js";
import { parseAddress } from "../evm/pin.js";
import {
  getBoldTokenInfo, getBranchParameters, getBranchPrice, getStabilityPoolDeposit, getStabilityPoolState,
  getTrove, getTroveHealth, getWalletTroves, getWalletTroveDetails, getSortedTrovesPage, getTroveRedemptionPosition, analyzeBranchInterestRates,
  getGovernanceState, getInitiativeStates, getGovernancePosition
} from "../evm/reads.js";
import { readSignerConfig } from "../signer/config.js";
import { getTroveDelegation } from "../evm/delegation.js";
import { getPositionAdvice, getYieldOverview } from "../evm/yields.js";
import { getGovernanceReminders } from "../evm/governance-reminders.js";
import { analyzeBoldRoutes } from "../evm/routes.js";
import { planTroveSetAddManager, planTroveSetRateDelegate, planTroveSetRemoveManager, planTroveRevokeHelpers, planTroveOpen, planTroveAddCollateral, planTroveBorrow, planTroveChangeRate, planTroveClose, planRedeemBold, planTroveRepay, planTroveWithdrawCollateral, planLqtyStake, planLqtyUnstake, planStabilityPoolClaim, planStabilityPoolDeposit, planStabilityPoolWithdraw } from "../evm/plans.js";
import { getTroveWatch } from "../evm/watch.js";
import { getBranchHistory, getTroveHistory, HISTORY_MAX_DAYS, HISTORY_MAX_SAMPLES } from "../evm/history.js";

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, { type: "string"; description?: string; enum?: readonly string[]; pattern?: string }>;
  required?: readonly string[];
  additionalProperties: false;
}
export interface AgentTool {
  name: string;
  group: "discovery" | "read" | "calculate" | "plan";
  sideEffects: SideEffect;
  description: string;
  inputSchema: JsonSchemaObject;
  /** Needs an RPC client. Compute and discovery tools do not. */
  requiresClient: boolean;
  run(args: Record<string, unknown>, client: PublicClient | undefined): Promise<unknown>;
}
export type ToolOutcome =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: LiquityAgentKitErrorCode; message: string } };

const UINT = "^[0-9]+$";
const branchProp = { type: "string", enum: BRANCH_IDS, description: "Collateral branch." } as const;
const blockProp = { type: "string", pattern: UINT, description: "Optional block number (decimal string) to pin the read to. Defaults to the latest block." } as const;
const PLAN_NOTE = "Returns an UNSIGNED plan only: the target contract, encoded call data and a simulation. This kit never signs, sends or holds keys; the user must review and sign in their own wallet. Amounts are base units (1 BOLD or 1 LQTY = 1000000000000000000).";
const claimFlagProp = { type: "string", enum: ["true", "false"], description: "true: send pending yield and collateral gains to the wallet; false (default): keep yield in the deposit and stash collateral gains in the pool." } as const;
const addressProp = (what: string) => ({ type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: `${what} (0x-prefixed, 20 bytes).` }) as const;
const intProp = (what: string) => ({ type: "string", pattern: "^-?[0-9]+$", description: `${what}. Signed decimal integer string; never a JSON number.` }) as const;
const uintProp = (what: string) => ({ type: "string", pattern: UINT, description: `${what}. Non-negative decimal integer string; never a JSON number.` }) as const;

/** Recursively converts bigint to decimal strings so results are JSON-safe without precision loss. */
export function toJsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(toJsonSafe);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJsonSafe(v)]));
  return value;
}

function validateAgainstSchema(schema: JsonSchemaObject, args: Record<string, unknown>) {
  for (const key of Object.keys(args)) {
    if (!(key in schema.properties)) throw new LiquityAgentKitError("INVALID_INPUT", `Unexpected input "${key}".`);
  }
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) throw new LiquityAgentKitError("INVALID_INPUT", `Missing required input "${key}".`);
  }
  for (const [key, prop] of Object.entries(schema.properties)) {
    const v = args[key];
    if (v === undefined) continue;
    if (typeof v !== "string") throw new LiquityAgentKitError("INVALID_INPUT", `Input "${key}" must be a string.`);
    if (prop.enum && !prop.enum.includes(v)) throw new LiquityAgentKitError("INVALID_INPUT", `Input "${key}" must be one of ${prop.enum.join(", ")}.`);
    if (prop.pattern && !new RegExp(prop.pattern).test(v)) throw new LiquityAgentKitError("INVALID_INPUT", `Input "${key}" has an invalid format.`);
  }
}

const ADDRESS_LIST = "^\\s*0x[0-9a-fA-F]{40}(\\s*,\\s*0x[0-9a-fA-F]{40})*\\s*$";
const addressListProp = (what: string) => ({ type: "string", pattern: ADDRESS_LIST, description: `${what}: comma-separated 0x addresses (spaces after commas are fine), at most 25.` }) as const;
/** Parses a comma-separated address list (the tool schema only carries strings). */
const parseAddressList = (value: unknown, name: string): Address[] => String(value).split(",").map((a) => parseAddress(a.trim(), name));
const opt = (args: Record<string, unknown>) => (args.blockNumber === undefined ? {} : { blockNumber: parseUint(args.blockNumber, "blockNumber") });
const historyOpts = (args: Record<string, unknown>) => ({
  ...(args.daysBack === undefined ? {} : { daysBack: Number(parseUint(args.daysBack, "daysBack")) }),
  ...(args.samples === undefined ? {} : { samples: Number(parseUint(args.samples, "samples")) }),
  ...opt(args)
});
const need = (client: PublicClient | undefined): PublicClient => {
  if (!client) throw new LiquityAgentKitError("INVALID_INPUT", "This tool reads on-chain state and needs an RPC client.");
  return client;
};
const schema = (properties: JsonSchemaObject["properties"], required: string[] = []): JsonSchemaObject => ({ type: "object", properties, required, additionalProperties: false });

export const agentTools: readonly AgentTool[] = [
  {
    name: "liquity_get_supported_deployments", group: "discovery", sideEffects: "compute", requiresClient: false,
    description: "List the Liquity deployments this kit supports (currently V2 on Ethereum mainnet) with the upstream source commit and per-address verification label. Use first to confirm network support. Static data; no RPC.",
    inputSchema: schema({}),
    async run() {
      const d = LIQUITY_V2_MAINNET;
      return { deployments: [{ chainId: d.chainId, protocolVersion: d.protocolVersion, label: d.deploymentLabel, sourceCommit: d.sourceCommit, sourceCommitNote: d.sourceCommitNote, branches: BRANCH_IDS }] };
    }
  },
  {
    name: "liquity_get_protocol_contracts", group: "discovery", sideEffects: "compute", requiresClient: false,
    description: "Return shared contract addresses and the addresses of one branch's contracts (TroveManager, BorrowerOperations, StabilityPool, PriceFeed, ...). Shared and branch contracts are returned separately. Addresses are from the pinned repository manifest, not live-verified. Static data; no RPC.",
    inputSchema: schema({ branch: branchProp }, ["branch"]),
    async run(args) {
      const branch = parseBranchId(args.branch);
      return { shared: LIQUITY_V2_MAINNET.shared, branch: LIQUITY_V2_MAINNET.branches[branch], sourceCommit: LIQUITY_V2_MAINNET.sourceCommit };
    }
  },
  {
    name: "liquity_get_bold_token_info", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read BOLD token symbol, decimals and total supply (base units, 18 decimals) on Ethereum mainnet.",
    inputSchema: schema({ blockNumber: blockProp }),
    run: (args, client) => getBoldTokenInfo(need(client), opt(args))
  },
  {
    name: "liquity_get_trove", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read an open Liquity V2 Trove by branch and Trove ID. Returns owner, status, collateral and debt (1e18 base units), annual interest rate (1e18 = 100%), accrued interest and batch manager. Trove IDs are 256-bit hashes, not small sequential numbers: pass them as decimal strings.",
    inputSchema: schema({ branch: branchProp, troveId: uintProp("Trove NFT ID"), blockNumber: blockProp }, ["branch", "troveId"]),
    run: (args, client) => getTrove(need(client), parseBranchId(args.branch), parseUint(args.troveId, "troveId"), opt(args))
  },
  {
    name: "liquity_get_trove_health", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read a Trove, its branch's protocol oracle price and MCR at ONE block, and derive collateral ratio (1e18 = 100%) and liquidation price (USD, 1e18). Price is the protocol oracle, not a market price. A ratio above MCR does not prove the position is safe.",
    inputSchema: schema({ branch: branchProp, troveId: uintProp("Trove NFT ID"), blockNumber: blockProp }, ["branch", "troveId"]),
    run: (args, client) => getTroveHealth(need(client), parseBranchId(args.branch), parseUint(args.troveId, "troveId"), opt(args))
  },
  {
    name: "liquity_get_branch_parameters", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read on-chain MCR, CCR, SCR, BCR (1e18 = 100%), total branch debt and collateral (1e18 base units) and shutdown status for a branch.",
    inputSchema: schema({ branch: branchProp, blockNumber: blockProp }, ["branch"]),
    run: (args, client) => getBranchParameters(need(client), parseBranchId(args.branch), opt(args))
  },
  {
    name: "liquity_get_branch_price", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read the protocol oracle price for a branch's collateral (USD, 1e18) via an eth_call simulation of PriceFeed.fetchPrice, plus lastGoodPrice and price source. Warns when the feed is not on its primary oracle. Nothing is sent on-chain.",
    inputSchema: schema({ branch: branchProp, blockNumber: blockProp }, ["branch"]),
    run: (args, client) => getBranchPrice(need(client), parseBranchId(args.branch), opt(args))
  },
  {
    name: "liquity_get_stability_pool_state", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read a branch's Stability Pool totals: total BOLD deposits, collateral balance and yield gains owed/pending (1e18 base units).",
    inputSchema: schema({ branch: branchProp, blockNumber: blockProp }, ["branch"]),
    run: (args, client) => getStabilityPoolState(need(client), parseBranchId(args.branch), opt(args))
  },
  {
    name: "liquity_get_stability_pool_position", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read one address's Stability Pool position on a branch: compounded BOLD deposit, initial deposit, collateral gain, yield gain (with and without pending) and stashed collateral (1e18 base units).",
    inputSchema: schema({ branch: branchProp, depositor: addressProp("Depositor address"), blockNumber: blockProp }, ["branch", "depositor"]),
    run: (args, client) => getStabilityPoolDeposit(need(client), parseBranchId(args.branch), parseAddress(args.depositor, "depositor") as Address, opt(args))
  },
  {
    name: "liquity_get_sorted_troves_page", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read a bounded page from Liquity V2's on-chain sorted Trove list for a collateral branch using MultiTroveGetter. Returns Trove IDs, current aggregate debt/collateral, effective annual rate, accrued interest/fees and batch metadata at one pinned block. The startIndex is the contract's signed list index; continue with nextStartIndex when returned. List order is protocol state, not a prediction of redemption execution.",
    inputSchema: schema({ branch: branchProp, startIndex: intProp("Signed MultiTroveGetter start index"), count: uintProp("Number of Troves to return, 1–500"), blockNumber: blockProp }, ["branch", "startIndex", "count"]),
    run: (args, client) => getSortedTrovesPage(need(client), parseBranchId(args.branch), BigInt(args.startIndex as string), parseUint(args.count, "count"), opt(args))
  },
  {
    name: "liquity_get_wallet_troves", group: "read", sideEffects: "read", requiresClient: true,
    description: "Find open Troves owned by a wallet on one branch. Without fromBlock (the default) it needs no eth_getLogs: it reads the wallet's TroveNFT balance, then walks the on-chain sorted Trove list checking ownerOf, so it works on RPC plans that cap log ranges, but it can miss zombie Troves (fully redeemed Troves leave the list). With fromBlock it scans TroveNFT Transfer logs from that block instead (needs an RPC that allows wide log ranges) and finds zombie Troves too. Check `complete`: false means the list may be missing Troves. Bounded; fails or warns rather than silently truncating.",
    inputSchema: schema({
      branch: branchProp, owner: addressProp("Wallet address"),
      fromBlock: uintProp("Optional. First block to scan for transfers (at or before the branch deployment). Omit to use the log-free sorted-list mode"),
      maxScanTroves: uintProp("Sorted-list mode only: maximum listed Troves to check, default 2000, maximum 20000"),
      maxBlockRange: uintProp("Transfer-log mode only: blocks per log request, default 10000"),
      maxRequests: uintProp("Transfer-log mode only: cap on log requests, default 500"),
      blockNumber: blockProp
    }, ["branch", "owner"]),
    run: (args, client) => getWalletTroves(need(client), parseBranchId(args.branch), parseAddress(args.owner, "owner"), {
      ...(args.fromBlock === undefined ? {} : { fromBlock: parseUint(args.fromBlock, "fromBlock") }),
      ...(args.maxScanTroves === undefined ? {} : { maxScanTroves: Number(parseUint(args.maxScanTroves, "maxScanTroves")) }),
      ...(args.maxBlockRange === undefined ? {} : { maxBlockRange: parseUint(args.maxBlockRange, "maxBlockRange") }),
      ...(args.maxRequests === undefined ? {} : { maxRequests: Number(parseUint(args.maxRequests, "maxRequests")) }),
      ...opt(args)
    })
  },
  {
    name: "liquity_get_wallet_trove_details", group: "read", sideEffects: "read", requiresClient: true,
    description: "Discover a wallet's open Troves on one branch and hydrate each with full Trove data (collateral, debt, recorded debt, effective annual rate, accrued interest, batch management fee, batch manager and batch debt shares). All reads use one pinned block. Discovery works as in liquity_get_wallet_troves: without fromBlock it uses the log-free sorted-list mode (may miss zombie Troves); with fromBlock it scans transfer logs. Check discoveryComplete and detailsComplete before treating the result as exhaustive. Hydration is capped at maxTroves (default 25, maximum 100).",
    inputSchema: schema({ branch: branchProp, owner: addressProp("Wallet address"), fromBlock: uintProp("Optional. First block to scan for transfers (at or before branch deployment). Omit to use the log-free sorted-list mode"), maxScanTroves: uintProp("Sorted-list mode only: maximum listed Troves to check, default 2000, maximum 20000"), maxBlockRange: uintProp("Transfer-log mode only: blocks per log request"), maxRequests: uintProp("Transfer-log mode only: cap on log requests"), maxTroves: uintProp("Optional maximum Troves to hydrate, 1–100"), blockNumber: blockProp }, ["branch", "owner"]),
    run: (args, client) => getWalletTroveDetails(need(client), parseBranchId(args.branch), parseAddress(args.owner, "owner"), {
      ...(args.fromBlock === undefined ? {} : { fromBlock: parseUint(args.fromBlock, "fromBlock") }),
      ...(args.maxScanTroves === undefined ? {} : { maxScanTroves: Number(parseUint(args.maxScanTroves, "maxScanTroves")) }),
      ...(args.maxBlockRange === undefined ? {} : { maxBlockRange: parseUint(args.maxBlockRange, "maxBlockRange") }),
      ...(args.maxRequests === undefined ? {} : { maxRequests: Number(parseUint(args.maxRequests, "maxRequests")) }),
      ...(args.maxTroves === undefined ? {} : { maxTroves: Number(parseUint(args.maxTroves, "maxTroves")) }),
      ...opt(args)
    })
  },
  {
    name: "liquity_get_trove_redemption_position", group: "read", sideEffects: "read", requiresClient: true,
    description: "Walk a branch's on-chain sorted Trove list from its tail (the end redeemed first: lowest interest rate) and calculate a Trove's branch-local redemption rank (1 = redeemed first) and the BOLD debt redeemed before it. Includes lower-rate Troves, same-rate Troves ordered nearer the tail, and the branch's pending partially-redeemed zombie Trove (redeemed first); higher-rate Troves are excluded. Debt held by Troves with ICR below 100% (skipped by redemptions) is reported separately: use redeemableDebtAhead for what is reachable now. Point-in-time, branch-local figure, not a redemption forecast; bounded by maxTroves (default 10000, maximum 100000). Check positionComplete.",
    inputSchema: schema({ branch: branchProp, troveId: uintProp("Trove NFT ID"), maxTroves: uintProp("Maximum Troves to scan, default 10000, maximum 100000"), blockNumber: blockProp }, ["branch", "troveId"]),
    run: (args, client) => getTroveRedemptionPosition(need(client), parseBranchId(args.branch), parseUint(args.troveId, "troveId"), {
      ...(args.maxTroves === undefined ? {} : { maxTroves: Number(parseUint(args.maxTroves, "maxTroves")) }), ...opt(args)
    })
  },
  {
    name: "liquity_analyze_branch_interest_rates", group: "read", sideEffects: "read", requiresClient: true,
    description: "Scan the branch's on-chain sorted Trove list and calculate rate min/max, nearest-rank p10/p25/p50/p75/p90, arithmetic and debt-weighted mean, and a debt/count histogram. Rates use 1e18 = 100%; default histogram width is 1 percentage point. Bounded by maxTroves (default 10000, maximum 100000); check complete before treating statistics as branch-wide.",
    inputSchema: schema({ branch: branchProp, maxTroves: uintProp("Maximum Troves to scan, default 10000, maximum 100000"), bucketSize: uintProp("Optional histogram bucket width in 1e18-scaled annual-rate units; default 10000000000000000 (1 percentage point)"), blockNumber: blockProp }, ["branch"]),
    run: (args, client) => analyzeBranchInterestRates(need(client), parseBranchId(args.branch), {
      ...(args.maxTroves === undefined ? {} : { maxTroves: Number(parseUint(args.maxTroves, "maxTroves")) }),
      ...(args.bucketSize === undefined ? {} : { bucketSize: parseUint(args.bucketSize, "bucketSize") }), ...opt(args)
    })
  },
  {
    name: "liquity_get_governance_state", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read Liquity V2 Governance state at one block: current epoch and timing (weekly epochs), whether new votes are still accepted this epoch (after the cutoff only vetoes and resets are), total votes, the voting threshold, BOLD accrued for initiatives, governance parameters, and LQTY staked in V1. Uses no event logs, so it works on any RPC plan.",
    inputSchema: schema({ blockNumber: blockProp }, []),
    run: (args, client) => getGovernanceState(need(client), opt(args))
  },
  {
    name: "liquity_get_initiative_states", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read the state of up to 25 Liquity V2 governance initiatives given by address: registered or not, status (warmUp, skip, claimable, claimed, unregisterable, disabled), claimable BOLD, and vote and veto totals. Governance keeps no on-chain list of initiatives, so you must supply addresses (find them in Liquity's docs or the governance app). Uses no event logs.",
    inputSchema: schema({ initiatives: addressListProp("Initiative addresses"), blockNumber: blockProp }, ["initiatives"]),
    run: (args, client) => getInitiativeStates(need(client), parseAddressList(args.initiatives, "initiatives"), opt(args))
  },
  {
    name: "liquity_get_governance_position", group: "read", sideEffects: "read", requiresClient: true,
    description: "Read a wallet's Liquity V2 LQTY staking and governance position at one block: its UserProxy address and whether it exists, LQTY staked, pending V1 LUSD and ETH rewards, unallocated and allocated LQTY, voting power from the contract's own calculation, and optionally its allocations to given initiatives. Uses no event logs.",
    inputSchema: schema({ owner: addressProp("Wallet address"), initiatives: addressListProp("Optional initiative addresses to show this wallet's allocations for"), blockNumber: blockProp }, ["owner"]),
    run: (args, client) => getGovernancePosition(need(client), parseAddress(args.owner, "owner"), { ...(args.initiatives === undefined ? {} : { initiatives: parseAddressList(args.initiatives, "initiatives") }), ...opt(args) })
  },
  {
    name: "liquity_get_branch_history", group: "read", sideEffects: "read", requiresClient: true,
    description: `Sampled history of one branch: oracle price, total collateral and debt, total collateral ratio and Stability Pool deposits at evenly spaced past blocks (default 8 samples over 30 days; at most ${HISTORY_MAX_SAMPLES} samples and ${HISTORY_MAX_DAYS} days). Uses block-pinned state reads, no event logs, so it works on free RPC plans that serve old state. It is a sample, not a full series: it can miss changes between samples. Failed samples are reported per point.`,
    inputSchema: schema({ branch: branchProp, daysBack: uintProp(`How far back, in days (1-${HISTORY_MAX_DAYS}); default 30`), samples: uintProp(`Number of sample points (2-${HISTORY_MAX_SAMPLES}); default 8`), blockNumber: blockProp }, ["branch"]),
    run: (args, client) => getBranchHistory(need(client), parseBranchId(args.branch), historyOpts(args))
  },
  {
    name: "liquity_get_trove_history", group: "read", sideEffects: "read", requiresClient: true,
    description: `Sampled history of one Trove: collateral, debt, interest rate, collateral ratio and liquidation price at evenly spaced past blocks (default 8 samples over 30 days). Block-pinned state reads, no event logs. Samples from before the Trove was opened, or after it closed, are marked rather than failing the call. A sample can miss changes between samples.`,
    inputSchema: schema({ branch: branchProp, troveId: uintProp("Trove NFT ID"), daysBack: uintProp(`How far back, in days (1-${HISTORY_MAX_DAYS}); default 30`), samples: uintProp(`Number of sample points (2-${HISTORY_MAX_SAMPLES}); default 8`), blockNumber: blockProp }, ["branch", "troveId"]),
    run: (args, client) => getTroveHistory(need(client), parseBranchId(args.branch), parseUint(args.troveId, "troveId"), historyOpts(args))
  },
  ...planTools(),
  sendToWalletTool(),
  {
    name: "liquity_calculate_trove_metrics", group: "calculate", sideEffects: "compute", requiresClient: false,
    description: "Pure calculation. collateralRatio = collateral*price/debt (1e18 = 100%, rounded down; null if debt is 0). liquidationPrice = debt*mcr/collateral (USD 1e18, rounded up; null if collateral is 0). Inputs are 1e18-scaled integers. Does not read chain state.",
    inputSchema: schema({ collateral: uintProp("Collateral amount, 1e18 base units"), debt: uintProp("Debt in BOLD, 1e18 base units"), price: uintProp("Collateral price in USD, 1e18"), mcr: uintProp("Minimum collateral ratio, 1e18 = 100%") }, ["collateral", "debt", "price", "mcr"]),
    async run(args) {
      const collateral = parseUint(args.collateral, "collateral"), debt = parseUint(args.debt, "debt");
      const price = parseUint(args.price, "price"), mcr = parseUint(args.mcr, "mcr");
      const ratio = collateralRatio(collateral, price, debt);
      return { collateralRatio: ratio, liquidationPrice: liquidationPrice(debt, mcr, collateral), isBelowMcr: ratio !== null && ratio < mcr,
        assumptions: ["Inputs are caller-supplied; no on-chain state was read.", "Point-in-time figure; does not predict liquidation."] };
    }
  },
  {
    name: "liquity_estimate_simple_interest", group: "calculate", sideEffects: "compute", requiresClient: false,
    description: "Pure calculation. Simple-interest estimate: debt*annualRate*days/(1e18*365), rounded down, in BOLD base units. Excludes compounding, batch management fees, upfront fees and any future debt change. Does not read chain state.",
    inputSchema: schema({ debt: uintProp("Debt in BOLD, 1e18 base units"), annualRate: uintProp("Annual interest rate, 1e18 = 100%"), days: uintProp("Number of days") }, ["debt", "annualRate", "days"]),
    async run(args) {
      const interest = estimateSimpleInterest(parseUint(args.debt, "debt"), parseUint(args.annualRate, "annualRate"), parseUint(args.days, "days"));
      return { interest, assumptions: ["Simple (non-compounded) interest on constant debt.", "Excludes batch management fees, upfront fees and redemptions."] };
    }
  }
];

export function getAgentTool(name: string): AgentTool | undefined {
  return agentTools.find((t) => t.name === name);
}

/** Validates input, runs the tool and returns JSON-safe output. Known failures come back as `{ ok: false }` with a stable error code. */
export async function executeTool(name: string, args: Record<string, unknown>, context: { client?: PublicClient } = {}): Promise<ToolOutcome> {
  try {
    const tool = getAgentTool(name);
    if (!tool) throw new LiquityAgentKitError("UNKNOWN_TOOL", `Unknown tool: ${name}.`);
    validateAgainstSchema(tool.inputSchema, args ?? {});
    return { ok: true, result: toJsonSafe(await tool.run(args ?? {}, context.client)) };
  } catch (error) {
    if (error instanceof LiquityAgentKitError) return { ok: false, error: { code: error.code, message: error.message } };
    return { ok: false, error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : "Unexpected error." } };
  }
}

function planTools(): AgentTool[] {
  const owner = addressProp("The wallet that will sign and send the transaction");
  const amount = (what: string) => ({ type: "string", pattern: UINT, description: `${what} in base units (decimal string, 1e18 = 1 token), greater than zero.` }) as const;
  const base = { group: "plan", sideEffects: "plan", requiresClient: true } as const;
  return [
    { ...base, name: "liquity_plan_stability_pool_deposit",
      description: `Prepare (not send) a Stability Pool deposit of BOLD on a branch via provideToSP. Simulated from the owner's address at one pinned block; checks the wallet's BOLD balance. ${PLAN_NOTE}`,
      inputSchema: schema({ branch: branchProp, owner, amount: amount("BOLD to deposit"), claimRewards: claimFlagProp, blockNumber: blockProp }, ["branch", "owner", "amount"]),
      run: (a, c) => planStabilityPoolDeposit(need(c), parseBranchId(a.branch), parseAddress(a.owner, "owner") as Address, parseUint(a.amount, "amount"), planOpts(a)) },
    { ...base, name: "liquity_plan_stability_pool_withdraw",
      description: `Prepare (not send) a Stability Pool withdrawal via withdrawFromSP. The contract caps the withdrawal at the compounded deposit and rejects withdrawals that leave the pool below its minimum. ${PLAN_NOTE}`,
      inputSchema: schema({ branch: branchProp, owner, amount: amount("BOLD to withdraw"), claimRewards: claimFlagProp, blockNumber: blockProp }, ["branch", "owner", "amount"]),
      run: (a, c) => planStabilityPoolWithdraw(need(c), parseBranchId(a.branch), parseAddress(a.owner, "owner") as Address, parseUint(a.amount, "amount"), planOpts(a)) },
    { ...base, name: "liquity_plan_stability_pool_claim",
      description: `Prepare (not send) a claim of stashed collateral via claimAllCollGains. The contract only allows this when the address has no deposit left in that pool. ${PLAN_NOTE}`,
      inputSchema: schema({ branch: branchProp, owner, blockNumber: blockProp }, ["branch", "owner"]),
      run: (a, c) => planStabilityPoolClaim(need(c), parseBranchId(a.branch), parseAddress(a.owner, "owner") as Address, planOpts(a)) },
    { ...base, name: "liquity_plan_lqty_stake",
      description: `Prepare (not send) staking LQTY in Liquity V2 Governance: an approval of exactly the amount to the owner's own Governance UserProxy (skipped if the allowance already covers it), then depositLQTY. The deposit step cannot be simulated until the approval is mined, so it is marked blocked; re-run the plan after the approval confirms. ${PLAN_NOTE}`,
      inputSchema: schema({ owner, amount: amount("LQTY to stake"), blockNumber: blockProp }, ["owner", "amount"]),
      run: (a, c) => planLqtyStake(need(c), parseAddress(a.owner, "owner") as Address, parseUint(a.amount, "amount"), planOpts(a)) },
    { ...base, name: "liquity_plan_lqty_unstake",
      description: `Prepare (not send) unstaking LQTY from Liquity V2 Governance via withdrawLQTY. Only unallocated LQTY can be withdrawn; LQTY allocated to initiatives must be reset first, which this kit does not plan. The call also sends pending V1 staking rewards to the wallet. ${PLAN_NOTE}`,
      inputSchema: schema({ owner, amount: amount("LQTY to unstake"), blockNumber: blockProp }, ["owner", "amount"]),
      run: (a, c) => planLqtyUnstake(need(c), parseAddress(a.owner, "owner") as Address, parseUint(a.amount, "amount"), planOpts(a)) },
    ...troveTools(base, owner, amount)
  ];
}
const planOpts = (a: Record<string, unknown>) => ({ ...opt(a), ...(a.claimRewards === undefined ? {} : { claimRewards: String(a.claimRewards) }) });

function troveTools(base: { group: "plan"; sideEffects: "plan"; requiresClient: true }, owner: Prop, amount: (what: string) => Prop): AgentTool[] {
  const t = (a: Record<string, unknown>) => [need2(a), parseAddress(a.owner, "owner") as Address, parseUint(a.troveId, "troveId")] as const;
  const need2 = (a: Record<string, unknown>) => parseBranchId(a.branch);
  const fee = { type: "string", pattern: UINT, description: "Optional cap on the upfront interest fee in BOLD base units. Default: the contract's own prediction plus 10%." } as const;
  const common = { branch: branchProp, owner, troveId: uintProp("Trove NFT ID"), blockNumber: blockProp };
  const feeOpts = (a: Record<string, unknown>) => ({ ...opt(a), ...(a.maxUpfrontFee === undefined ? {} : { maxUpfrontFee: String(a.maxUpfrontFee) }) });
  return [
    { ...base, name: "liquity_plan_trove_open",
      description: `Prepare (not send) opening a NEW Trove on a branch via openTrove: deposit collateral, borrow BOLD at a chosen annual rate. The Trove is owned by the signing wallet with no managers or receiver. Needs the collateral token plus 0.0375 WETH gas compensation (as ERC-20 WETH, refunded on close), so up to two exact-amount approvals come first. Computes sorted-list hints and the upfront fee on-chain, enforces the 2000 BOLD minimum debt and the branch minimum ratio, and shows the Trove ID it will get. ${PLAN_NOTE}`,
      inputSchema: schema({ branch: branchProp, owner, collateral: amount("Collateral to deposit"), debt: amount("BOLD to borrow (before the upfront fee)"), annualInterestRate: { type: "string", pattern: UINT, description: "Annual interest rate, 1e18 = 100%, between 0.5% and 250%. A lower rate costs less but is redeemed first." }, ownerIndex: { type: "string", pattern: UINT, description: "Optional index making the Trove ID unique per wallet. Default: the first unused one." }, maxUpfrontFee: fee, blockNumber: blockProp }, ["branch", "owner", "collateral", "debt", "annualInterestRate"]),
      run: (a, c) => planTroveOpen(need(c), parseBranchId(a.branch), parseAddress(a.owner, "owner") as Address, { collateral: parseUint(a.collateral, "collateral"), debt: parseUint(a.debt, "debt"), annualInterestRate: parseUint(a.annualInterestRate, "annualInterestRate"), ...(a.ownerIndex === undefined ? {} : { ownerIndex: String(a.ownerIndex) }), ...(a.maxUpfrontFee === undefined ? {} : { maxUpfrontFee: String(a.maxUpfrontFee) }) }, opt(a)) },
    { ...base, name: "liquity_plan_trove_add_collateral",
      description: `Prepare (not send) adding collateral to a Trove (an approval to BorrowerOperations if needed, then addColl). Anyone may top up a Trove. Shows the collateral ratio before and after. ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, amount: amount("Collateral to add") }, ["branch", "owner", "troveId", "amount"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveAddCollateral(need(c), b, o, id, parseUint(a.amount, "amount"), opt(a)); } },
    { ...base, name: "liquity_plan_trove_withdraw_collateral",
      description: `Prepare (not send) withdrawing collateral from a Trove via withdrawColl. Owner only; blocked if the result would fall below the branch minimum collateral ratio. ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, amount: amount("Collateral to withdraw") }, ["branch", "owner", "troveId", "amount"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveWithdrawCollateral(need(c), b, o, id, parseUint(a.amount, "amount"), opt(a)); } },
    { ...base, name: "liquity_plan_trove_borrow",
      description: `Prepare (not send) borrowing more BOLD against a Trove via withdrawBold. Owner only. Includes the upfront interest fee (7 days of interest) with a cap, and enforces the minimum collateral ratio. ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, amount: amount("BOLD to borrow"), maxUpfrontFee: fee }, ["branch", "owner", "troveId", "amount"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveBorrow(need(c), b, o, id, parseUint(a.amount, "amount"), feeOpts(a)); } },
    { ...base, name: "liquity_plan_trove_repay",
      description: `Prepare (not send) repaying BOLD debt on a Trove via repayBold. Anyone holding BOLD may repay; the remaining debt must stay at or above the 2000 BOLD minimum (use close instead to repay everything). ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, amount: amount("BOLD to repay") }, ["branch", "owner", "troveId", "amount"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveRepay(need(c), b, o, id, parseUint(a.amount, "amount"), opt(a)); } },
    { ...base, name: "liquity_plan_trove_change_rate",
      description: `Prepare (not send) changing a Trove's annual interest rate via adjustTroveInterestRate, with insertion hints computed on-chain. Owner only. Rate is 1e18 = 100%, between 0.5% and 250%. Changing it within a short time of the last change can incur an upfront fee, capped by maxUpfrontFee. ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, newRate: { type: "string", pattern: UINT, description: "New annual interest rate, 1e18 = 100%." }, maxUpfrontFee: fee }, ["branch", "owner", "troveId", "newRate"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveChangeRate(need(c), b, o, id, parseUint(a.newRate, "newRate"), feeOpts(a)); } },
    { ...base, name: "liquity_plan_trove_close",
      description: `Prepare (not send) closing a Trove via closeTrove: repays the entire debt from the owner's BOLD and returns the collateral and 0.0375 WETH gas compensation. Owner only; zombie Troves can be closed. ${PLAN_NOTE}`,
      inputSchema: schema(common, ["branch", "owner", "troveId"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveClose(need(c), b, o, id, opt(a)); } },
    { ...base, name: "liquity_plan_redeem_bold",
      description: `Prepare (not send) a protocol redemption: swap BOLD for collateral at face value ($1 per BOLD minus a fee) through CollateralRegistry.redeemCollateral. The protocol takes collateral from the lowest-interest-rate Troves on every redeemable branch, split by unbacked debt. This is NOT closing or repaying the owner's own Trove (use liquity_plan_trove_close or liquity_plan_trove_repay for that). Shows the estimated fee and collateral received; maxFee defaults to the current fee plus 10%. No approval needed. ${PLAN_NOTE}`,
      inputSchema: schema({ owner, amount: amount("BOLD to redeem"), maxFee: { type: "string", pattern: UINT, description: "Optional cap on the redemption fee, 1e18 = 100%, between 0.5% and 100%. Default: current fee plus 10%." }, maxIterationsPerCollateral: { type: "string", pattern: UINT, description: "Optional: most Troves to draw from per branch, 1 to 50. Default 10." }, blockNumber: blockProp }, ["owner", "amount"]),
      run: (a, c) => planRedeemBold(need(c), parseAddress(a.owner, "owner") as Address, parseUint(a.amount, "amount"), { ...planOpts(a), ...(a.maxFee === undefined ? {} : { maxFee: parseUint(a.maxFee, "maxFee") }), ...(a.maxIterationsPerCollateral === undefined ? {} : { maxIterationsPerCollateral: parseUint(a.maxIterationsPerCollateral, "maxIterationsPerCollateral") }) }) },
    { name: "liquity_get_governance_reminders", group: "read", sideEffects: "read", requiresClient: true,
      description: "What a wallet should do in Liquity V2 Governance this epoch, and by when: time left to add votes (new votes close 24 h before the epoch ends), unallocated LQTY, pending staking rewards, the protocol-incentivised-liquidity (PIL) budget accrued for initiatives, and problems with initiatives the wallet votes for (below threshold, eligible for unregistration, claimable BOLD). The Governance contract keeps no list of initiatives, so pass the initiative addresses to check (up to 25). Information only; the kit cannot prepare votes yet.",
      inputSchema: schema({ owner: addressProp("Wallet address"), initiatives: addressListProp("Initiative addresses to check (the voting site lists them)"), blockNumber: blockProp }, ["owner"]),
      run: (a, c) => getGovernanceReminders(need(c), parseAddress(a.owner, "owner"), { ...(a.initiatives === undefined ? {} : { initiatives: parseAddressList(a.initiatives, "initiatives") }), ...opt(a) }) },
    { name: "liquity_analyze_bold_routes", group: "read", sideEffects: "read", requiresClient: true,
      description: "Compares where an amount of BOLD earns most after gas: holding, each branch's Stability Pool and third-party venues (DefiLlama), over a horizon (default 30 days). Shows the cost of staying put versus the best place (opportunity cost per day), the days of extra yield needed to pay for a move, and whether buying BOLD under par and redeeming it through the protocol would pay (BOLD's market price from DefiLlama, the protocol redemption fee, gas, and stated slippage). Information only: gas units are rough, yields and prices move, pool depth is not modelled, and the kit can prepare transactions only for Stability Pools, not third-party venues.",
      inputSchema: schema({ amount: amount("BOLD amount to evaluate"), from: { type: "string", enum: ["wallet", ...BRANCH_IDS], description: "Where the BOLD is now. Default wallet." }, horizonDays: { type: "string", pattern: UINT, description: "Days to hold, 1 to 365. Default 30." }, slippageBps: { type: "string", pattern: UINT, description: "Assumed slippage buying BOLD, in basis points. Default 5." }, exitCostBps: { type: "string", pattern: UINT, description: "Assumed swap cost selling redeemed collateral, in basis points. Default 10." }, includeOutside: { type: "string", enum: ["true", "false"], description: "Include DefiLlama's third-party venues. Default true." }, blockNumber: blockProp }, ["amount"]),
      run: (a, c) => analyzeBoldRoutes(need(c), parseUint(a.amount, "amount"), { ...opt(a), ...(a.from === undefined ? {} : { from: a.from as never }), ...(a.horizonDays === undefined ? {} : { horizonDays: Number(a.horizonDays) }), ...(a.slippageBps === undefined ? {} : { slippageBps: Number(a.slippageBps) }), ...(a.exitCostBps === undefined ? {} : { exitCostBps: Number(a.exitCostBps) }), ...(a.includeOutside === "false" ? { includeOutside: false } : {}) }) },
    { name: "liquity_get_yield_overview", group: "read", sideEffects: "read", requiresClient: true,
      description: "Where BOLD can earn: the estimated annual yield of each branch's Stability Pool (on-chain: 75% of the branch's Trove interest shared by pool depositors; excludes liquidation collateral gains and losses) plus BOLD-related yields on other venues from DefiLlama's free list. Outside venues are third-party data, not reviewed by this kit; no plan tool exists for them. All figures are estimates. Rates use 1e18 = 100%.",
      inputSchema: schema({ includeOutside: { type: "string", enum: ["true", "false"], description: "Include DefiLlama's outside venues. Default true." }, blockNumber: blockProp }),
      run: (a, c) => getYieldOverview(need(c), { ...opt(a), ...(a.includeOutside === "false" ? { external: false as const } : {}) }) },
    { name: "liquity_get_position_advice", group: "read", sideEffects: "read", requiresClient: true,
      description: "Personal yield and position intelligence for a wallet: idle BOLD, Stability Pool positions, Troves with their redemption-queue position, borrowing cost versus pool yield, and outside venues, summarised as plain-language observations with the plan tools that could act on each. Information only, not financial advice; estimates can be wrong. Reads several branches and scans sorted Trove lists, so it can take a while.",
      inputSchema: schema({ owner: addressProp("Wallet to analyse"), includeOutside: { type: "string", enum: ["true", "false"], description: "Include DefiLlama's outside venues. Default true." }, blockNumber: blockProp }, ["owner"]),
      run: (a, c) => getPositionAdvice(need(c), parseAddress(a.owner, "owner") as Address, { ...opt(a), ...(a.includeOutside === "false" ? { external: false as const } : {}) }) },
    { name: "liquity_get_trove_delegation", group: "read", sideEffects: "read", requiresClient: true,
      description: "Read who may act on a Trove besides its owner: the add manager (who may add collateral or repay; none set means anyone), the remove manager (may withdraw, borrow and close; funds go to the receiver), the interest-rate delegate (rate range and minimum change period) and any interest batch manager. Includes a plain-language description of each helper's powers.",
      inputSchema: schema({ branch: branchProp, troveId: uintProp("Trove NFT ID"), blockNumber: blockProp }, ["branch", "troveId"]),
      run: (a, c) => getTroveDelegation(need(c), parseBranchId(a.branch), parseUint(a.troveId, "troveId"), opt(a)) },
    { ...base, name: "liquity_plan_trove_set_add_manager",
      description: `Prepare (not send) setting who may add collateral to or repay a Trove (setAddManager). Owner only. WARNING: once set, everyone else is blocked from topping up the Trove; a zero address lifts the restriction. The helper can only give money to the Trove. ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, manager: addressProp("Helper wallet allowed to add collateral or repay, or the zero address to let anyone") }, ["branch", "owner", "troveId", "manager"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveSetAddManager(need(c), b, o, id, parseAddress(a.manager, "manager") as Address, opt(a)); } },
    { ...base, name: "liquity_plan_trove_set_remove_manager",
      description: `Prepare (not send) letting a helper wallet withdraw collateral, borrow BOLD and CLOSE a Trove (setRemoveManagerWithReceiver). Owner only. Whatever the helper withdraws is always sent to the owner, never to the helper. It can still borrow up to the minimum ratio, so this is the most powerful helper role; a zero address revokes it. ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, manager: addressProp("Helper wallet to grant withdraw/borrow/close, or the zero address to revoke") }, ["branch", "owner", "troveId", "manager"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveSetRemoveManager(need(c), b, o, id, parseAddress(a.manager, "manager") as Address, opt(a)); } },
    { ...base, name: "liquity_plan_trove_set_rate_delegate",
      description: `Prepare (not send) letting a helper wallet change a Trove's interest rate only inside a range and at most once per period (setInterestIndividualDelegate). Owner only; not for Troves in an interest batch. Rates are 1e18 = 100%. The helper cannot withdraw, borrow, add or close. ${PLAN_NOTE}`,
      inputSchema: schema({ ...common, delegate: addressProp("Helper wallet allowed to change the rate"), minRate: { type: "string", pattern: UINT, description: "Lowest rate the helper may set, 1e18 = 100%, at least 0.5%." }, maxRate: { type: "string", pattern: UINT, description: "Highest rate the helper may set, 1e18 = 100%, at most 250%." }, minChangePeriodSeconds: { type: "string", pattern: UINT, description: "Minimum seconds between the helper's rate changes." } }, ["branch", "owner", "troveId", "delegate", "minRate", "maxRate", "minChangePeriodSeconds"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveSetRateDelegate(need(c), b, o, id, parseAddress(a.delegate, "delegate") as Address, { minRate: parseUint(a.minRate, "minRate"), maxRate: parseUint(a.maxRate, "maxRate"), minChangePeriodSeconds: parseUint(a.minChangePeriodSeconds, "minChangePeriodSeconds") }, opt(a)); } },
    { ...base, name: "liquity_plan_trove_revoke_helpers",
      description: `Prepare (not send) removing every helper from a Trove in one plan: the remove manager, the rate delegate and the add-manager restriction, only those currently set. Owner only. Afterwards only the owner can withdraw, borrow, close or change the rate, and anyone may add collateral or repay again. ${PLAN_NOTE}`,
      inputSchema: schema(common, ["branch", "owner", "troveId"]),
      run: (a, c) => { const [b, o, id] = t(a); return planTroveRevokeHelpers(need(c), b, o, id, opt(a)); } },
    { name: "liquity_watch_trove", group: "read", sideEffects: "read", requiresClient: true,
      description: "Advisory health check of one Trove: status (healthy, caution, danger, liquidatable, zombie), collateral ratio versus the branch minimum, how far the price can fall before liquidation, and suggested actions (collateral to add or BOLD to repay) to reach a target ratio, each naming the plan tool that would prepare it. Read-only; the bands are this kit's convention, not Liquity rules.",
      inputSchema: schema({ branch: branchProp, troveId: uintProp("Trove NFT ID"), targetCollateralRatio: { type: "string", pattern: UINT, description: "Optional target ratio, 1e18 = 100%. Default: branch minimum plus 50 percentage points." }, blockNumber: blockProp }, ["branch", "troveId"]),
      run: (a, c) => getTroveWatch(need(c), parseBranchId(a.branch), parseUint(a.troveId, "troveId"), { ...opt(a), ...(a.targetCollateralRatio === undefined ? {} : { targetCollateralRatio: String(a.targetCollateralRatio) }) }) }
  ];
}

type Prop = { type: "string"; description?: string; enum?: readonly string[]; pattern?: string };

/** Names of the unsigned plan tools, i.e. everything that may be sent to the wallet signer. */
function planToolNames(): string[] { return planTools().filter((t) => t.group === "plan").map((t) => t.name); }

function sendToWalletTool(): AgentTool {
  return { name: "liquity_send_plan_to_wallet", group: "plan", sideEffects: "plan", requiresClient: false,
    description: "Send a prepared plan to the user's local wallet signer, where they review the decoded transactions and approve each one in their own wallet pop-up. You do NOT pass transaction data: name one of the plan tools and give the same inputs you would give it; the signer runs the plan itself, re-checks it against the allowlist, and refuses anything that is not ready. Nothing is sent until the user presses Send on the signer page and approves in the wallet. Requires the signer to be running on the user's computer (npm run signer). Returns the decoded steps and tells the user to open the signer page.",
    inputSchema: schema({ planTool: { type: "string", enum: planToolNames(), description: "Which plan tool to run." }, arguments: { type: "string", description: "The plan tool's inputs as a JSON object in a string, for example {\"branch\":\"WETH\",\"owner\":\"0x...\",\"troveId\":\"123\",\"amount\":\"1000000000000000000\"}." } }, ["planTool", "arguments"]),
    async run(a) {
      let input: unknown;
      try { input = JSON.parse(String(a.arguments)); } catch { throw new LiquityAgentKitError("INVALID_INPUT", "arguments must be a JSON object in a string."); }
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new LiquityAgentKitError("INVALID_INPUT", "arguments must be a JSON object in a string.");
      const cfg = readSignerConfig();
      if (!cfg) throw new LiquityAgentKitError("UNSUPPORTED_CAPABILITY", "The wallet signer is not running on this computer. Ask the user to start it with `npm run signer` in the kit folder, open the page it prints, and connect their wallet.");
      let res: Response;
      try { res = await fetch(`http://127.0.0.1:${cfg.port}/api/queue`, { method: "POST", headers: { "content-type": "application/json", "x-signer-token": cfg.token }, body: JSON.stringify({ tool: a.planTool, arguments: input }), signal: AbortSignal.timeout(30_000) }); }
      catch { throw new LiquityAgentKitError("UNSUPPORTED_CAPABILITY", "Could not reach the wallet signer. It may have stopped: ask the user to start it again with `npm run signer`."); }
      const body = await res.json().catch(() => ({})) as { error?: string } & Record<string, unknown>;
      if (!res.ok) throw new LiquityAgentKitError("INVALID_INPUT", `The signer did not queue it: ${body.error ?? res.status}`);
      return { queued: true, plan: body, next: "Tell the user to open the signer page (the address printed when they started `npm run signer`), check each step, and press Send to wallet. Each step then appears as a pop-up in their wallet for approval." };
    } };
}
