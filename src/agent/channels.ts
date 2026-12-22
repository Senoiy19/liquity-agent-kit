import { createInterface } from "node:readline";

/** A way to talk to the owner. Channels only move text; the runtime does the thinking. */
export interface Channel {
  name: string;
  /** Starts listening. `onMessage` returns the reply text. */
  start(onMessage: (chatId: string, text: string) => Promise<string>): Promise<void>;
  stop(): void;
}

export function consoleChannel(): Channel {
  let rl: ReturnType<typeof createInterface> | undefined;
  return {
    name: "console",
    async start(onMessage) {
      rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "you> " });
      rl.prompt();
      rl.on("line", (line) => { const t = line.trim(); if (!t) { rl?.prompt(); return; } void onMessage("console", t).then((r) => { console.log(`\nagent> ${r}\n`); rl?.prompt(); }); });
    },
    stop() { rl?.close(); }
  };
}

export interface TelegramChannelOptions { botToken: string; allowedChatIds: string[]; fetchImpl?: typeof fetch; pollSeconds?: number; log?: (l: string) => void }
const TG_LIMIT = 4000;
export const splitMessage = (s: string, n = TG_LIMIT): string[] => { const out: string[] = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out.length ? out : [""]; };

/** Long-polls your own Telegram bot. Messages from any chat that is not on the allowed list are ignored (and logged), never answered. */
export function telegramChannel(o: TelegramChannelOptions): Channel & { poll(onMessage: (chatId: string, text: string) => Promise<string>): Promise<void> } {
  const f = o.fetchImpl ?? fetch, api = (m: string) => `https://api.telegram.org/bot${o.botToken}/${m}`, allowed = new Set(o.allowedChatIds.map(String));
  let offset = 0, running = false;
  const log = (l: string) => (o.log ?? (() => {}))(l.replaceAll(o.botToken, "<token>"));
  const send = async (chatId: string, text: string) => { for (const part of splitMessage(text)) await f(api("sendMessage"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text: part }) }); };
  const poll = async (onMessage: (chatId: string, text: string) => Promise<string>) => {
    const res = await f(api("getUpdates"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ offset, timeout: o.pollSeconds ?? 25, allowed_updates: ["message"] }) });
    const body = await res.json().catch(() => null) as { ok?: boolean; result?: Array<{ update_id: number; message?: { chat: { id: number | string }; text?: string } }> } | null;
    for (const u of body?.ok ? body.result ?? [] : []) {
      offset = u.update_id + 1;
      const chatId = String(u.message?.chat.id ?? ""), text = u.message?.text;
      if (!text) continue;
      if (!allowed.has(chatId)) { log(`[warn] ignored a message from unlisted chat ${chatId}`); continue; }
      await send(chatId, await onMessage(chatId, text));
    }
  };
  return {
    name: "telegram", poll,
    async start(onMessage) {
      running = true;
      while (running) { try { await poll(onMessage); } catch (e) { log(`[warn] telegram poll failed: ${(e as Error).message}`); await new Promise((r) => setTimeout(r, 5000)); } }
    },
    stop() { running = false; }
  };
}
