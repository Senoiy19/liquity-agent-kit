/**
 * WRITE ABIs, used ONLY to encode unsigned transaction plans (src/evm/plans.ts). Nothing in this kit sends a transaction.
 *   - Stability Pool: contracts/src/Interfaces/IStabilityPool.sol at liquity/bold d262669e (checked by test/abi-drift.test.ts).
 *   - Governance: liquity/V2-gov src/Governance.sol at 8f4bff39: `depositLQTY(uint256)` and `withdrawLQTY(uint256)` (the
 *     single-argument overloads). Signatures are pinned in test/plans.test.ts.
 *   - ERC-20 approve/allowance: standard; used only to let the user's Governance UserProxy pull LQTY.
 * Keep this list as short as the feature set: every entry widens what a plan can ask a wallet to sign.
 */
export const stabilityPoolWriteAbi = [
  { type: "function", name: "provideToSP", stateMutability: "nonpayable", inputs: [{ name: "_topUp", type: "uint256" }, { name: "_doClaim", type: "bool" }], outputs: [] },
  { type: "function", name: "withdrawFromSP", stateMutability: "nonpayable", inputs: [{ name: "_amount", type: "uint256" }, { name: "_doClaim", type: "bool" }], outputs: [] },
  { type: "function", name: "claimAllCollGains", stateMutability: "nonpayable", inputs: [], outputs: [] }
] as const;

export const governanceWriteAbi = [
  { type: "function", name: "depositLQTY", stateMutability: "nonpayable", inputs: [{ name: "_lqtyAmount", type: "uint256" }], outputs: [] },
  { type: "function", name: "withdrawLQTY", stateMutability: "nonpayable", inputs: [{ name: "_lqtyAmount", type: "uint256" }], outputs: [] }
] as const;

export const erc20ApproveAbi = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] }
] as const;
export const erc20AllowanceAbi = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] }
] as const;

/**
 * BorrowerOperations Trove-maintenance calls (liquity/bold d262669e, checked by test/abi-drift.test.ts). Plans only.
 * Permissions (from the contract): addColl/repayBold need the Trove owner or its add-manager; withdrawColl, withdrawBold,
 * adjustTroveInterestRate (owner or interest delegate) and closeTrove need the owner or remove-manager.
 */
export const borrowerOperationsWriteAbi = [
  { type: "function", name: "addColl", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_collAmount", type: "uint256" }], outputs: [] },
  { type: "function", name: "withdrawColl", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_collWithdrawal", type: "uint256" }], outputs: [] },
  { type: "function", name: "withdrawBold", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_boldAmount", type: "uint256" }, { name: "_maxUpfrontFee", type: "uint256" }], outputs: [] },
  { type: "function", name: "repayBold", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_boldAmount", type: "uint256" }], outputs: [] },
  { type: "function", name: "adjustTroveInterestRate", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_newAnnualInterestRate", type: "uint256" }, { name: "_upperHint", type: "uint256" }, { name: "_lowerHint", type: "uint256" }, { name: "_maxUpfrontFee", type: "uint256" }], outputs: [] },
  { type: "function", name: "openTrove", stateMutability: "nonpayable", inputs: [{ name: "_owner", type: "address" }, { name: "_ownerIndex", type: "uint256" }, { name: "_collAmount", type: "uint256" }, { name: "_boldAmount", type: "uint256" }, { name: "_upperHint", type: "uint256" }, { name: "_lowerHint", type: "uint256" }, { name: "_annualInterestRate", type: "uint256" }, { name: "_maxUpfrontFee", type: "uint256" }, { name: "_addManager", type: "address" }, { name: "_removeManager", type: "address" }, { name: "_receiver", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "setAddManager", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_manager", type: "address" }], outputs: [] },
  { type: "function", name: "setRemoveManagerWithReceiver", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_manager", type: "address" }, { name: "_receiver", type: "address" }], outputs: [] },
  { type: "function", name: "setInterestIndividualDelegate", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }, { name: "_delegate", type: "address" }, { name: "_minInterestRate", type: "uint128" }, { name: "_maxInterestRate", type: "uint128" }, { name: "_newAnnualInterestRate", type: "uint256" }, { name: "_upperHint", type: "uint256" }, { name: "_lowerHint", type: "uint256" }, { name: "_maxUpfrontFee", type: "uint256" }, { name: "_minInterestRateChangePeriod", type: "uint256" }], outputs: [] },
  { type: "function", name: "removeInterestIndividualDelegate", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }], outputs: [] },
  { type: "function", name: "closeTrove", stateMutability: "nonpayable", inputs: [{ name: "_troveId", type: "uint256" }], outputs: [] }
] as const;

/** CollateralRegistry.redeemCollateral: burns the caller's BOLD and sends back collateral from the lowest-rate Troves of every redeemable branch. No approval is needed. */
export const collateralRegistryWriteAbi = [
  { type: "function", name: "redeemCollateral", stateMutability: "nonpayable", inputs: [{ name: "_boldAmount", type: "uint256" }, { name: "_maxIterationsPerCollateral", type: "uint256" }, { name: "_maxFeePercentage", type: "uint256" }], outputs: [] }
] as const;
