# Liquity Agent Kit

**A developer toolkit for building AI agents and applications that understand and integrate with Liquity.**

> Status: v0.16.2 (unreleased). New: BOLD route analysis (`liquity_analyze_bold_routes`: fees, gas, opportunity cost and the redeem-under-par check, information only), yield and position advice tools, a public HTTP MCP server (`npm run mcp:http`, docs/PUBLIC_MCP.md) and a chat agent runtime (`npm run agent`, docs/AGENT.md). Free-tier Liquity V2 reads, sampled history, V2 governance and staking reads, and **unsigned** transaction plans (Stability Pool deposit/withdraw/claim, LQTY stake/unstake, protocol BOLD redemption, Trove open, add/withdraw collateral, borrow, repay, change rate, close), helper-wallet delegation plans (add manager, remove manager, rate delegate, revoke) and a Trove watch advisory. 45 agent tools and a stdio MCP server, covered by 170+ tests against a mock JSON-RPC node. The kit never holds keys, signs or sends. Verified live on Ethereum mainnet (Alchemy Free): `npm run smoke` (as of v0.4.0: contracts, core reads, governance and staking reads, sampled branch history), `npm run doctor`, `npm run live:redemption`, the log-free wallet Trove lookup, and Trove history. **Newer and mostly mock-tested:** the plan tools (the v0.5.0 to v0.6.0 ones passed `npm run smoke` live; open-Trove and delegation checks are new in v0.7.0/v0.8.0) (mock-tested, plus new `npm run smoke` checks that simulate against mainnet). Not audited.
>
> **Unofficial.** This project is not published by, affiliated with or endorsed by Liquity. Outputs are point-in-time reads, not financial advice or redemption forecasts; verify anything you rely on.

## Why it exists

Liquity integrations currently require developers to understand protocol concepts, locate the correct contracts, interpret on-chain state, handle branch-specific behavior, and build their own agent-facing interfaces. The Agent Kit aims to provide reusable, typed building blocks for those tasks.

The first target is **Liquity V2 on Ethereum mainnet**. The architecture should leave room for Liquity V1 and additional deployments later, without implying that every deployment has the same contract surface.

## What it is — and is not

- **Agent Kit:** reusable SDKs, typed protocol models, verified deployment metadata, machine-readable capability descriptions, examples, and optional agent adapters.
- **BOLD Guardian:** an application that can consume the Agent Kit for monitoring, rate intelligence, and borrower-focused analysis.
- **Guardian MCP:** a specific service exposing Guardian's own data and calculations.
- **Liquity documentation MCP:** Liquity's documentation site already exposes an MCP endpoint for documentation retrieval. The Agent Kit is not intended to duplicate that documentation search service; it focuses on reusable integration primitives and executable workflows.

This is an independent community project unless and until an official relationship is established. It must not imply endorsement by Liquity.

## Design principles

1. **Correctness before convenience.** Every value must identify its source, chain, block, units, and freshness where relevant.
2. **Read-only first, then unsigned plans.** The kit reads protocol state and performs local deterministic calculations. Since v0.5.0 it can also prepare **unsigned** transaction plans (call data plus a simulation) for a fixed list of Stability Pool and LQTY staking actions. It will not hold keys, sign transactions, or submit transactions.
3. **Explicit branch awareness.** Shared contracts and collateral-branch contracts must not be conflated.
4. **Agent-readable, developer-usable.** Provide ordinary typed APIs and machine-readable schemas, not only prompts.
5. **No silent assumptions.** Unknown, stale, unavailable, or estimated values remain distinguishable from zero or verified on-chain values.
6. **Generated from authoritative sources where possible.** Contract ABIs, deployment addresses, and protocol constants must be traceable to pinned upstream revisions and independently checked.

## Package layout

A single package for now (`liquity-agent-kit`); the modules below are directories, not separately published packages.

| Package | Responsibility | Initial status |
|---|---|---|
| `core` (`src/core`) | Domain types, units, errors, branch/number parsing, fixed-point math | Implemented |
| `evm` (`src/evm`) | Mainnet client, deployment registry, block-pinned readers | Implemented |
| `agent-tools` (`src/agent-tools`) | Executable tool definitions, JSON Schemas, generated catalog | Implemented |
| `mcp-adapter` (`src/mcp`) | Stdio MCP server over the same tool functions; read/compute tools only, all marked read-only | Implemented (tested in-process and over stdio; not yet tried in a real agent client) |

