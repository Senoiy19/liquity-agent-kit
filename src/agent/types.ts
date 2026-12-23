/** Shapes shared by the agent runtime. They mirror the Anthropic Messages API but nothing outside brain.ts depends on that. */
export interface BrainTool { name: string; description: string; input_schema: Record<string, unknown> }
export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
export interface Msg { role: "user" | "assistant"; content: string | Block[] }
export interface BrainReply { content: Block[]; stopReason: string }
export interface BrainRequest { system: string; messages: Msg[]; tools: BrainTool[] }
/** The thinking part. Swap it for any model; the runtime only needs this one function. */
export type Brain = (req: BrainRequest) => Promise<BrainReply>;

/** What the agent knows about its owner. Nothing here is secret: there are no keys, only public addresses. */
export interface AgentProfile {
  /** The only wallets the agent will prepare plans for. */
  wallets: string[];
  /** Name the agent uses for the owner. */
  name?: string;
}
