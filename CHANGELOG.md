# Changelog

## 0.16.2

- Verified through Claude Desktop on mainnet: route analysis, yield overview, governance reminders and the redeem plan preview.
- Fix: Aerodrome and Velodrome pools (Base and Optimism only) are dropped from the outside-venue list even when DefiLlama files them under Ethereum.
- Fix: the redeem plan warning no longer says the kit does not know the market price; it points to `liquity_analyze_bold_routes`.

## 0.16.1

- Verified live on mainnet: BOLD price, redemption fee, gas, ETH price and yields all came back. Route analysis now also reports `bestActionable` and `opportunityCostActionableUsdPerDay`, because the top-ranked option is often a third-party pool the kit cannot act on.

## 0.16.0

- New tool `liquity_analyze_bold_routes` (information only): compares holding BOLD, each branch's Stability Pool and third-party venues (DefiLlama) for an amount and horizon, after gas. Shows the opportunity cost of staying put per day, the days of extra yield needed to pay for a move, and whether buying BOLD under par and redeeming it through the protocol pays (BOLD market price from DefiLlama's free coins API, the protocol's redemption fee, gas, stated slippage). Gas units are rough, pool depth is not modelled, and the kit prepares transactions only for Stability Pools. Without a market price the redemption part is skipped with a warning.
- New `fetchBoldMarketPrice` (validated, cached 60 s), pure `compareRoutes`, `analyzeBoldRoutes`.
- Rate-limited as a heavy tool on the public HTTP server.

## 0.15.3

- Verified live: a 20,000-block backfill found 4 registered initiatives on mainnet from 7 Governance logs.
- Fix: Governance stores the maximum number (2^256-1) for an initiative that was unregistered later; the discovery counted it as registered. It is now treated as not registered.
- `npm run venues -- --backfill-blocks N` now saves the initiatives it finds (without alerts) so governance reminders use them; new `VenueWatcher.adopt`.

## 0.15.2

- Initiative discovery no longer depends on knowing Liquity's exact event definition (it could not be confirmed from the sources reachable here). The scan now collects every address-shaped value from any Governance log and asks the contract (`registeredInitiatives`) which are initiatives. A registration, or votes arriving at an existing initiative, both reveal it. Initiatives registered within the last two epochs alert as new; older ones are added to the governance reminders silently. Non-initiatives are remembered so they are not re-checked.
- `npm run venues -- --backfill-blocks N` now also prints how many address-shaped values it saw and which are registered initiatives.

## 0.15.1

- Governance log scan hit HTTP 429 on a free key and lost its progress. It now sends 2 requests at a time instead of 4, retries a rate-limited request up to 5 times with waits of 0.5/1/2/4/8 s, and if the RPC still refuses it stops early, keeps the blocks already scanned and reports it instead of failing.

## 0.15.0

- New-venue alerts (`VenueWatcher`, `npm run venues`, agent job `venueAlerts`): tells the owner when (1) a new third-party BOLD venue appears on DefiLlama's list (above a size floor, positive yield; first run records a baseline silently), (2) a new Governance initiative is registered, found by incremental small-range log scans of the Governance contract that work on free RPC plans (Alchemy Free: 10 blocks per request) and only look forward from the first run, (3) the protocol adds a collateral branch. State is kept in `~/.liquity-agent-kit/venue-state.json` and re-validated on load. Each part fails independently. Newly found initiatives feed the governance reminders automatically.
- New `scanInitiativeRegistrations` and `decodeRegistration` (accepts both event shapes, with and without the hook-status field).
- DefiLlama list parser now keeps up to 100 venues (the overview still shows 25).
- New config keys: `venueAlerts`, `venueEverySeconds`, `maxLogRange`.
- Not verified live: the Governance event shape on mainnet. `npm run venues -- --backfill-blocks 2000` scans recent blocks and prints what it recognised, so a wrong guess shows up as unrecognised event types instead of silence.

## 0.14.1

- Governance reminders: verified live (epoch timing, PIL budget, wallet without a proxy). The vote threshold is now shown as a share of all votes instead of a raw number (votes are LQTY-seconds, so the raw figure meant nothing to a reader).

## 0.14.0

- New read tool `liquity_get_governance_reminders`: what a wallet should do in V2 Governance this epoch and by when. Time left to add votes (new votes close 24 h before the epoch ends), unallocated LQTY (escalates in the last day), pending staking rewards, new-epoch notice, the PIL budget accrued for initiatives, and per-initiative problems (below threshold, eligible for unregistration, disabled, claimable BOLD). The Governance contract keeps no list of initiatives, so initiative addresses are supplied; without them the tool says so. No event logs.
- New `GovernanceWatcher` and agent job: pushes each actionable reminder once per epoch through the configured notifiers (info items stay on request). Config: `governanceReminders`, `governanceInitiatives`, `governanceEverySeconds`.
- Not included: casting votes (allocation plans) and claiming an initiative's BOLD.