## V1 target — status

| Capability | Status |
|---|---|
| Versioned deployment registry, pinned to an upstream commit | Done (manifest cross-checked against upstream; code confirmed at every address on mainnet) |
| Shared vs branch contracts resolved separately | Done (`liquity_get_protocol_contracts`) |
| BOLD token and branch parameters | Done |
| Trove by ID, Trove health (ratio, liquidation price) | Done |
| Oracle price with fallback detection | Done |
| Wallet-owned Troves | Done (default log-free mode: sorted-list walk + `ownerOf`, completeness checked against `balanceOf`; optional `fromBlock` transfer-log scan that also finds zombie Troves) |
| Sorted Trove pages | Done (`MultiTroveGetter`, on-chain collateral-index resolution, bounded page reads) |
| Stability Pool state and account deposits | Done |
| Collateral ratio, liquidation price, simple interest | Done |
| JSON Schemas + executable tools | Done (`executeTool`, `schemas/capability-catalog.json`) |
| MCP adapter | Done (`npm run mcp`; see below) |
| Write planning | Not started |
| Live mainnet validation | **Partial** — `npm run smoke`, `npm run live:redemption` `liquity_get_trove_health`, `liquity_analyze_branch_interest_rates` and `liquity_get_trove_redemption_position` pass live, including calls made by an agent app (Claude Desktop) through the MCP server; wallet-Trove discovery not yet verified live (log-free default mode is mock-tested only; log mode needs a wide-`eth_getLogs` RPC) |

### Running the MCP server

```
ETH_RPC_URL=https://... npm run mcp      # all read tools
npm run mcp                              # without an RPC: calculation and discovery tools only
```

Configure an MCP client to launch that command (stdio) from the project folder. The server exposes only tools whose side effect is `read`, `compute` or `plan` (unsigned plans), marks them read-only, and never prints the RPC URL. Optional live checks: `npm run smoke` and `npm run live:redemption`.

## Quick start: use it from an AI agent (no coding)

You need Node.js 22.12+ and an Ethereum mainnet RPC URL (a free Alchemy or similar key is enough for most tools; see the wallet-scan note under Known issues).

1. Download this repo (Code → Download ZIP), unzip it, open a terminal in the folder and run `npm ci`.
2. Tell your MCP-capable agent app to launch the server. Use full paths to your own folder.

**Claude Desktop** (Settings → Developer → Edit Config, or edit `claude_desktop_config.json`; restart the app fully afterwards):

```json
{
  "mcpServers": {
    "liquity": {
      "command": "node",
      "args": [
        "/full/path/to/liquity-agent-kit/node_modules/tsx/dist/cli.mjs",
        "/full/path/to/liquity-agent-kit/src/mcp/stdio.ts"
      ],
      "env": { "ETH_RPC_URL": "https://eth-mainnet.g.alchemy.com/v2/<your-key>" }
    }
  }
}
```

On Windows, write paths with doubled backslashes (`C:\\Users\\you\\liquity-agent-kit\\...`).

**Claude Code:**

```
claude mcp add liquity -e ETH_RPC_URL=https://eth-mainnet.g.alchemy.com/v2/<your-key> -- node /full/path/to/liquity-agent-kit/node_modules/tsx/dist/cli.mjs /full/path/to/liquity-agent-kit/src/mcp/stdio.ts
```

Other MCP clients (Cursor, VS Code, Windsurf, and so on) take the same three things: command `node`, the two arguments above, and the `ETH_RPC_URL` environment variable. To try the tools without an agent app, run `npx @modelcontextprotocol/inspector -e ETH_RPC_URL=... node node_modules/tsx/dist/cli.mjs src/mcp/stdio.ts` in the folder.

3. Ask in plain language, for example: *"What is the oracle price on each Liquity branch?"*, *"What is the collateral ratio and liquidation price of WETH Trove 2241…?"*, or *"How much debt is ahead of this Trove in the redemption queue?"*. The agent picks the matching tool; every answer carries its block number and warnings.

Without `ETH_RPC_URL` only the four calculation and discovery tools are offered. The server is local: it cannot sign or send transactions (plan tools return unsigned call data only), and it does not work from a browser chat (claude.ai) because it runs on your machine.

### Real output (Ethereum mainnet, 2026-11-25)

