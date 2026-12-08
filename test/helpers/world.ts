import { governanceReadAbi, lqtyStakingV1ReadAbi } from "../../src/abis/governance.js";
import { encodeAbiParameters, getAddress, keccak256, parseAbiParameters, zeroAddress, type Address } from "viem";
import { MockChain } from "./mock-chain.js";
import { LIQUITY_V2_MAINNET } from "../../src/evm/deployments.js";
import { borrowerOperationsReadAbi } from "../../src/abis/borrower-operations.js";
import { priceFeedAbi } from "../../src/abis/price-feed.js";
import { stabilityPoolReadAbi } from "../../src/abis/stability-pool.js";
import { erc721TransferEvent, troveNftReadAbi } from "../../src/abis/trove-nft.js";
import { troveManagerReadAbi } from "../../src/abis/trove-manager.js";
import { erc20Abi } from "../../src/abis/erc20.js";
import { collateralRegistryReadAbi, multiTroveGetterAbi } from "../../src/abis/multi-trove-getter.js";

export const E18 = 10n ** 18n;
export const OWNER = getAddress("0x1111111111111111111111111111111111111111");
export const OTHER = getAddress("0x2222222222222222222222222222222222222222");
export const BATCH_MANAGER = getAddress("0x3333333333333333333333333333333333333333");
export const TROVE_ID = BigInt(keccak256(encodeAbiParameters(parseAbiParameters("address, address, uint256"), [OWNER, OWNER, 0n]))); // same derivation as BorrowerOperations.openTrove

export interface TroveState { status: number; coll: bigint; debt: bigint; recorded: bigint; rate: bigint; batch: Address; batchShares: bigint; owner: Address }
export type MockSortedTrove = { id: bigint; entireDebt: bigint; entireColl: bigint; redistBoldDebtGain: bigint; redistCollGain: bigint; accruedInterest: bigint; recordedDebt: bigint; annualInterestRate: bigint; accruedBatchManagementFee: bigint; lastInterestRateAdjTime: bigint; stake: bigint; lastDebtUpdateTime: bigint; interestBatchManager: Address; batchDebtShares: bigint; snapshotETH: bigint; snapshotBoldDebt: bigint };
export interface World {
  chain: MockChain;
  sortedTroves: MockSortedTrove[];
  lastZombieTroveId: bigint;
  troves: Map<bigint, TroveState>;
  priceSource: number; oracleFailure: boolean; price: bigint; lastGood: bigint; shutdown: boolean;
  nftBalance: Map<string, bigint>;
  spDeposits: Map<string, { initial: bigint; compounded: bigint; collGain: bigint; yieldGain: bigint; yieldPending: bigint; stashed: bigint }>;
}

