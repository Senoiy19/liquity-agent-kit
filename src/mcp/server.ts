import type { PublicClient } from "viem";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { agentTools, executeTool, type AgentTool, type ToolOutcome } from "../agent-tools/tools.js";

export interface McpServerOptions {
  /** Read client. Without one, only tools that do not need an RPC (calculations, discovery) are exposed. */
  client?: PublicClient;
  version?: string;
  /** Tool names to hide completely (the public HTTP server hides the local wallet-signer bridge). */
  excludeTools?: readonly string[];
  /** Replaces the default tool runner, e.g. to add rate limits, caching and scrubbing. Must keep executeTool's outcome shape. */
  execute?: (name: string, args: Record<string, unknown>) => Promise<ToolOutcome>;
}

/** Only tools that cannot change anything on-chain are ever exposed over MCP, regardless of what tools.ts later gains. */
const SAFE_EFFECTS = new Set<AgentTool["sideEffects"]>(["read", "compute", "plan"]);

export function exposedTools(client: PublicClient | undefined, exclude: readonly string[] = []): AgentTool[] {
  return agentTools.filter((t) => SAFE_EFFECTS.has(t.sideEffects) && (client !== undefined || !t.requiresClient) && !exclude.includes(t.name));
}

/** MCP server over the shared tool definitions. Same validation, same error codes and same JSON-safe output as executeTool. */
export function createLiquityMcpServer(options: McpServerOptions = {}): Server {
  const server = new Server(
    { name: "liquity-agent-kit", version: options.version ?? "0.16.2" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: exposedTools(options.client, options.excludeTools).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as unknown as { type: "object"; [k: string]: unknown },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: t.requiresClient }
    }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const allowed = exposedTools(options.client, options.excludeTools).some((t) => t.name === name);
    const outcome = allowed
      ? await (options.execute ?? ((n, a) => executeTool(n, a, options.client ? { client: options.client } : {})))(name, (args ?? {}) as Record<string, unknown>)
      : { ok: false as const, error: { code: "UNKNOWN_TOOL", message: `Unknown or unavailable tool: ${name}.${options.client ? "" : " Set ETH_RPC_URL to enable on-chain reads."}` } };
    return { content: [{ type: "text" as const, text: JSON.stringify(outcome) }], isError: !outcome.ok };
  });

  return server;
}
