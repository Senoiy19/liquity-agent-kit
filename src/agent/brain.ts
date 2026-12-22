import { LiquityAgentKitError } from "../core/errors.js";
import type { Block, Brain } from "./types.js";

export interface AnthropicBrainOptions { apiKey: string; model?: string; maxTokens?: number; fetchImpl?: typeof fetch; baseUrl?: string }
export const DEFAULT_MODEL = "claude-sonnet-5-5";

/** Calls the Anthropic Messages API with plain fetch (no extra dependency). The key is sent only in the x-api-key header. */
export function anthropicBrain(o: AnthropicBrainOptions): Brain {
  const f = o.fetchImpl ?? fetch, base = o.baseUrl ?? "https://api.anthropic.com";
  return async (req) => {
    const res = await f(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": o.apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: o.model ?? DEFAULT_MODEL, max_tokens: o.maxTokens ?? 2048, system: req.system, messages: req.messages, tools: req.tools }),
      signal: AbortSignal.timeout(120_000)
    });
    const body = await res.json().catch(() => null) as { content?: Block[]; stop_reason?: string; error?: { message?: string } } | null;
    if (!res.ok || !body?.content) throw new LiquityAgentKitError("RPC_READ_FAILED", `The model API returned ${res.status}: ${(body?.error?.message ?? "no body").slice(0, 200)}`);
    return { content: body.content, stopReason: body.stop_reason ?? "end_turn" };
  };
}
