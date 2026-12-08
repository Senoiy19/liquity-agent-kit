# Changelog

## 0.8.0

- Helper-wallet delegation, using Liquity's own permissions. New read tool `liquity_get_trove_delegation` and four unsigned plan tools: `liquity_plan_trove_set_add_manager`, `_set_remove_manager`, `_set_rate_delegate`, `_revoke_helpers`. Owner only.
- Roles are narrow and described in plain language: an add manager can only give money to a Trove (but setting one blocks everyone else from topping up); a rate delegate can change the rate only inside a range and period; a remove manager can withdraw, borrow and close, with all proceeds forced to the owner (the kit refuses any other receiver).
- Existing Trove plans now work when signed by a helper: a remove manager may plan withdraw/borrow, a rate delegate may plan rate changes inside its range, and an add-manager restriction is reported before you sign. Close stays owner-only.
- Allowlist is now eighteen calls. Upstream signature check covers the new write calls and the delegation getters (51 functions). Tool count 34 -> 39.

## 0.7.0

- Added `liquity_plan_trove_open` (unsigned): opens a new Trove owned by the signer with no managers or receiver. Handles the collateral approval and the separate 0.0375 WETH gas-compensation approval that non-WETH branches need, computes hints and the upfront fee on-chain, enforces minimum debt and ratio checks, and reports the Trove ID it will get.
- Allowlist is now fourteen calls (`openTrove`). `openTrove` is rejected unless the Trove owner is the signer and every manager/receiver is zero. WETH may be approved to another branch's BorrowerOperations, only for the gas compensation.
- Upstream signature check now covers `openTrove` and `predictOpenTroveUpfrontFee` (43 functions). Tool count 33 -> 34.

## 0.6.0

- Added six **Trove maintenance plan** tools (unsigned): `liquity_plan_trove_add_collateral`, `_withdraw_collateral`, `_borrow`, `_repay`, `_change_rate`, `_close`. Each simulates from the owner's address at one pinned block and reports the collateral ratio and liquidation price before and after.
- Added `liquity_watch_trove`: read-only advisory (healthy / caution / danger / liquidatable / zombie) with suggested collateral or repayment to reach a target ratio.
- Allowlist widened from six to thirteen calls (BorrowerOperations x6, collateral `approve` to the same branch's BorrowerOperations only). Owner-only actions are blocked for other wallets; the kit never takes a target address from the caller.
- Hint helpers and BorrowerOperations write ABIs checked against upstream Solidity (41 functions). Tool count 26 -> 33.

## 0.5.0

- Added five **unsigned transaction plan** tools: `liquity_plan_stability_pool_deposit`, `_withdraw`, `_claim`, `liquity_plan_lqty_stake`, `_unstake`. Each returns the target contract, encoded call data and an `eth_call` simulation from the owner's address at one pinned block. The kit still never signs, sends or holds keys.
- Safety: closed six-call allowlist, targets from the verified manifest, approvals for the exact amount to the owner's own Governance UserProxy only, no ETH value, positive `uint256` amounts, LQTY address cross-checked on-chain.
- Upstream signature check extended to the Stability Pool write functions.
- New `plan` side-effect class; the MCP server exposes it alongside `read` and `compute`.
- New smoke checks that simulate plans against mainnet. Tool count 21 -> 26.

## 0.4.0

- Added V2 governance and staking reads: `liquity_get_governance_state`, `liquity_get_initiative_states`, `liquity_get_governance_position` (no event logs).
- Added sampled, block-pinned history: `liquity_get_branch_history`, `liquity_get_trove_history` (no event logs).
- Added `npm run doctor`: probes an RPC's log range and old-state support and prints a Claude Desktop config.
- Wallet Trove lookup works without logs (sorted-list mode, used when `fromBlock` is omitted).
- Provider error reasons are surfaced (URL-stripped) with a hint when a plan limits `eth_getLogs`.
- Dependencies: `cross-spawn` 7.1.2, `ws` forced to 8.23.1 via `overrides`, `vitest` 5.x. `npm audit` is clean. Node 22.12+ is now required.
- Tool count 16 -> 21; 140 tests.

## 0.3.5

- Live redemption script and stdio MCP server; verified live and through Claude Desktop.