`liquity_get_branch_price` with `branch: "WETH"` returned the protocol oracle price `1652920000000000000000` (= $1,652.92) from the primary source, at block 26489926, with `oracleFailureDetected: false`.

`liquity_get_trove_health` for WETH Trove `2241251786…`, block 26495481: collateral 106.189 ETH, debt 58,856.69 BOLD, collateral ratio 304.18%, liquidation price $609.69, MCR 110%, `isBelowMcr: false`. The ratio and liquidation price match a hand calculation from the oracle price, collateral and debt.

See [the product specification](docs/PRODUCT_SPEC.md), [architecture](docs/ARCHITECTURE.md), [roadmap](ROADMAP.md) and [implementation status](docs/IMPLEMENTATION_STATUS.md).

## Wallet signer (approve in your own wallet)

Plans are unsigned. To act on one without copying call data by hand, run the local signer on your computer:

```bash
ETH_RPC_URL=https://... npm run signer
```

It prints an address (`http://127.0.0.1:47615/#...`). Open it in a browser that has your wallet extension (MetaMask, Rabby, Brave Wallet), press **Connect wallet**, then ask your agent to "send this plan to my wallet". The agent calls `liquity_send_plan_to_wallet` with a plan tool name and its inputs. For each step you press **Check now** (re-simulates against the live chain), then **Send to wallet**; the wallet pop-up is where you approve or reject. Steps go in order and the page confirms each one by comparing the mined transaction with what the step said.

Safety properties (each covered by `test/signer.test.ts`):

- The agent never hands over transaction data. The signer runs the plan tool itself, so the data comes from the kit, and only `liquity_plan_*` tools that return a **ready** plan can be queued.
- Every step is re-checked against the closed allowlist and decoded from its own call data; the page shows the decoded call, not the plan's labels. Zero ETH value only.
- It listens on `127.0.0.1` only, needs a random token (kept in the `#` part of the address, never sent in a URL path), checks the Host header, and serves the page with a strict Content-Security-Policy.
- It holds no key and cannot sign. Only your wallet can send a transaction.

Not yet tried with a real wallet: it was tested against a mock chain and a real browser with a stand-in wallet. Try a small amount first.

## Trove watcher (automatic alerts)

`npm run watch` checks your Troves on a timer and tells you when one gets riskier. Copy `watch.config.example.json` to `watch.config.json`, fill in your branch, Trove ID and wallet address, then:

```bash
ETH_RPC_URL=https://... npm run watch -- --config watch.config.json          # practice mode: alerts only
ETH_RPC_URL=https://... npm run watch -- --config watch.config.json --live   # also queues top-ups in the wallet signer
```

- **Alerts** go to the terminal and, if you set them, to your phone, all free: `NTFY_TOPIC=<long random name>` (the ntfy app, no account) or `TELEGRAM_BOT_TOKEN` plus `TELEGRAM_CHAT_ID` (your own Telegram bot). These are environment variables only, never in the config file. It speaks when a Trove gets worse, repeats every few hours while it stays risky, and says when it is healthy again. It also warns once if it cannot read the chain.
- **Top-ups** happen only with `--live`, only for collateral, never above your `maxTopUp`, and at most one per 30 minutes per Trove. The watcher asks the local wallet signer to queue the plan; you still press Send and approve in your wallet. Without `--live` it only prints what it would have queued.
- It holds no key and sends nothing on-chain. Run `npm run signer` in a second terminal for top-ups to have somewhere to go.

Not yet run against a real Trove over time: mock-chain tests only. Start in practice mode.

## Transaction plans (unsigned)

The `liquity_plan_*` tools prepare a transaction and simulate it from your wallet address; they never sign or send. You review the target contract, function, amounts and simulation result, then sign in your own wallet.