## 0.13.3

- Outside yields: the DefiLlama list is large and timed out after 30 s on a real connection (reported misleadingly as "unexpected format"). The download now starts in parallel with the chain reads, has a 120 s limit, is shared between simultaneous callers, is kept as a small file in `~/.liquity-agent-kit/external-yields.json`, and a slow download no longer holds the answer up: after 20 s the advice uses the saved copy (and says how old it is) or says the list is still loading. Errors now say whether it was a network problem or a cut-off download. A tampered cache file is re-sanitised on load.

## 0.13.2

- Position advice timed out (60 s) on a real wallet. It now reuses the Trove-rate scans from the yield overview instead of repeating them, reads a wallet's deposit and Troves in parallel, and heavy tools get a separate time limit (default 120 s, `MCP_HEAVY_TIMEOUT_SECONDS`).
- New `npm run advice -- 0xWallet`: prints the advice in plain text with a timing breakdown per phase.

## 0.13.1

- Outside yields: verified live against DefiLlama (its Liquity V2 BOLD entries match the on-chain Stability Pool estimates within 0.05 points). Now drops Liquity's own listings (Stability Pools are read on-chain; collateral totals are not yields) and entries with no positive yield.

## 0.13.0

- New read tools `liquity_get_yield_overview` and `liquity_get_position_advice`: on-chain Stability Pool yield estimates per branch (75% of branch Trove interest shared by depositors), BOLD-related outside yields from DefiLlama (third-party, sanitised, cached, never turned into plans), and plain-language observations for a wallet: idle BOLD, pool choice, redemption-queue position of Troves, borrowing cost versus pool yield, outside venues. Unreadable branches or an unreachable DefiLlama degrade to warnings.
- New public HTTP MCP server (`npm run mcp:http`, docs/PUBLIC_MCP.md): stateless Streamable HTTP at `/mcp`, no keys, signer bridge tool hidden, per-client rate limit (heavy tools cost more), concurrency cap, timeouts, body cap, read cache, clamped scans, URL scrubbing, optional bearer token, CORS.
- New error code `RATE_LIMITED`.

## 0.12.0

- New `src/agent/` runtime and `npm run agent`: a chat agent (console or your own Telegram bot) with a model brain, tool loop, code-enforced wallet allowlist, chat memory, and a scheduler that runs the Trove watcher. See docs/AGENT.md.
- Telegram channel answers only listed chat IDs; the bot token is redacted from logs.

## 0.11.0

- New plan tool `liquity_plan_redeem_bold`: swap BOLD for collateral at face value through `CollateralRegistry.redeemCollateral` (unsigned; no approval needed). Estimates the fee, the split across redeemable branches (by unbacked debt) and the collateral received; default fee cap is the current fee plus 10%, iteration limit defaults to 10 Troves per branch. Branches that cannot be read are left out with a warning.
- Allowlist grows from 18 to 19 calls; the guard re-checks amount > 0, iterations 1..100 and fee cap between 0.5% and 100%.
- Stability Pool deposit/withdraw and Trove close are proven queueable through the wallet signer.

## 0.10.0

- **Trove watcher** (`npm run watch`): checks Troves on a timer, alerts when one gets riskier (terminal, free ntfy push, free Telegram bot), repeats while risky, reports recovery, and warns once if the chain cannot be read. With `--live` it queues a collateral top-up (capped by `maxTopUp`, 30-minute cooldown, add-collateral only) in the wallet signer for the owner to approve; practice mode is the default. Holds no key; notifier secrets come from environment variables only.

## 0.9.0

- **Wallet signer** (`npm run signer`): a local page on 127.0.0.1 that shows prepared plans, decoded from their own call data, and sends each step to your browser wallet for approval. It holds no key and cannot sign.
- New tool `liquity_send_plan_to_wallet`: the agent names a `liquity_plan_*` tool and its inputs; the signer runs the plan itself, re-checks it against the allowlist, queues only ready plans, and you approve each step in the wallet pop-up. Steps are ordered, re-simulated just before sending, and the mined transaction is compared with the step.
- Local-only safeguards: loopback bind, random token, Host-header check, JSON-only writes, strict CSP, no HTML injection from server data. Mock-chain tests plus a real-browser run with a stand-in wallet. Not yet tried with a real wallet. Tool count 39 -> 40.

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
