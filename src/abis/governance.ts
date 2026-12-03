/**
 * Read-only subset of Liquity V2 Governance (liquity/V2-gov, IGovernance.sol / UserProxyFactory.sol) and of the V1
 * LQTYStaking contract that Governance stakes into. Transcribed from V2-gov commit 8f4bff39 (main on 2026-11-28), which
 * may be ahead of the deployed contract: `npm run smoke` exercises every getter below against mainnet.
 * (Written as plain literals, not built by a helper, so viem can infer argument and return types.)
 */
export const governanceReadAbi = [
  {"type": "function", "name": "epoch", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "epochStart", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "secondsWithinEpoch", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "EPOCH_START", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "EPOCH_DURATION", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "EPOCH_VOTING_CUTOFF", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "MIN_CLAIM", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "MIN_ACCRUAL", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "REGISTRATION_FEE", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "REGISTRATION_THRESHOLD_FACTOR", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "UNREGISTRATION_THRESHOLD_FACTOR", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "UNREGISTRATION_AFTER_EPOCHS", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "VOTING_THRESHOLD_FACTOR", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "boldAccrued", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "getLatestVotingThreshold", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "lqty", "stateMutability": "view", "inputs": [], "outputs": [{"type": "address"}]},
  {"type": "function", "name": "bold", "stateMutability": "view", "inputs": [], "outputs": [{"type": "address"}]},
  {"type": "function", "name": "stakingV1", "stateMutability": "view", "inputs": [], "outputs": [{"type": "address"}]},
  {"type": "function", "name": "getTotalVotesAndState", "stateMutability": "view", "inputs": [], "outputs": [{"type": "tuple", "name": "snapshot", "components": [{"name": "votes", "type": "uint256"}, {"name": "forEpoch", "type": "uint256"}]}, {"type": "tuple", "name": "state", "components": [{"name": "countedVoteLQTY", "type": "uint256"}, {"name": "countedVoteOffset", "type": "uint256"}]}, {"name": "shouldUpdate", "type": "bool"}]},
  {"type": "function", "name": "getInitiativeSnapshotAndState", "stateMutability": "view", "inputs": [{"name": "_initiative", "type": "address"}], "outputs": [{"type": "tuple", "name": "initiativeSnapshot", "components": [{"name": "votes", "type": "uint256"}, {"name": "forEpoch", "type": "uint256"}, {"name": "lastCountedEpoch", "type": "uint256"}, {"name": "vetos", "type": "uint256"}]}, {"type": "tuple", "name": "initiativeState", "components": [{"name": "voteLQTY", "type": "uint256"}, {"name": "voteOffset", "type": "uint256"}, {"name": "vetoLQTY", "type": "uint256"}, {"name": "vetoOffset", "type": "uint256"}, {"name": "lastEpochClaim", "type": "uint256"}]}, {"name": "shouldUpdate", "type": "bool"}]},
  {"type": "function", "name": "getInitiativeState", "stateMutability": "view", "inputs": [{"name": "_initiative", "type": "address"}, {"type": "tuple", "name": "_votesSnapshot", "components": [{"name": "votes", "type": "uint256"}, {"name": "forEpoch", "type": "uint256"}]}, {"type": "tuple", "name": "_votesForInitiativeSnapshot", "components": [{"name": "votes", "type": "uint256"}, {"name": "forEpoch", "type": "uint256"}, {"name": "lastCountedEpoch", "type": "uint256"}, {"name": "vetos", "type": "uint256"}]}, {"type": "tuple", "name": "_initiativeState", "components": [{"name": "voteLQTY", "type": "uint256"}, {"name": "voteOffset", "type": "uint256"}, {"name": "vetoLQTY", "type": "uint256"}, {"name": "vetoOffset", "type": "uint256"}, {"name": "lastEpochClaim", "type": "uint256"}]}], "outputs": [{"name": "status", "type": "uint8"}, {"name": "lastEpochClaim", "type": "uint256"}, {"name": "claimableAmount", "type": "uint256"}]},
  {"type": "function", "name": "registeredInitiatives", "stateMutability": "view", "inputs": [{"name": "_initiative", "type": "address"}], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "userStates", "stateMutability": "view", "inputs": [{"name": "_user", "type": "address"}], "outputs": [{"name": "unallocatedLQTY", "type": "uint256"}, {"name": "unallocatedOffset", "type": "uint256"}, {"name": "allocatedLQTY", "type": "uint256"}, {"name": "allocatedOffset", "type": "uint256"}]},
  {"type": "function", "name": "lqtyAllocatedByUserToInitiative", "stateMutability": "view", "inputs": [{"name": "_user", "type": "address"}, {"name": "_initiative", "type": "address"}], "outputs": [{"name": "voteLQTY", "type": "uint256"}, {"name": "voteOffset", "type": "uint256"}, {"name": "vetoLQTY", "type": "uint256"}, {"name": "vetoOffset", "type": "uint256"}, {"name": "atEpoch", "type": "uint256"}]},
  {"type": "function", "name": "lqtyToVotes", "stateMutability": "view", "inputs": [{"name": "_lqtyAmount", "type": "uint256"}, {"name": "_timestamp", "type": "uint256"}, {"name": "_offset", "type": "uint256"}], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "deriveUserProxyAddress", "stateMutability": "view", "inputs": [{"name": "_user", "type": "address"}], "outputs": [{"type": "address"}]}
] as const;

/** V1 LQTYStaking subset (the contract Governance's UserProxy stakes into). */
export const lqtyStakingV1ReadAbi = [
  {"type": "function", "name": "stakes", "stateMutability": "view", "inputs": [{"name": "_user", "type": "address"}], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "totalLQTYStaked", "stateMutability": "view", "inputs": [], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "getPendingLUSDGain", "stateMutability": "view", "inputs": [{"name": "_user", "type": "address"}], "outputs": [{"type": "uint256"}]},
  {"type": "function", "name": "getPendingETHGain", "stateMutability": "view", "inputs": [{"name": "_user", "type": "address"}], "outputs": [{"type": "uint256"}]}
] as const;
