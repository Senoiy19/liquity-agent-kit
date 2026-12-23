import type { Address, Hash } from "viem";

export const BRANCH_IDS = ["WETH", "wstETH", "rETH"] as const;
export type BranchId = (typeof BRANCH_IDS)[number];
export type TroveStatus = "nonExistent" | "active" | "closedByOwner" | "closedByLiquidation" | "zombie" | "unknown";

/** Side-effect classes from docs/SAFETY_AND_DATA.md. Only `read` and `compute` exist in v0.x. */
export type SideEffect = "read" | "compute" | "plan" | "write";

export interface ReadProvenance {
  chainId: 1;
  blockNumber: bigint;
  blockHash: Hash;
  /** ISO-8601 timestamp of the pinned block (from the chain, not the local clock). */
  blockTimestamp: string;
  /** ISO-8601 local wall-clock time at which the read completed. */
  observedAt: string;
  /** Contracts that were queried to produce the result. */
  contractAddresses: Address[];
  source: "ethereum-rpc";
}

export type DeploymentVerification = "official-docs" | "official-repository-env";
export interface DeploymentContract { address: Address; sourceUrl: string; verification: DeploymentVerification; }
export interface BranchDeployment {
  id: BranchId;
  collateralSymbol: "WETH" | "wstETH" | "rETH";
  collateralToken: Address;
  contracts: {
    addressesRegistry: Address;
    troveManager: Address;
    troveNFT: Address;
    borrowerOperations: Address;
    stabilityPool: Address;
    sortedTroves: Address;
    priceFeed: Address;
    activePool: Address;
  };
}
export interface LiquityDeployment {
  chainId: 1;
  protocolVersion: "v2";
  deploymentLabel: string;
  sourceObservedAt: string;
  /** Immutable upstream commit of liquity/bold that the manifest was cross-checked against. */
  sourceCommit: string;
  sourceCommitNote: string;
  shared: {
    collateralRegistry: DeploymentContract;
    boldToken: DeploymentContract;
    hintHelpers: DeploymentContract;
    multiTroveGetter: DeploymentContract;
    exchangeHelpers: DeploymentContract;
    /** V2 Governance (also the UserProxyFactory). Its token, BOLD and V1 staking addresses are read from it on-chain, not hard-coded. */
    governance: DeploymentContract;
  };
  branches: Record<BranchId, BranchDeployment>;
}
export interface Trove {
  id: bigint;
  branch: BranchId;
  owner: Address;
  status: TroveStatus;
  collateral: bigint;
  debt: bigint;
  recordedDebt: bigint;
  annualInterestRate: bigint;
  accruedInterest: bigint;
  accruedBatchManagementFee: bigint;
  interestBatchManager: Address;
  /** Batch debt shares recorded for this Trove; zero for non-batch Troves. */
  batchDebtShares: bigint;
}
export interface BranchParameters {
  branch: BranchId; mcr: bigint; ccr: bigint; scr: bigint; bcr: bigint;
  totalDebt: bigint; totalCollateral: bigint; isShutdown: boolean;
}
export type PriceSource = "primary" | "ETHUSDxCanonical" | "lastGoodPrice" | "unknown";
export interface BranchPrice {
  branch: BranchId;
  /** Protocol oracle price of one unit of collateral in USD, 18-decimal fixed point (from PriceFeed.fetchPrice via eth_call). */
  price: bigint;
  /** PriceFeed.lastGoodPrice(). */
  lastGoodPrice: bigint;
  priceSource: PriceSource;
  /** True when this call detected a new oracle failure. The price is then the last good price. */
  oracleFailureDetected: boolean;
}
export interface StabilityPoolState {
  branch: BranchId;
  totalBoldDeposits: bigint;
  collBalance: bigint;
  yieldGainsOwed: bigint;
  yieldGainsPending: bigint;
}
export interface StabilityPoolDeposit {
  branch: BranchId;
  depositor: Address;
  /** Compounded BOLD deposit after liquidation losses. */
  compoundedBoldDeposit: bigint;
  /** Initial deposit value as recorded by the pool (before compounding). */
  initialDeposit: bigint;
  collGain: bigint;
  /** Yield gain not counting yield still pending distribution. */
  yieldGain: bigint;
  yieldGainWithPending: bigint;
  stashedColl: bigint;
}
export interface TroveHealth {
  trove: Trove;
  price: BranchPrice;
  mcr: bigint;
  /** Collateral ratio, 1e18 = 100%. null when debt is zero. */
  collateralRatio: bigint | null;
  /** USD price (1e18) at which ICR falls to MCR. null when collateral is zero. */
  liquidationPrice: bigint | null;
  isBelowMcr: boolean;
}
export interface SortedTrove {
  id: bigint;
  debt: bigint;
  collateral: bigint;
  redistBoldDebtGain: bigint;
  redistCollGain: bigint;
  accruedInterest: bigint;
  recordedDebt: bigint;
  annualInterestRate: bigint;
  accruedBatchManagementFee: bigint;
  lastInterestRateAdjTime: bigint;
  stake: bigint;
  lastDebtUpdateTime: bigint;
  interestBatchManager: Address;
  batchDebtShares: bigint;
  snapshotCollateral: bigint;
  snapshotBoldDebt: bigint;
}
export interface SortedTrovesPage {
  branch: BranchId;
  collateralIndex: bigint;
  /** Contract-native signed start index. Pass the returned nextStartIndex to continue from the same end of the list. */
  startIndex: bigint;
  countRequested: bigint;
  troves: SortedTrove[];
  nextStartIndex: bigint | null;
  hasMore: boolean;
}

