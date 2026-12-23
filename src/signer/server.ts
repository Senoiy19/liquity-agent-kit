/**
 * Local wallet signer. A small HTTP server on 127.0.0.1 that shows prepared plans in a page and sends each step to the
 * user's own browser wallet (MetaMask, Rabby, ...) for approval. It never holds a key and never signs: the wallet pop-up
 * is the only thing that can send a transaction, and the user presses Approve there.
 *
 * Trust model (each point is tested in test/signer.test.ts):
 *  - The agent does NOT hand over transaction data. It names a plan tool and its inputs; this process runs that tool itself
 *    against its own RPC, so the transaction data comes from the kit, not from the chat.
 *  - Every step is re-checked against the kit's closed allowlist and decoded from its own call data; the page shows the
 *    decoded call, not the plan's labels.
 *  - Only tools in the "plan" group can be queued, and only plans that are ready.
 *  - Listens on loopback only, requires a random token header, checks the Host header (DNS rebinding) and sets a strict CSP.
 *  - Steps must be confirmed in order, are re-simulated just before sending, and the mined transaction is compared to the step.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { decodeFunctionData, formatUnits, getAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { agentTools, executeTool } from "../agent-tools/tools.js";
import { assertPlanStepAllowed, PLAN_ALLOWLIST } from "../evm/plans.js";
import { getGovernancePosition } from "../evm/reads.js";
import type { PlanStep } from "../core/types.js";
import { signerPage } from "./page.js";

export const SEND_TOOL = "liquity_send_plan_to_wallet";
/** The only tools that may be queued: unsigned plan tools. Read tools and the send tool itself are excluded. */
export const QUEUEABLE_TOOLS: readonly string[] = agentTools.filter((t) => t.group === "plan" && t.sideEffects === "plan" && t.name !== SEND_TOOL).map((t) => t.name);

export type StepState = "new" | "checked" | "check-failed" | "sent" | "confirmed" | "failed" | "mismatch";
/** `human` is a convenience reading of large 18-decimal numbers (amounts, fees, rates as fractions); the raw `value` is what is signed. */
export interface DecodedArg { name: string; value: string; human?: string }
export interface QueuedStep { order: number; label: string; contract: string; to: string; functionName: string; decoded: DecodedArg[]; data: string; planSimulation: string; state: StepState; note: string | null; hash: string | null }
export interface QueuedPlan { id: string; createdAt: number; tool: string; action: string; from: string; summary: string[]; steps: QueuedStep[]; impact: unknown }
export interface SignerOptions { client: PublicClient; port?: number; token?: string; maxPlans?: number; now?: () => number }
export interface SignerHandle { url: string; port: number; token: string; close(): Promise<void>; plans(): QueuedPlan[] }

const MAX_BODY = 64 * 1024;
const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const show = (v: unknown): string => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? `[${v.map(show).join(", ")}]` : typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? getAddress(v) : String(v));
const reasonOf = (e: unknown) => String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? "reverted").replace(/https?:\/\/\S+/g, "<url>").replace(/\s+/g, " ").slice(0, 300);

/** Decodes a step from its own call data (never from its label) and re-applies the allowlist. Throws when the step is not allowed. */
export async function decodeAndVerifyStep(client: PublicClient, from: Address, step: PlanStep): Promise<DecodedArg[]> {
  const rule = Object.values(PLAN_ALLOWLIST).find((r) => r.contract === step.contract && r.functionName === step.functionName);
  if (!rule) throw fail(422, `Step ${step.order} (${step.contract}.${step.functionName}) is not an allowed call.`);
  const context: { owner: Address; approvalSpender?: Address } = { owner: from };
  if (step.contract === "LQTY") context.approvalSpender = (await getGovernancePosition(client, from)).data.userProxy as Address;
  try { assertPlanStepAllowed(step, context); } catch (e) { throw fail(422, `Step ${step.order} was refused: ${(e as Error).message}`); }
  const decoded = decodeFunctionData({ abi: rule.abi as Abi, data: step.data as Hex });
  const item = (rule.abi as Abi).find((f) => f.type === "function" && f.name === decoded.functionName) as { inputs: readonly { name?: string }[] } | undefined;
  return (decoded.args ?? []).map((v, i) => {
    const name = item?.inputs[i]?.name || `arg${i}`, out: DecodedArg = { name, value: show(v) };
    if (typeof v === "bigint" && v >= 10n ** 12n && !/id|hint/i.test(name)) out.human = formatUnits(v, 18);
    return out;
  });
}