- **Fixed allowlist:** only nineteen calls can ever appear: Stability Pool `provideToSP`, `withdrawFromSP`, `claimAllCollGains`; Governance `depositLQTY`, `withdrawLQTY`; BorrowerOperations `openTrove`, `addColl`, `withdrawColl`, `withdrawBold`, `repayBold`, `adjustTroveInterestRate`, `closeTrove`, `setAddManager`, `setRemoveManagerWithReceiver` (receiver must be you), `setInterestIndividualDelegate`, `removeInterestIndividualDelegate`; CollateralRegistry `redeemCollateral` (BOLD-for-collateral redemption, fee-capped); and `approve` on LQTY (to your own UserProxy) or on the branch collateral token (to that branch's BorrowerOperations).
- **Targets are not user input:** contract addresses come from the verified manifest. The only address inside a plan is the LQTY approval spender, which must be your own Governance UserProxy, and approvals are for the exact amount, never unlimited.
- **No ETH value** in any step. Amounts must be positive and fit `uint256`.
- **Simulation:** each step is run as an `eth_call` from the owner at one pinned block. A step that would revert is reported with the reason and the plan is not `ready`. A step that depends on an earlier one (the deposit after the LQTY approval) is marked `blocked`; re-run the plan after the approval confirms.
- **Point in time:** state can change before you sign. Check the details in your wallet.
- Not covered yet: Trove operations, governance vote allocation, and any action that moves ETH.

## Check your RPC: `npm run doctor`

With `ETH_RPC_URL` set, `npm run doctor` tests what your RPC plan allows (wide `eth_getLogs`, old-state reads), says which tools will work, and prints a Claude Desktop config for this folder. It never prints your RPC URL.

## Install and check

```bash
npm install
npm run check      # typecheck (src, tests, scripts, examples) + tests
npm run build
npm run catalog    # regenerate schemas/capability-catalog.json after editing tools
npm run abi:extract -- /path/to/liquity-bold   # regenerate test/fixtures/upstream-abi-signatures.json after changing sourceCommit
ETH_RPC_URL=https://... npm run smoke   # live checks: contract code at every registry address, readers, oracle
```

Requires Node >= 22.12.

## Use it as a library

```ts
import { createLiquityClient, getTroveHealth, getWalletTroves, getSortedTrovesPage } from "liquity-agent-kit";

const client = createLiquityClient({ rpcUrl: process.env.ETH_RPC_URL! });

// Trove IDs are 256-bit hashes (not small integers). Find yours with getWalletTroves or the Liquity app.
// Default: no eth_getLogs. Reads balanceOf, then walks the sorted Trove list checking ownerOf (works on any RPC plan).
const owned = await getWalletTroves(client, "WETH", "0xYourWallet...", {});
if (!owned.data.complete) console.warn("list may be incomplete", owned.warnings);
// Optional: pass { fromBlock, maxBlockRange, maxRequests } to scan transfer logs instead. That also finds zombie Troves
// but needs a provider that allows wide eth_getLogs ranges, and fromBlock must be at or before the branch deployment.

const health = await getTroveHealth(client, "WETH", owned.data.troves[0]!.id);
const page = await getSortedTrovesPage(client, "WETH", 0n, 50n);
if (page.data.nextStartIndex !== null) { /* request the next page with that index */ }
console.log(health.data.collateralRatio, health.data.liquidationPrice, health.provenance, health.warnings);
```

Every reader takes `{ blockNumber }` to pin the read; composite readers such as `getTroveHealth` read everything at one block and return that block's number, hash and timestamp.

## Use it from an agent

```ts
import { agentToolCatalog, executeTool, createLiquityClient } from "liquity-agent-kit";
// give agentToolCatalog to your LLM API as tool definitions, then:
const outcome = await executeTool("liquity_get_branch_price", { branch: "WETH" }, { client });
// -> { ok: true, result: { data, provenance, warnings } }  or  { ok: false, error: { code, message } }
```

All integers cross the tool boundary as decimal strings. Inputs are validated against the schema and rejected (not coerced) when wrong, including JSON numbers for amounts and non-listed branch names. See `examples/` for complete scripts and `examples/agent-workflows.md` for suggested agent procedures.

## Tools

| Tool | Class | Purpose |
|---|---|---|
| `liquity_get_supported_deployments` | compute | Supported networks/versions and source commit |
| `liquity_get_protocol_contracts` | compute | Shared + branch contract addresses |
| `liquity_get_bold_token_info` | read | BOLD metadata and supply |
| `liquity_get_trove` | read | Trove state by branch and ID |
| `liquity_get_trove_health` | read | Trove + oracle price + MCR at one block, with ratio and liquidation price |
| `liquity_get_branch_parameters` | read | MCR/CCR/SCR/BCR, branch debt/collateral, shutdown |
| `liquity_get_branch_price` | read | Protocol oracle price, last good price, price source |
| `liquity_get_stability_pool_state` | read | Pool totals |
| `liquity_get_stability_pool_position` | read | One address's deposit and gains |
| `liquity_get_wallet_troves` | read | Open Troves for a wallet on a branch |
| `liquity_get_wallet_trove_details` | read | Discover and hydrate a wallet’s Troves with debt, collateral, rate and batch data |
| `liquity_get_sorted_troves_page` | read | Bounded page from the protocol-sorted Trove list, including batch metadata |
| `liquity_get_governance_state` | read | V2 Governance epoch timing, vote totals, thresholds, config, V1 LQTY staked (no logs) |
| `liquity_get_initiative_states` | read | Status, claimable BOLD and votes for up to 25 initiatives you name (no logs) |
| `liquity_get_governance_position` | read | A wallet's UserProxy, staked LQTY, pending V1 rewards, allocations and voting power (no logs) |
| `liquity_get_branch_history` | read | Sampled price, debt, collateral, total collateral ratio and Stability Pool deposits over past days (no logs) |
| `liquity_get_trove_history` | read | Sampled collateral, debt, rate and health of one Trove over past days (no logs) |
| `liquity_plan_stability_pool_deposit` | plan | Unsigned plan to deposit BOLD in a Stability Pool, simulated from your wallet |
| `liquity_plan_stability_pool_withdraw` | plan | Unsigned plan to withdraw BOLD (capped at your deposit) |
| `liquity_plan_stability_pool_claim` | plan | Unsigned plan to claim stashed collateral (only valid with no deposit) |
| `liquity_plan_lqty_stake` | plan | Unsigned plan to stake LQTY in V2 Governance: exact-amount approval to your own UserProxy, then deposit |
| `liquity_plan_lqty_unstake` | plan | Unsigned plan to unstake unallocated LQTY |
| `liquity_send_plan_to_wallet` | plan | Sends a plan to your local wallet signer page, where you review the decoded transactions and approve each in your own wallet pop-up |
| `liquity_get_trove_delegation` | read | Who may act on a Trove besides its owner (add manager, remove manager, rate delegate), in plain language |
| `liquity_plan_trove_set_add_manager` | plan | Unsigned plan to restrict who may add collateral or repay (warning: blocks everyone else) |
| `liquity_plan_trove_set_remove_manager` | plan | Unsigned plan to let a helper wallet withdraw, borrow and close; funds always go to you |
| `liquity_plan_trove_set_rate_delegate` | plan | Unsigned plan to let a helper change the interest rate within a range and period |
| `liquity_plan_trove_revoke_helpers` | plan | Unsigned plan to remove every helper from a Trove |
| `liquity_plan_trove_open` | plan | Unsigned plan to open a new Trove: approvals (collateral and 0.0375 WETH gas compensation), hints, fee cap, owner is you, no managers |
| `liquity_plan_trove_add_collateral` | plan | Unsigned plan to add collateral to a Trove (approval if needed), with ratio before/after |
| `liquity_plan_trove_withdraw_collateral` | plan | Unsigned plan to withdraw collateral; blocked below the minimum ratio |
| `liquity_plan_trove_borrow` | plan | Unsigned plan to borrow more BOLD, with the upfront fee and a cap |
| `liquity_plan_trove_repay` | plan | Unsigned plan to repay BOLD debt (minimum debt rule enforced) |
| `liquity_plan_trove_change_rate` | plan | Unsigned plan to change the interest rate, with on-chain insertion hints |
| `liquity_plan_trove_close` | plan | Unsigned plan to close a Trove (repay all, get collateral back) |
| `liquity_watch_trove` | read | Advisory health check of a Trove with suggested top-up or repay amounts to reach a target ratio |
| `liquity_calculate_trove_metrics` | compute | Ratio and liquidation price from supplied numbers |
| `liquity_estimate_simple_interest` | compute | Simple-interest estimate (assumptions returned) |

## Known limits

- **ABIs are machine-checked against upstream source, not generated from it.** `npm run abi:extract -- <bold checkout>` parses the pinned `liquity/bold` Solidity into a signature fixture, and `test/abi-drift.test.ts` compares every function in the hand-written ABIs (types, tuple layout, mutability) to it. Regenerate the fixture whenever `sourceCommit` changes.
- **Live validation is partial.** `npm run smoke` and `npm run live:redemption` pass against Ethereum mainnet (see `docs/IMPLEMENTATION_STATUS.md`). Not yet run live: the wallet-Trove discovery (the log-free default mode is new and mock-tested only; the log mode is blocked by a Free-tier RPC log-range cap), and any state with a pending zombie Trove or a Trove below 100% ICR (those paths are verified against a mock JSON-RPC node only; the mock uses the same ABIs as the code, so ABI drift is guarded separately by `test/abi-drift.test.ts`, which compares against upstream Solidity at the pinned commit, not the deployed bytecode).
- **Upstream `main` may be ahead of what is deployed.** The pinned commit is the manifest's source, not a guarantee of the deployed bytecode.
- **Oracle price is a simulation.** `PriceFeed.fetchPrice` is state-changing upstream; the kit calls it with `eth_call` only. If your RPC provider rejects simulating it, the price tools fail rather than substituting another source.
- **Sorted Trove pages are bounded.** `liquity_get_sorted_troves_page` reads at most 500 entries per call. It resolves the branch collateral index from the on-chain CollateralRegistry at the same pinned block. The contract-native signed index is returned; consumers should use `nextStartIndex` rather than guessing pagination semantics.
- **Wallet discovery has two modes.** The default walks the sorted Trove list and checks `ownerOf` (no `eth_getLogs`, so it works on any RPC plan), but fully redeemed zombie Troves leave that list and can be missed. The optional `fromBlock` mode scans transfer logs and finds them too, but depends on your provider's `eth_getLogs` range limits. Both report `complete: false` when the NFT balance disagrees with what was found.
- **Estimates are estimates.** Interest is simple, excludes batch and upfront fees; collateral ratio is point-in-time at the protocol oracle price.
- No writes, wallet clients, keys, signing or transaction submission, and none planned before Phase 4.

See `SOURCE_NOTES.md` for provenance.


## Redemption position and interest-rate analysis

- `liquity_get_trove_redemption_position` walks the branch's sorted list from the **tail** (lowest interest rate, redeemed first) and sums the entire debt of every Trove redeemed before the target. `SortedTroves` is descending by rate and `redeemCollateral` starts at `getLast()`, so higher-rate Troves are never counted. It separates strictly lower-rate debt from equal-rate Troves that sit nearer the tail. `rank` 1 = first to be redeemed. It also follows two rules from `TroveManager.redeemCollateral`: a pending partially-redeemed *zombie* Trove (`lastZombieTroveId`, removed from the list) is redeemed before everything else and is counted in `debtAhead`; and Troves with ICR below 100% at the oracle price are skipped, so their debt is reported as `belowParityDebtAhead` and excluded from `redeemableDebtAhead`.
- `liquity_analyze_branch_interest_rates` scans a branch and reports min/max, nearest-rank p10/p25/p50/p75/p90, arithmetic mean, debt-weighted mean and a configurable rate histogram (default bucket width 1 percentage point).
- Both scans are pinned to one block and bounded by `maxTroves` (default 10,000; maximum 100,000). Check `positionComplete` or `complete`; truncated results must not be presented as full-branch results.
- Each page read walks the list inside one `eth_call`, so deep scans cost more gas per call; large `maxTroves` values may hit your provider's `eth_call` gas limit. This is untested live.
- Debt ahead is branch-local and point-in-time. It is not a redemption prediction: actual redemption depends on cross-branch routing, redemption size and fee, branch status, eligibility and transaction-time state.

## Known issues

- `npm audit` reports **0 vulnerabilities** (checked 2026-12-03). Two fixes were needed: `cross-spawn` was updated to 7.1.2 (command injection on Windows), and `ws` is forced to 8.23.1 through an `overrides` entry in `package.json` because `viem` pins the vulnerable 8.21.0 (the kit uses HTTP only, never WebSockets, but the override removes the finding). `vitest` was upgraded to 5.x (the fix for `tinypool` and `@vitest/mocker`), which is why Node 22.12+ is now required. Re-run `npm audit` before relying on this; advisories change.
- The redemption-position tools describe the **current branch queue only**. They do not model cross-branch routing, redemption fees or future state changes.
- The `fromBlock` (transfer-log) mode of `liquity_get_wallet_troves` needs an RPC that allows wide `eth_getLogs` ranges. Confirmed live: Alchemy's **Free tier allows only 10 blocks per `eth_getLogs` request**, so that mode cannot run there; errors now include the provider's reason. The default mode needs no logs and is meant for such plans. It is new and has been verified against the mock chain only, not yet live.
