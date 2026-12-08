/** Read ABIs for sorted-list hints and upfront-fee prediction. Signatures: liquity/bold d262669e HintHelpers.sol and SortedTroves.sol (checked by test/abi-drift.test.ts). */
const u = "uint256" as const;
export const hintHelpersReadAbi = [
  { type: "function", name: "getApproxHint", stateMutability: "view", inputs: [{ name: "_collIndex", type: u }, { name: "_interestRate", type: u }, { name: "_numTrials", type: u }, { name: "_inputRandomSeed", type: u }], outputs: [{ name: "hintId", type: u }, { name: "diff", type: u }, { name: "latestRandomSeed", type: u }] },
  { type: "function", name: "predictOpenTroveUpfrontFee", stateMutability: "view", inputs: [{ name: "_collIndex", type: u }, { name: "_borrowedAmount", type: u }, { name: "_interestRate", type: u }], outputs: [{ type: u }] },
  { type: "function", name: "predictAdjustTroveUpfrontFee", stateMutability: "view", inputs: [{ name: "_collIndex", type: u }, { name: "_troveId", type: u }, { name: "_debtIncrease", type: u }], outputs: [{ type: u }] },
  { type: "function", name: "predictAdjustInterestRateUpfrontFee", stateMutability: "view", inputs: [{ name: "_collIndex", type: u }, { name: "_troveId", type: u }, { name: "_newInterestRate", type: u }], outputs: [{ type: u }] }
] as const;
export const sortedTrovesReadAbi = [
  { type: "function", name: "findInsertPosition", stateMutability: "view", inputs: [{ name: "_annualInterestRate", type: u }, { name: "_prevId", type: u }, { name: "_nextId", type: u }], outputs: [{ type: u }, { type: u }] }
] as const;