/** Mock WETH branch + BOLD token. Values are deliberately round so expected results are checkable by hand. */
export function makeWorld(): World {
  const chain = new MockChain();
  const b = LIQUITY_V2_MAINNET.branches.WETH.contracts;
  const w: World = { chain, sortedTroves: [], lastZombieTroveId: 0n, troves: new Map(), priceSource: 0, oracleFailure: false, price: 2000n * E18, lastGood: 1990n * E18, shutdown: false, nftBalance: new Map(), spDeposits: new Map() };
  const t = (id: bigint) => w.troves.get(id) ?? { status: 0, coll: 0n, debt: 0n, recorded: 0n, rate: 0n, batch: zeroAddress, batchShares: 0n, owner: zeroAddress };

  chain.add(LIQUITY_V2_MAINNET.shared.boldToken.address, { abi: erc20Abi, call: (fn) => ({ symbol: "BOLD", decimals: 18, totalSupply: 75_000_000n * E18, balanceOf: 0n } as Record<string, unknown>)[fn] });
  chain.add(LIQUITY_V2_MAINNET.shared.collateralRegistry.address, { abi: collateralRegistryReadAbi, call(fn, [index]) {
    if (fn === "totalCollaterals") return 3n;
    const tokens = [
      LIQUITY_V2_MAINNET.branches.WETH.collateralToken,
      LIQUITY_V2_MAINNET.branches.wstETH.collateralToken,
      LIQUITY_V2_MAINNET.branches.rETH.collateralToken
    ];
    return tokens[Number(index)];
  } });
  chain.add(LIQUITY_V2_MAINNET.shared.multiTroveGetter.address, { abi: multiTroveGetterAbi, call(fn, [collIndex, startIndex, count]) {
    if (fn !== "getMultipleSortedTroves" || collIndex !== 0n) throw new Error("unexpected MultiTroveGetter call");
    const all = w.sortedTroves.length ? w.sortedTroves : [
      { id: 101n, entireDebt: 1000n * E18, entireColl: 2n * E18, redistBoldDebtGain: 0n, redistCollGain: 0n, accruedInterest: 1n * E18, recordedDebt: 999n * E18, annualInterestRate: 3n * E18 / 100n, accruedBatchManagementFee: 0n, lastInterestRateAdjTime: 10n, stake: 2n * E18, lastDebtUpdateTime: 10n, interestBatchManager: zeroAddress, batchDebtShares: 0n, snapshotETH: 0n, snapshotBoldDebt: 0n },
      { id: 202n, entireDebt: 2000n * E18, entireColl: 3n * E18, redistBoldDebtGain: 0n, redistCollGain: 0n, accruedInterest: 2n * E18, recordedDebt: 1998n * E18, annualInterestRate: 4n * E18 / 100n, accruedBatchManagementFee: 1n, lastInterestRateAdjTime: 11n, stake: 3n * E18, lastDebtUpdateTime: 11n, interestBatchManager: BATCH_MANAGER, batchDebtShares: 5n, snapshotETH: 0n, snapshotBoldDebt: 0n }
    ];
    // Mirrors MultiTroveGetter: idx >= 0 walks from the head; idx < 0 walks from the tail starting at -(idx+1).
    const idx = startIndex as bigint;
    if (idx >= 0n) return all.slice(Number(idx), Number(idx) + Number(count));
    const fromTail = Number(-(idx + 1n));
    return [...all].reverse().slice(fromTail, fromTail + Number(count));
  } });
  chain.add(b.troveManager, { abi: troveManagerReadAbi, call(fn, [id]) {
    if (fn === "lastZombieTroveId") return w.lastZombieTroveId;
    const s = t(id as bigint);
    switch (fn) {
      case "getTroveStatus": return s.status;
      case "getTroveAnnualInterestRate": return s.rate;
      case "getLatestTroveData": return { entireDebt: s.debt, entireColl: s.coll, redistBoldDebtGain: 0n, redistCollGain: 0n, accruedInterest: s.debt - s.recorded, recordedDebt: s.recorded, annualInterestRate: s.rate, weightedRecordedDebt: 0n, accruedBatchManagementFee: 0n, lastInterestRateAdjTime: 1n };
      case "Troves": return [s.recorded, s.coll, 0n, s.status, 0n, 0n, 0n, /* stale per-Trove rate on purpose */ 1n, s.batch, s.batchShares];
      default: throw new Error(fn);
    }
  } });
  chain.add(b.troveNFT, { abi: troveNftReadAbi, call(fn, [arg]) {
    if (fn === "ownerOf") { const s = w.troves.get(arg as bigint); if (!s) throw new Error("ERC721NonexistentToken"); return s.owner; }
    return w.nftBalance.get(String(arg).toLowerCase()) ?? 0n;
  } });
  chain.add(b.borrowerOperations, { abi: borrowerOperationsReadAbi, call: (fn) => ({ MCR: 11n * E18 / 10n, CCR: 15n * E18 / 10n, SCR: 11n * E18 / 10n, BCR: 10n * E18 / 100n, getEntireBranchDebt: 100_000_000n * E18, getEntireBranchColl: 90_000n * E18, hasBeenShutDown: w.shutdown } as Record<string, unknown>)[fn] });
  chain.add(b.priceFeed, { abi: priceFeedAbi, call: (fn) => fn === "fetchPrice" ? [w.price, w.oracleFailure] : fn === "lastGoodPrice" ? w.lastGood : w.priceSource });
  chain.add(b.stabilityPool, { abi: stabilityPoolReadAbi, call(fn, [who]) {
    const d = w.spDeposits.get(String(who).toLowerCase());
    switch (fn) {
      case "getTotalBoldDeposits": return 20_000_000n * E18;
      case "getCollBalance": return 5n * E18;
      case "getYieldGainsOwed": return 100n * E18;
      case "getYieldGainsPending": return 7n * E18;
      case "deposits": return d?.initial ?? 0n;
      case "stashedColl": return d?.stashed ?? 0n;
      case "getDepositorCollGain": return d?.collGain ?? 0n;
      case "getDepositorYieldGain": return d?.yieldGain ?? 0n;
      case "getDepositorYieldGainWithPending": return (d?.yieldGain ?? 0n) + (d?.yieldPending ?? 0n);
      case "getCompoundedBoldDeposit": return d?.compounded ?? 0n;
      default: throw new Error(fn);
    }
  } });
  return w;
}