export interface TroveRedemptionPosition {
  branch: BranchId;
  troveId: bigint;
  positionFound: boolean;
  /** One-based position in the branch's redemption order (1 = redeemed first). A pending zombie Trove, if any, counts as first. Null if not found. */
  rank: bigint | null;
  targetAnnualInterestRate: bigint | null;
  targetDebt: bigint | null;
  /** Status of the target when it could not be found in the list (zombie, closed, nonExistent...). "active" when found in the list. */
  targetStatus: TroveStatus | null;
  /** Partially redeemed zombie Trove redeemed before any listed Trove, if one is pending on this branch. */
  pendingZombieTroveId: bigint | null;
  pendingZombieDebt: bigint;
  /** Troves redeemed before the target (pending zombie included). */
  trovesAhead: bigint;
  /** Sum of entireDebt of Troves redeemed before the target: pendingZombieDebt + lowerRateDebtAhead + sameRateDebtAhead. */
  debtAhead: bigint;
  /** Listed Troves with a strictly lower rate than the target. */
  lowerRateDebtAhead: bigint;
  /** Listed Troves with the same rate that sit nearer the tail than the target. */
  sameRateDebtAhead: bigint;
  /** Part of debtAhead held by Troves with ICR < 100% at the oracle price; redemptions skip these. */
  belowParityDebtAhead: bigint;
  /** debtAhead minus belowParityDebtAhead: the debt actually reachable before the target right now. */
  redeemableDebtAhead: bigint;
  scannedTroves: bigint;
  scanComplete: boolean;
  /** True when the target was found; debtAhead is then complete for this block. */
  positionComplete: boolean;
}
export interface InterestRateBucket {
  lowerRate: bigint;
  upperRateExclusive: bigint;
  troveCount: bigint;
  totalDebt: bigint;
}
export interface BranchInterestRateAnalysis {
  branch: BranchId;
  complete: boolean;
  scannedTroves: bigint;
  totalDebt: bigint;
  minRate: bigint | null;
  maxRate: bigint | null;
  meanRate: bigint | null;
  debtWeightedMeanRate: bigint | null;
  /** Nearest-rank percentiles by Trove count (1e18 = 100%). */
  percentiles: { p10: bigint | null; p25: bigint | null; p50: bigint | null; p75: bigint | null; p90: bigint | null };
  bucketSize: bigint;
  buckets: InterestRateBucket[];
}

export interface WalletTroveDetails {
  owner: Address;
  branch: BranchId;
  discoveredCount: bigint;
  nftBalance: bigint;
  discoveryComplete: boolean;
  detailsComplete: boolean;
  troves: Trove[];
  discovery: "transfer-logs" | "sorted-list";
  scannedFromBlock: bigint | null;
  scannedToBlock: bigint;
}
export interface WalletTroves {
  owner: Address;
  branch: BranchId;
  troves: Array<{ id: bigint; status: TroveStatus }>;
  /** NFT balance at the pinned block. Compare against troves.length. */
  nftBalance: bigint;
  /** True only if the scanned range covered fromBlock..blockNumber and found as many open Troves as nftBalance. */
  complete: boolean;
  /** How the wallet's Troves were discovered: TroveNFT transfer logs from `scannedFromBlock`, or a walk of the sorted Trove list. */
  discovery: "transfer-logs" | "sorted-list";
  /** First block scanned (transfer-logs mode); null in sorted-list mode. */
  scannedFromBlock: bigint | null;
  scannedToBlock: bigint;
  /** Listed Troves whose owner was checked (sorted-list mode); null in transfer-logs mode. */
  scannedTroves: bigint | null;
}
export interface ReadResult<T> { data: T; provenance: ReadProvenance; warnings: string[]; }
export interface ReadOptions {
  /** Pin the read to this block instead of the latest one. Use it to keep several reads consistent. */
  blockNumber?: bigint;
}

