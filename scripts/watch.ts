/**
 * Watches Troves and tells you when one gets riskier. Usage:
 *   ETH_RPC_URL=https://... npm run watch -- --config watch.config.json            (practice mode: alerts only)
 *   ETH_RPC_URL=https://... npm run watch -- --config watch.config.json --live     (also queues top-ups in the wallet signer)
 *   add --once to check one time and exit.
 * Notifications (all free, all optional, set as environment variables; they are never read from the config file):
 *   NTFY_TOPIC=<long random name>                      push to the ntfy phone app (no account)
 *   TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=...        message from your own Telegram bot
 * The watcher holds no key and sends nothing on-chain. With --live it only asks the local wallet signer to queue a collateral
 * top-up, and you still approve it in your wallet.
 */
import { readFileSync } from "node:fs";
import { consoleNotifier, createLiquityClient, ntfyNotifier, parseWatchEntries, queueViaSigner, telegramNotifier, Watcher, type Notifier } from "../src/index.js";

const arg = (name: string) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl) { console.error("Set ETH_RPC_URL first (see README Quick start)."); process.exit(2); }
const file = arg("--config");
if (!file) { console.error("Pass --config watch.config.json (copy watch.config.example.json and edit it)."); process.exit(2); }
const raw = JSON.parse(readFileSync(file, "utf8")) as { intervalSeconds?: number; reminderHours?: number };
const entries = parseWatchEntries(raw);
const interval = Math.max(60, Number(raw.intervalSeconds ?? 300));
const reminderMs = Math.max(1, Number(raw.reminderHours ?? 6)) * 3600_000;
const live = process.argv.includes("--live"), once = process.argv.includes("--once");

const notifiers: Notifier[] = [consoleNotifier];
if (process.env.NTFY_TOPIC) notifiers.push(ntfyNotifier(process.env.NTFY_TOPIC, process.env.NTFY_SERVER));
if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) notifiers.push(telegramNotifier(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID));
const client = createLiquityClient({ rpcUrl });
if ((await client.getChainId()) !== 1) { console.error("Your RPC is not on Ethereum mainnet."); process.exit(1); }
const watcher = new Watcher({ client, notifiers, live, reminderMs, queue: queueViaSigner });
console.log(`Watching ${entries.length} Trove(s) every ${interval}s. Mode: ${live ? "LIVE (top-ups are queued in the wallet signer for your approval)" : "practice (alerts only; nothing is queued)"}. Notifiers: ${notifiers.map((n) => n.name).join(", ")}.`);
if (notifiers.length === 1) console.log("Tip: set NTFY_TOPIC or TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to get alerts on your phone.");
await watcher.checkAll(entries);
if (!once) { const t = setInterval(() => void watcher.checkAll(entries), interval * 1000); process.on("SIGINT", () => { clearInterval(t); process.exit(0); }); }
