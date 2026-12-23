# Roadmap

## Phase 0 — Product and source mapping

- [x] Define Agent Kit as a standalone toolkit, separate from BOLD Guardian and Guardian MCP.
- [x] Set V1 scope to read-only Liquity V2 on Ethereum mainnet.
- [x] Define package boundaries and safety/data rules.
- [x] Pin the exact upstream Liquity `bold` repository commit used for V1 (`d262669e`, 2026-11-24).
- [x] Verify deployment addresses (32/32 match upstream manifest) and ABI signatures (hand-checked against upstream interfaces) from the pinned commit.
- [x] Machine-check hand-written ABI fragments against the pinned upstream Solidity (`abi:extract` + `test/abi-drift.test.ts`).
- [ ] Generate ABIs from compiled upstream artifacts instead of hand-written fragments (stronger than signature parsing; needs the Foundry toolchain).
- [x] Node >= 22.12 (required by vitest 5; no CI configured yet), TypeScript ^5.8.

## Phase 1 — Core and EVM foundation

- [x] Implement domain types, units, provenance metadata, and errors.
- [x] Implement a versioned deployment registry (pinned to upstream commit).
- [x] Implement public RPC client and block-pinned contract reads.
- [x] Add tests for registry integrity and numeric conversions (passing).

## Phase 2 — First useful read capabilities

- [x] Resolve shared and branch contracts.
- [x] Read Trove by ID.
- [x] Resolve wallet-owned Troves (log scan + reconciliation).
- [x] Hydrate discovered wallet Troves with full debt, collateral, rate and batch fields at one pinned block.
- [x] Read branch parameters and oracle/price-feed state with fallback status.
- [x] Read Stability Pool state and account deposits.
- [x] Add deterministic health and simple-interest calculations.
- [x] Live mainnet validation (`npm run smoke`, `npm run live:redemption`) passes.
- [x] Live check of `liquity_get_trove_health` on a real Trove (matches hand calculation).
- [ ] **Release gate remainder:** live check of `liquity_get_wallet_troves` on a real wallet (default log-free mode; works on Free-tier RPC plans).
- [x] Bounded sorted-Trove pages via `MultiTroveGetter`, with collateral index resolved from the on-chain registry.
- [ ] Debt-in-front and rate-distribution reads.

## Phase 3 — Agent interface

- [x] Publish JSON Schemas and tool descriptions (generated, sync-tested).
- [x] Add example agent workflows and a framework-neutral tool loop.
- [x] Add MCP adapter over the shared tool functions (`src/mcp`, `npm run mcp`).
- [x] Test with MCP Inspector and at least one agent client (Inspector and Claude Desktop both connected; tools called live on mainnet).

## Phase 4 — Write planning (not automatic execution)

- [ ] Build unsigned transaction request builders.
- [ ] Add precondition checks, quote freshness, and simulation hooks.
- [ ] Require explicit caller-controlled signing and submission outside the kit.

## Release gates

A capability is not marked supported until it has unit tests, mocked integration tests, verified ABI/address provenance, and at least one live read check against its stated network. A deployment entry is not marked verified merely because an address appears in documentation.


## v0.3.2 / v0.3.3 completed

- Redemption position and branch-local debt-ahead calculation, walking the on-chain list tail-first (lowest rate is redeemed first). v0.3.2 walked from the head, which inverted the result; fixed in v0.3.3.
- Branch interest-rate distribution: nearest-rank percentiles, simple mean, debt-weighted mean and histogram.
- Both scans are bounded and expose completeness flags.

## Remaining validation

- Run the existing mainnet smoke checks and add live redemption-position/rate-analysis checks against a configured Ethereum RPC.
- Do not treat branch-local debt ahead as a forecast of the amount that will be redeemed; branch routing and transaction-time eligibility remain external factors.

## Free MCP ecosystem (in progress)

Rule: no feature may require a paid RPC plan or wide `eth_getLogs`; where a free tier cannot serve a query, the tool degrades and says so.

