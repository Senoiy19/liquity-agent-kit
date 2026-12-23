import { getAddress } from "viem";
import { LiquityAgentKitError } from "../core/errors.js";
import type { AgentTool } from "../agent-tools/tools.js";
import type { AgentProfile } from "./types.js";

/** Tools the agent may use in chat. Everything in the kit is read-only or an unsigned plan, so all of it is allowed. */
export const exposedTools = (all: readonly AgentTool[]): AgentTool[] => all.filter((t) => t.group !== undefined);

/**
 * Hard rule enforced in code, not in the prompt: plans can only be prepared for wallets the owner registered. A message that
 * tricks the model into naming another wallet is refused here before any tool runs.
 */
export function assertOwnerAllowed(tool: AgentTool, input: Record<string, unknown>, profile: AgentProfile): void {
  if (tool.group !== "plan") return;
  let args: Record<string, unknown> = input;
  if (tool.name === "liquity_send_plan_to_wallet") {
    try { args = JSON.parse(String(input.arguments)) as Record<string, unknown>; } catch { throw new LiquityAgentKitError("INVALID_INPUT", "arguments must be a JSON object in a string."); }
  }
  const owner = args?.owner;
  const mine = new Set(profile.wallets.map((w) => getAddress(w)));
  if (typeof owner !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(owner) || !mine.has(getAddress(owner))) {
    throw new LiquityAgentKitError("INVALID_INPUT", "Plans can only be prepared for the owner's registered wallets. That wallet is not registered with this agent.");
  }
}