export type InitiativeStatusName = "nonexistent" | "warmUp" | "skip" | "claimable" | "claimed" | "unregisterable" | "disabled" | "unknown";
export interface GovernanceState {
  governance: Address;
  lqtyToken: Address;
  boldToken: Address;
  stakingV1: Address;
  epoch: bigint;
  epochStart: bigint;
  secondsWithinEpoch: bigint;
  secondsUntilNextEpoch: bigint;
  epochDuration: bigint;
  votingCutoff: bigint;
  /** True while new votes for an initiative are still accepted this epoch; after the cutoff only vetoes and resets are. */
  upvotesOpen: boolean;
  totalVotes: bigint;
  totalVotesForEpoch: bigint;
  countedVoteLQTY: bigint;
  votingThreshold: bigint;
  boldAccrued: bigint;
  totalLQTYStakedV1: bigint;
  config: { minClaim: bigint; minAccrual: bigint; registrationFee: bigint; registrationThresholdFactor: bigint; unregistrationThresholdFactor: bigint; unregistrationAfterEpochs: bigint; votingThresholdFactor: bigint };
}
export interface InitiativeInfo {
  initiative: Address;
  registered: boolean;
  registeredAtEpoch: bigint;
  status: InitiativeStatusName;
  lastEpochClaim: bigint;
  claimableBold: bigint;
  snapshotVotes: bigint;
  snapshotVetos: bigint;
  snapshotForEpoch: bigint;
  lastCountedEpoch: bigint;
  currentVoteLQTY: bigint;
  currentVetoLQTY: bigint;
}
export interface InitiativeStates {
  epoch: bigint;
  votingThreshold: bigint;
  totalVotes: bigint;
  initiatives: InitiativeInfo[];
}
export interface GovernancePosition {
  owner: Address;
  userProxy: Address;
  userProxyDeployed: boolean;
  stakedLQTY: bigint;
  pendingLusdGain: bigint;
  pendingEthGain: bigint;
  unallocatedLQTY: bigint;
  allocatedLQTY: bigint;
  /** Voting power (LQTY-seconds) at the pinned block, from the contract's own lqtyToVotes. */
  unallocatedVotingPower: bigint;
  allocatedVotingPower: bigint;
  allocations: Array<{ initiative: Address; voteLQTY: bigint; vetoLQTY: bigint; atEpoch: bigint }>;
}

/** One sampled block of a history series. Failed samples keep their block and an error instead of aborting the series. */
export interface HistoryPointBase { blockNumber: bigint; blockHash: string | null; timestamp: string | null; ok: boolean; error: string | null }
export interface BranchHistoryPoint extends HistoryPointBase {
  price: bigint | null; totalCollateral: bigint | null; totalDebt: bigint | null;
  /** Branch total collateral ratio (1e18 = 100%) from the oracle price at that block; null when debt is 0 or the sample failed. */
  totalCollateralRatio: bigint | null; stabilityPoolBold: bigint | null; isShutdown: boolean | null;
}
export interface BranchHistory { branch: BranchId; daysBack: number; requestedSamples: number; points: BranchHistoryPoint[]; failedSamples: number; complete: boolean }
export interface TroveHistoryPoint extends HistoryPointBase {
  status: string | null; collateral: bigint | null; debt: bigint | null; annualInterestRate: bigint | null; price: bigint | null;
  collateralRatio: bigint | null; liquidationPrice: bigint | null; isBelowMcr: boolean | null;
}
export interface TroveHistory { branch: BranchId; troveId: bigint; daysBack: number; requestedSamples: number; points: TroveHistoryPoint[]; failedSamples: number; complete: boolean }