export async function startSigner(options: SignerOptions): Promise<SignerHandle> {
  const { client } = options, now = options.now ?? Date.now, maxPlans = options.maxPlans ?? 20;
  const token = options.token ?? randomBytes(32).toString("hex");
  const plans = new Map<string, QueuedPlan>();
  let port = 0;
  const tokenOk = (given: unknown) => { const a = Buffer.from(String(given ?? "")), b = Buffer.from(token); return a.length === b.length && timingSafeEqual(a, b); };
  const hostOk = (host: unknown) => host === `127.0.0.1:${port}` || host === `localhost:${port}`;

  async function queue(tool: unknown, input: unknown): Promise<QueuedPlan> {
    if (typeof tool !== "string" || !QUEUEABLE_TOOLS.includes(tool)) throw fail(400, `Only these plan tools can be sent to the wallet: ${QUEUEABLE_TOOLS.join(", ")}.`);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw fail(400, "arguments must be an object.");
    const out = await executeTool(tool, input as Record<string, unknown>, { client });
    if (!out.ok) throw fail(400, `${out.error.code}: ${out.error.message}`);
    const plan = (out.result as { data: { action: string; from: string; ready: boolean; notReadyReason: string | null; summary: string[]; steps: PlanStep[]; impact: unknown; chainId: number } }).data;
    if (plan.chainId !== 1) throw fail(422, "Only Ethereum mainnet plans can be sent.");
    if (!plan.ready) throw fail(409, `This plan is not ready, so it was not queued: ${plan.notReadyReason ?? "unknown reason"}`);
    if (!plan.steps.length || plan.steps.length > 4) throw fail(422, "A plan must have between 1 and 4 steps.");
    const from = getAddress(plan.from);
    const steps: QueuedStep[] = [];
    for (const s of plan.steps) {
      if (s.valueWei !== "0") throw fail(422, "A step carries ETH value, which is never allowed.");
      const decoded = await decodeAndVerifyStep(client, from, s);
      steps.push({ order: s.order, label: s.label, contract: s.contract, to: getAddress(s.to), functionName: s.functionName, decoded, data: s.data, planSimulation: s.simulation.status, state: "new", note: null, hash: null });
    }
    if (plans.size >= maxPlans) plans.delete(plans.keys().next().value as string);
    const id = randomBytes(4).toString("hex");
    const q: QueuedPlan = { id, createdAt: now(), tool, action: plan.action, from, summary: plan.summary, steps, impact: plan.impact };
    plans.set(id, q);
    return q;
  }
  const stepOf = (id: string, n: string) => {
    const p = plans.get(id); if (!p) throw fail(404, "No such plan.");
    const s = p.steps[Number(n) - 1]; if (!s) throw fail(404, "No such step.");
    return { p, s };
  };
  const requirePrevious = (p: QueuedPlan, s: QueuedStep) => { if (p.steps.some((x) => x.order < s.order && x.state !== "confirmed")) throw fail(409, "Earlier steps must be confirmed first."); };

  async function route(req: IncomingMessage, body: Record<string, unknown>, path: string): Promise<unknown> {
    const method = req.method ?? "GET";
    if (method === "GET" && path === "/api/plans") return { plans: [...plans.values()].reverse(), now: now() };
    if (method === "POST" && path === "/api/queue") return queue(body.tool, body.arguments);
    let m = /^\/api\/plans\/([0-9a-f]{8})$/.exec(path);
    if (m && method === "DELETE") { plans.delete(m[1]!); return { ok: true }; }
    m = /^\/api\/plans\/([0-9a-f]{8})\/steps\/([1-4])\/(check|sent|verify)$/.exec(path);
    if (m && method === "POST") {
      const { p, s } = stepOf(m[1]!, m[2]!);
      if (m[3] === "check") {
        requirePrevious(p, s);
        try { await client.call({ account: p.from as Address, to: s.to as Address, data: s.data as Hex }); s.state = "checked"; s.note = "Simulated just now from your wallet address: it would succeed."; }
        catch (e) { s.state = "check-failed"; s.note = `Simulated just now: it would fail (${reasonOf(e)}).`; }
        return { ok: s.state === "checked", note: s.note, state: s.state };
      }
      if (m[3] === "sent") {
        requirePrevious(p, s);
        if (s.state !== "checked") throw fail(409, "Check the step just before sending it.");
        if (!HEX32.test(String(body.hash))) throw fail(400, "hash must be a 32-byte transaction hash.");
        s.hash = String(body.hash).toLowerCase(); s.state = "sent"; s.note = "Sent to your wallet; waiting for it to be mined.";
        return { ok: true, state: s.state };
      }
      if (!s.hash) throw fail(409, "Nothing was sent for this step.");
      const receipt = await client.getTransactionReceipt({ hash: s.hash as Hex }).catch(() => null);
      if (!receipt) return { ok: true, pending: true, state: s.state };
      const tx = await client.getTransaction({ hash: s.hash as Hex });
      const same = tx.input.toLowerCase() === s.data.toLowerCase() && !!tx.to && getAddress(tx.to) === getAddress(s.to) && getAddress(tx.from) === getAddress(p.from) && tx.value === 0n;
      if (!same) { s.state = "mismatch"; s.note = "WARNING: the transaction your wallet sent is not the one this step describes. Do not continue."; }
      else if (receipt.status === "success") { s.state = "confirmed"; s.note = "Confirmed on-chain."; }
      else { s.state = "failed"; s.note = "The transaction was mined but reverted."; }
      return { ok: s.state === "confirmed", state: s.state, note: s.note };
    }
    throw fail(404, "Not found.");
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, payload: unknown, type = "application/json; charset=utf-8", extra: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", ...extra });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    };
    void (async () => {
      try {
        if (!hostOk(req.headers.host)) return send(403, { error: "Bad Host header." });
        const path = (req.url ?? "/").split("?")[0]!;
        if (req.method === "GET" && path === "/") {
          const nonce = randomBytes(16).toString("base64");
          return send(200, signerPage(nonce), "text/html; charset=utf-8", { "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
        }
        if (!tokenOk(req.headers["x-signer-token"])) return send(401, { error: "Missing or wrong token." });
        let body: Record<string, unknown> = {};
        if (req.method === "POST") {
          if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(415, { error: "Send JSON." });
          const chunks: Buffer[] = []; let size = 0;
          for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) return send(413, { error: "Body too large." }); chunks.push(c as Buffer); }
          try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>; } catch { return send(400, { error: "Invalid JSON." }); }
        }
        send(200, await route(req, body, path));
      } catch (e) {
        const status = (e as { status?: number }).status ?? 500;
        send(status, { error: status === 500 ? "Internal error." : (e as Error).message });
      }
    })();
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.port ?? 0, "127.0.0.1", () => resolve()); });
  port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/#${token}`, port, token, plans: () => [...plans.values()], close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}
