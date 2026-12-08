/** Read ABI for who may act on a Trove. Signatures: liquity/bold d262669e AddRemoveManagers.sol and BorrowerOperations.sol (checked by test/abi-drift.test.ts). */
export const delegationReadAbi = [
  { type: "function", name: "addManagerOf", stateMutability: "view", inputs: [{ name: "_troveId", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "removeManagerReceiverOf", stateMutability: "view", inputs: [{ name: "_troveId", type: "uint256" }], outputs: [{ type: "address" }, { type: "address" }] },
  { type: "function", name: "getInterestIndividualDelegateOf", stateMutability: "view", inputs: [{ name: "_troveId", type: "uint256" }], outputs: [{ name: "", type: "tuple", components: [{ name: "account", type: "address" }, { name: "minInterestRate", type: "uint128" }, { name: "maxInterestRate", type: "uint128" }, { name: "minInterestRateChangePeriod", type: "uint256" }] }] },
  { type: "function", name: "interestBatchManagerOf", stateMutability: "view", inputs: [{ name: "_troveId", type: "uint256" }], outputs: [{ type: "address" }] }
] as const;
