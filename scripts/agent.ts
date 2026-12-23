/**
 * The Liquity Agent: chat with it (console or your own Telegram bot) and let it watch your Troves.
 *   ETH_RPC_URL=... ANTHROPIC_API_KEY=... npm run agent -- --config agent.config.json
 * Optional: AGENT_MODEL, TELEGRAM_BOT_TOKEN (chat + alerts; needs telegramAllowedChatIds in the config), NTFY_TOPIC.
 * It holds no key and sends nothing on-chain. Actions are queued in the local wallet signer (npm run signer) for you to approve.
 */
import { readFileSync } from "node:fs";
import type { Address } from "viem";
import { GovernanceWatcher, VenueWatcher, defaultVenueStatePath, configureExternalYields, defaultYieldCachePath, AgentRuntime, anthropicBrain, consoleChannel, consoleNotifier, createLiquityClient, ntfyNotifier, parseAgentConfig, queueViaSigner, Scheduler, telegramChannel, telegramNotifier, Watcher, type Channel, type Notifier } from "../src/index.js";

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : undefined; };
const need = (n: string) => { const v = process.env[n]; if (!v) { console.error(`Set ${n} first (see docs/AGENT.md).`); process.exit(2); } return v; };
const file = arg("--config");
if (!file) { console.error("Pass --config agent.config.json (copy agent.config.example.json and edit it)."); process.exit(2); }
configureExternalYields({ diskCache: defaultYieldCachePath() });
const cfg = parseAgentConfig(JSON.parse(readFileSync(file, "utf8")));
const client = createLiquityClient({ rpcUrl: need("ETH_RPC_URL") });
if ((await client.getChainId()) !== 1) { console.error("Your RPC is not on Ethereum mainnet."); process.exit(1); }
const brain = anthropicBrain({ apiKey: need("ANTHROPIC_API_KEY"), ...(process.env.AGENT_MODEL ? { model: process.env.AGENT_MODEL } : {}) });
const runtime = new AgentRuntime({ brain, client, profile: cfg.profile, log: console.log });

const tgToken = process.env.TELEGRAM_BOT_TOKEN, ownerChat = cfg.telegramAllowedChatIds[0];
const channels: Channel[] = [];
const notifiers: Notifier[] = [consoleNotifier];
if (process.env.NTFY_TOPIC) notifiers.push(ntfyNotifier(process.env.NTFY_TOPIC, process.env.NTFY_SERVER));
if (tgToken && ownerChat) { channels.push(telegramChannel({ botToken: tgToken, allowedChatIds: cfg.telegramAllowedChatIds, log: console.log })); notifiers.push(telegramNotifier(tgToken, ownerChat)); }
if (!channels.length || process.argv.includes("--console")) channels.push(consoleChannel());

const jobs = [];
if (cfg.watch.length) { const w = new Watcher({ client, notifiers, live: cfg.live, queue: queueViaSigner }); jobs.push({ name: "trove-watch", everyMs: cfg.watchEverySeconds * 1000, run: () => w.checkAll(cfg.watch) }); }
const vw = cfg.venueAlerts ? new VenueWatcher({ client, notifiers, statePath: defaultVenueStatePath(), maxRange: cfg.maxLogRange, log: console.log }) : null;
if (vw) jobs.push({ name: "venues", everyMs: cfg.venueEverySeconds * 1000, run: async () => { await vw.check(); } });
if (cfg.governanceReminders) { const gw = new GovernanceWatcher({ client, notifiers, owner: cfg.profile.wallets[0] as Address, initiatives: () => [...new Set([...(cfg.governanceInitiatives as Address[]), ...(vw?.initiatives() ?? [])])], log: console.log }); jobs.push({ name: "governance", everyMs: cfg.governanceEverySeconds * 1000, run: async () => { await gw.check(); } }); }
const scheduler = new Scheduler(jobs, { log: console.log });
console.log(`Liquity Agent up. Wallets: ${cfg.profile.wallets.length}. Channels: ${channels.map((c) => c.name).join(", ")}. Governance reminders ${cfg.governanceReminders ? "on" : "off"}. New-venue alerts ${cfg.venueAlerts ? "on" : "off"}. Watching ${cfg.watch.length} Trove(s) (${cfg.live ? "LIVE top-ups queued for your approval" : "practice: alerts only"}).`);
scheduler.start();
process.on("SIGINT", () => { scheduler.stop(); channels.forEach((c) => c.stop()); process.exit(0); });
await Promise.all(channels.map((c) => c.start((id, text) => runtime.handle(id, text))));