/** How a step behaved when simulated as an eth_call from the owner at the pinned block. "blocked" = not simulated because an earlier step must be mined first. */
export type SimulationStatus = "ok" | "reverted" | "blocked" | "skipped";
export interface PlanStep {
  order: number;
  label: string;
  contract: "StabilityPool" | "Governance" | "LQTY" | "BorrowerOperations" | "CollateralToken" | "CollateralRegistry";
  /** Target contract. Always one of the kit's fixed, verified addresses; never taken from user input. */
  to: Address;
  functionName: string;
  /** Human-readable arguments, bigints as decimal strings. */
  args: string[];
  /** Always "0": no plan sends ETH. */
  valueWei: "0";
  /** Encoded call data to paste into a wallet or signing tool. */
  data: `0x${string}`;
  simulation: { status: SimulationStatus; reason: string | null };
}
/** An UNSIGNED transaction plan. The kit never signs or sends; `ready` means every step that could be simulated succeeded. */
/** Before/after effect of a Trove plan at the pinned block. null fields mean "not applicable" (for example no debt). */
export interface PlanImpact {
  collateralBefore: bigint; collateralAfter: bigint;
  debtBefore: bigint; debtAfter: bigint;
  collateralRatioBefore: bigint | null; collateralRatioAfter: bigint | null;
  liquidationPriceBefore: bigint | null; liquidationPriceAfter: bigint | null;
  /** Branch minimum collateral ratio (MCR); the Trove is liquidatable below it. */
  minimumCollateralRatio: bigint;
  /** Oracle price used, 1e18 USD per collateral unit. */
  price: bigint;
}
export interface TransactionPlan {
  action: string;
  chainId: 1;
  from: Address;
  unsigned: true;
  summary: string[];
  steps: PlanStep[];
  ready: boolean;
  notReadyReason: string | null;
  /** Trove plans only: effect on collateral, debt, ratio and liquidation price. null for plans without a Trove. */
  impact: PlanImpact | null;
}

export type TroveWatchStatus = "zombie" | "liquidatable" | "danger" | "caution" | "healthy";
export interface TroveWatchAlert { severity: "info" | "warning" | "critical"; message: string }
export interface TroveWatchSuggestion {
  action: "add-collateral" | "repay-debt" | "close";
  /** The plan tool that prepares this action (an unsigned plan; nothing is sent). */
  tool: string;
  /** Amount in base units (collateral or BOLD), or null for close. */
  amount: bigint | null;
  resultingCollateralRatio: bigint | null;
  note: string;
}
/** Advisory read of one Trove: where its collateral ratio stands against the branch minimum, and what would restore a target ratio. Not financial advice. */
export interface TroveWatch {
  branch: BranchId; troveId: bigint; status: TroveWatchStatus;
  trove: { status: TroveStatus; collateral: bigint; debt: bigint; annualInterestRate: bigint };
  price: bigint; collateralRatio: bigint | null; minimumCollateralRatio: bigint; targetCollateralRatio: bigint;
  /** Collateral ratio minus the minimum, 1e18 = 100 percentage points. null when there is no debt. */
  bufferToMinimum: bigint | null;
  /** How far the collateral price can fall before liquidation, as a fraction (1e18 = 100%). null when there is no debt. */
  priceDropToLiquidation: bigint | null;
  liquidationPrice: bigint | null;
  alerts: TroveWatchAlert[];
  suggestions: TroveWatchSuggestion[];
}

/** Who may act on a Trove besides its owner, as stored in BorrowerOperations. Zero addresses are reported as null. */
export interface TroveDelegation {
  branch: BranchId; troveId: bigint; owner: Address;
  /** null = nobody restricted: ANY address may add collateral or repay. Equal to the owner = nobody but the owner (and a remove manager). */
  addManager: Address | null;
  /** May withdraw collateral, borrow and CLOSE the Trove. Funds go to `receiver` (the owner when none is set). */
  removeManager: { manager: Address; receiver: Address } | null;
  /** May change the interest rate within [minRate, maxRate], at most once per `minChangePeriodSeconds`. */
  rateDelegate: { account: Address; minRate: bigint; maxRate: bigint; minChangePeriodSeconds: bigint } | null;
  /** Set when the Trove sits in an interest batch (a batch manager then controls its rate). */
  batchManager: Address | null;
  /** Plain-language description of what each configured helper can and cannot do. */
  powers: string[];
}
