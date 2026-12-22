import { getAddress } from "viem";
import { LiquityAgentKitError } from "../core/errors.js";
import { parseWatchEntries, type WatchEntry } from "../watcher/watcher.js";
import type { AgentProfile } from "./types.js";

export interface AgentConfig { profile: AgentProfile; telegramAllowedChatIds: string[]; watch: WatchEntry[]; watchEverySeconds: number; live: boolean; /** Initiatives to check for governance reminders; reminders for the first wallet run only when governanceReminders is true. */ governanceReminders: boolean; governanceInitiatives: string[]; governanceEverySeconds: number; venueAlerts: boolean; venueEverySeconds: number; /** Largest eth_getLogs range your RPC allows (free plans: 10). */ maxLogRange: number }

/** Reads agent.config.json. Secrets (API key, bot token) are never in this file: they come from environment variables. */
export function parseAgentConfig(raw: unknown): AgentConfig {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (!Array.isArray(r.wallets) || !r.wallets.length) throw new LiquityAgentKitError("INVALID_INPUT", "agent config needs a non-empty \"wallets\" list of your own addresses.");
  const wallets = r.wallets.map((w) => { try { return getAddress(String(w)); } catch { throw new LiquityAgentKitError("INVALID_INPUT", `"${String(w)}" is not a valid wallet address.`); } });
  const tg = Array.isArray(r.telegramAllowedChatIds) ? r.telegramAllowedChatIds.map(String) : [];
  const watch = r.watch === undefined ? [] : parseWatchEntries({ troves: r.watch });
  const every = Math.max(60, Number(r.watchEverySeconds ?? 300));
  const gi = Array.isArray(r.governanceInitiatives) ? r.governanceInitiatives.map((a) => { try { return getAddress(String(a)); } catch { throw new LiquityAgentKitError("INVALID_INPUT", `"${String(a)}" is not a valid initiative address.`); } }) : [];
  if (gi.length > 25) throw new LiquityAgentKitError("INVALID_INPUT", "governanceInitiatives can hold at most 25 addresses.");
  const maxLogRange = Math.floor(Number(r.maxLogRange ?? 10));
  if (!Number.isFinite(maxLogRange) || maxLogRange < 1 || maxLogRange > 100_000) throw new LiquityAgentKitError("INVALID_INPUT", "maxLogRange must be between 1 and 100000.");
  return { venueAlerts: r.venueAlerts === true, venueEverySeconds: Math.max(600, Number(r.venueEverySeconds ?? 3600)), maxLogRange, governanceReminders: r.governanceReminders === true, governanceInitiatives: gi, governanceEverySeconds: Math.max(600, Number(r.governanceEverySeconds ?? 3600)), profile: { wallets, ...(typeof r.name === "string" ? { name: r.name } : {}) }, telegramAllowedChatIds: tg, watch, watchEverySeconds: every, live: r.live === true };
}
