# Changelog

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
