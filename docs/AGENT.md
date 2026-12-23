# Liquity Agent

An always-on assistant built on the kit. You talk to it (console or your own Telegram bot); it reads the chain, explains things in plain words, prepares **unsigned** plans, and watches your Troves. It never holds a key: every action is approved by you in your own wallet.

```
You (Telegram / console)
        |
   Channel  ---->  AgentRuntime  ---->  Brain (Claude via Anthropic API)
                        |                    |
                        |  tool calls <------+
                        v
              Policy (code-level rules)
                        |
                 Kit tools: reads + unsigned plans
                        |
          liquity_send_plan_to_wallet --> Wallet signer (npm run signer) --> your wallet pop-up

Scheduler (heartbeat) --> Watcher --> Notifiers (Telegram / ntfy / console)
```

## Parts

| Part | File | Job |
|---|---|---|
| Brain | `src/agent/brain.ts` | Calls the model. Swappable: the runtime only needs one function. |
| Runtime | `src/agent/runtime.ts` | The loop: message in, tool calls, answer out. Step cap, short chat memory, errors never leak URLs. |
| Policy | `src/agent/policy.ts` | Plans only for wallets in your config, enforced in code (also inside the send-to-wallet tool). |
| Channels | `src/agent/channels.ts` | Console and Telegram. Telegram answers only chat IDs you list; others are ignored. |
| Scheduler | `src/agent/scheduler.ts` | Runs jobs on timers so the agent can speak first. Jobs: Trove watch, new-venue alerts (`venueAlerts: true`; also feeds newly found initiatives into the governance reminders), governance reminders (set `governanceReminders: true` and list `governanceInitiatives` in the config). |
| Config | `src/agent/config.ts` | `agent.config.json`: wallets, allowed chat IDs, Troves to watch. No secrets in it. |

## Run it

1. `cp agent.config.example.json agent.config.json` and fill in your wallet, Telegram chat ID and Trove.
2. Set secrets as environment variables (never in files): `ETH_RPC_URL`, `ANTHROPIC_API_KEY`, optional `TELEGRAM_BOT_TOKEN`, `NTFY_TOPIC`, `AGENT_MODEL`.
3. In another terminal: `npm run signer` (so approved plans can reach your wallet).
4. `npm run agent -- --config agent.config.json`

Without a Telegram token it chats in the console. The model API costs money per message; the chain reads are free.

## Safety

- No keys anywhere. Plans are unsigned; you approve each step in your wallet.
- Wallet allowlist in code, not just in the prompt.
- Only the kit's 44 tools exist for the agent. The plan allowlist (19 calls) is unchanged.
- Tool output is treated as data; results are size-capped; at most 8 tool rounds per message.
- Telegram token is redacted from logs.

## Not built yet (planned, in this order)
1. Hosting recipe for always-on (small VPS or container).

Yield and position advice is built (`liquity_get_yield_overview`, `liquity_get_position_advice`).