export function addTrove(w: World, id: bigint, patch: Partial<TroveState> = {}) {
  w.troves.set(id, { status: 1, coll: 2n * E18, debt: 1000n * E18, recorded: 990n * E18, rate: 5n * E18 / 100n, batch: zeroAddress, batchShares: 0n, owner: OWNER, ...patch });
}
export { erc721TransferEvent };

export function sortedRow(id: bigint, debt: bigint, rate: bigint, patch: Partial<MockSortedTrove> = {}): MockSortedTrove {
  return {
    id, entireDebt: debt, entireColl: 2n * E18, redistBoldDebtGain: 0n, redistCollGain: 0n,
    accruedInterest: 0n, recordedDebt: debt, annualInterestRate: rate, accruedBatchManagementFee: 0n,
    lastInterestRateAdjTime: 1n, stake: E18, lastDebtUpdateTime: 1n, interestBatchManager: zeroAddress,
    batchDebtShares: 0n, snapshotETH: 0n, snapshotBoldDebt: 0n, ...patch
  };
}

export const LQTY_TOKEN = getAddress("0x6DEA81C8171D0bA574754EF6F8b412F2Ed88c54D");
export const STAKING_V1 = getAddress("0x5555555555555555555555555555555555555555");
export const INIT_A = getAddress("0x00000000000000000000000000000000000000a1");
export const INIT_B = getAddress("0x00000000000000000000000000000000000000b2");
export const INIT_UNKNOWN = getAddress("0x00000000000000000000000000000000000000c3");
export const mockProxyOf = (user: string) => getAddress(`0x${keccak256(user as `0x${string}`).slice(26)}`);