- [x] Phase 1 — V2 governance and LQTY staking reads (state, initiatives by address, wallet position). Mock-tested; live smoke pending.
- [x] Phase 2 — `npm run doctor`: probes the RPC for log range and archive support, prints a ready Claude Desktop config. Mock-tested; live run pending.
- [x] Phase 3 (first part) — sampled, block-pinned branch and Trove history, no log scans. Mock-tested; live smoke pending. Governance and Stability Pool history to follow.
- [x] Phase 4a — unsigned plans for Stability Pool (deposit, withdraw, claim) and LQTY staking (stake, unstake): fixed allowlist, eth_call simulation, never signs. Mock-tested; live smoke pending. Next: governance vote allocation, then Trove operations (higher risk, separate design).
- [ ] Phase 5 — hosted HTTP server design, MCP prompts, CI.

## Current roadmap (updated 2026-12-20, from v0.13.3)

Built: reads, Trove/Stability Pool/LQTY/redemption plans, helper-wallet delegation, wallet signer, Trove watcher, chat agent runtime, yield overview and position advice, public HTTP MCP server.

Next, in order (governance and PIL reminders: done in v0.14.0, vote allocation still open; new-venue alerts: done in v0.15.0, event shape pending a live check):

1. **Governance and PIL reminders**: epoch-end alerts, unallocated LQTY, initiatives near disqualification, PIL (incentivised liquidity) to-dos. Scheduler jobs plus a read tool; the vote-allocation plan comes with it.
2. **New yield venue alerts**: new initiatives and newly listed BOLD venues (DefiLlama diff plus on-chain initiative state; free-RPC friendly, no wide log scans).
3. **Arbitrage and opportunity-cost agent** (see below).
4. **Verified path for the most-used BOLD vaults** (see below).
5. **Guardian bot connection**: awaiting the bot's details.
6. **Always-on hosting recipe**: small VPS or container, TLS proxy, dedicated RPC key.

### Arbitrage and opportunity-cost agent (information only)

Goal: for a given amount of BOLD, compare where it earns most after real costs, and flag when a move is worth it.

- Compares: each branch's Stability Pool, outside BOLD venues (LP pools, vaults), holding, and the redemption route when BOLD trades under $1.
- Costs modelled: gas (current base fee, per-step gas from simulation), swap and pool fees, slippage from pool reserves, the redemption fee (already read on-chain), and the time cost: breakeven days for a move at the current yield gap.
- Opportunity cost: yield given up per day by staying put versus the best alternative, net of costs, plus the risks each route carries (liquidation exposure for pools, reward-token fade, smart-contract risk for third-party venues).
- Needs a market price for BOLD and pool reserves: free sources only (on-chain pool reads for Curve and Uniswap, DefiLlama prices). Until then the kit cannot say whether BOLD is above or below $1.
- Output: ranked options with net yield, breakeven, and risks. It recommends nothing with certainty and builds plans only for venues on the verified list below.
- Honest limit: true arbitrage (buying BOLD under $1 and redeeming) depends on execution speed and price impact the kit can only estimate. It will present the calculation, not promise profit.

### Verified path for the most-used vaults (yBOLD, Flex and similar)

Goal: deposit and withdraw plans for third-party BOLD vaults with the same safety bar as the built-in plans, chosen by usage (TVL ranking from DefiLlama), one vault at a time.

- Per vault: pinned address and verified source, ABI drift check against the published source, an allowlisted call set (deposit, redeem or withdraw, approve of the exact amount), simulation at a pinned block, and the vault's own state read (share price, TVL, fees, caps, pause status).
- Review gate: a vault enters only after a written review (admin and upgrade powers, strategy, audit reports, incidents) and ships with its risks stated in every plan.
- "Formally verified" scope: the kit cannot formally verify a third party's contract. What it can offer: property and invariant tests of the kit's own plan logic (for example: a plan never moves funds to an address other than the owner's, never exceeds the stated amount, always uses exact approvals), and a list of which vaults have published formal-verification or audit reports, shown to the user. If a vault has a public formal-verification report (for example from a verification provider), the review cites it; the kit does not claim the verification as its own.
- Order: the single most-used vault first, shipped as an allowlist addition with tests, then the next.

### Status of the arbitrage and opportunity-cost agent (v0.16.0)

Built: `liquity_analyze_bold_routes` (market price from DefiLlama, gas from the node, redemption fee on-chain, ranked options, breakeven days, opportunity cost per day, redeem-under-par check). Still to do: on-chain Curve/Uniswap pool reads for real slippage, per-step gas from simulation instead of rough units, exit costs.