export interface MockInitiative { registeredAt: bigint; status: number; lastEpochClaim: bigint; claimable: bigint; votes: bigint; vetos: bigint; forEpoch: bigint; lastCounted: bigint; voteLQTY: bigint; vetoLQTY: bigint }
export interface MockUserGov { unallocated: bigint; unallocatedOffset: bigint; allocated: bigint; allocatedOffset: bigint; staked: bigint; pendingLusd: bigint; pendingEth: bigint; deployed: boolean; allocations: Map<string, { voteLQTY: bigint; vetoLQTY: bigint; atEpoch: bigint }> }
export interface GovWorld {
  epoch: bigint; secondsWithinEpoch: bigint; bold: Address; lqty: Address; shouldUpdate: boolean;
  totalVotes: bigint; threshold: bigint; boldAccrued: bigint; totalStakedV1: bigint;
  initiatives: Map<string, MockInitiative>; users: Map<string, MockUserGov>;
}
/** Adds a mock V2 Governance + V1 staking contract to a world and returns its mutable state. */
export function addGovernance(w: World): GovWorld {
  const gov: GovWorld = { epoch: 50n, secondsWithinEpoch: 100_000n, bold: getAddress(LIQUITY_V2_MAINNET.shared.boldToken.address), lqty: LQTY_TOKEN, shouldUpdate: false,
    totalVotes: 1_000_000n * E18, threshold: 20_000n * E18, boldAccrued: 300n * E18, totalStakedV1: 5_000_000n * E18, initiatives: new Map(), users: new Map() };
  const gAddr = getAddress(LIQUITY_V2_MAINNET.shared.governance.address);
  const constants: Record<string, bigint> = { EPOCH_START: 1_700_000_000n, EPOCH_DURATION: 604_800n, EPOCH_VOTING_CUTOFF: 518_400n, MIN_CLAIM: 500n * E18, MIN_ACCRUAL: 1_000n * E18, REGISTRATION_FEE: 100n * E18,
    REGISTRATION_THRESHOLD_FACTOR: E18 / 10_000n, UNREGISTRATION_THRESHOLD_FACTOR: 3n * E18, UNREGISTRATION_AFTER_EPOCHS: 4n, VOTING_THRESHOLD_FACTOR: E18 / 50n };
  const init = (a: unknown) => gov.initiatives.get(String(a).toLowerCase());
  const user = (a: unknown) => gov.users.get(String(a).toLowerCase());
  const userByProxy = (p: unknown) => [...gov.users.entries()].find(([addr]) => mockProxyOf(addr).toLowerCase() === String(p).toLowerCase())?.[1];
  w.chain.add(gAddr, { abi: governanceReadAbi as never, call(fn, args) {
    if (fn in constants) return constants[fn];
    switch (fn) {
      case "epoch": return gov.epoch;
      case "epochStart": return constants.EPOCH_START! + (gov.epoch - 1n) * 604_800n;
      case "secondsWithinEpoch": return gov.secondsWithinEpoch;
      case "boldAccrued": return gov.boldAccrued;
      case "getLatestVotingThreshold": return gov.threshold;
      case "lqty": return gov.lqty;
      case "bold": return gov.bold;
      case "stakingV1": return STAKING_V1;
      case "getTotalVotesAndState": return [{ votes: gov.totalVotes, forEpoch: gov.epoch - 1n }, { countedVoteLQTY: 900_000n * E18, countedVoteOffset: 0n }, gov.shouldUpdate];
      case "getInitiativeSnapshotAndState": { const i = init(args[0]); return [{ votes: i?.votes ?? 0n, forEpoch: i?.forEpoch ?? 0n, lastCountedEpoch: i?.lastCounted ?? 0n, vetos: i?.vetos ?? 0n }, { voteLQTY: i?.voteLQTY ?? 0n, voteOffset: 0n, vetoLQTY: i?.vetoLQTY ?? 0n, vetoOffset: 0n, lastEpochClaim: i?.lastEpochClaim ?? 0n }, false]; }
      case "getInitiativeState": { const i = init(args[0]); return [i?.status ?? 0, i?.lastEpochClaim ?? 0n, i?.claimable ?? 0n]; }
      case "registeredInitiatives": return init(args[0])?.registeredAt ?? 0n;
      case "userStates": { const u = user(args[0]); return [u?.unallocated ?? 0n, u?.unallocatedOffset ?? 0n, u?.allocated ?? 0n, u?.allocatedOffset ?? 0n]; }
      case "lqtyAllocatedByUserToInitiative": { const a = user(args[0])?.allocations.get(String(args[1]).toLowerCase()); return [a?.voteLQTY ?? 0n, 0n, a?.vetoLQTY ?? 0n, 0n, a?.atEpoch ?? 0n]; }
      case "lqtyToVotes": return (args[0] as bigint) * (args[1] as bigint) - (args[2] as bigint);
      case "deriveUserProxyAddress": return mockProxyOf(String(args[0]));
      default: throw new Error(`mock governance: ${fn}`);
    }
  } });
  w.chain.add(STAKING_V1, { abi: lqtyStakingV1ReadAbi as never, call(fn, args) {
    switch (fn) {
      case "totalLQTYStaked": return gov.totalStakedV1;
      case "stakes": return userByProxy(args[0])?.staked ?? 0n;
      case "getPendingLUSDGain": return userByProxy(args[0])?.pendingLusd ?? 0n;
      case "getPendingETHGain": return userByProxy(args[0])?.pendingEth ?? 0n;
      default: throw new Error(`mock staking: ${fn}`);
    }
  } });
  // eth_getCode for a user's proxy: set via setGovUser(..., { deployed: true }).
  return gov;
}
export function setGovUser(w: World, gov: GovWorld, who: Address, patch: Partial<MockUserGov> = {}) {
  const u: MockUserGov = { unallocated: 0n, unallocatedOffset: 0n, allocated: 0n, allocatedOffset: 0n, staked: 0n, pendingLusd: 0n, pendingEth: 0n, deployed: true, allocations: new Map(), ...patch };
  gov.users.set(who.toLowerCase(), u);
  if (u.deployed) w.chain.codeAddresses.add(mockProxyOf(who).toLowerCase());
}
