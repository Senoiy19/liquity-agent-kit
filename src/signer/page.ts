/** The signer page: one self-contained HTML document. All server data is inserted with textContent, never innerHTML. */
export function signerPage(nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Liquity wallet signer</title>
<style nonce="${nonce}">
:root{--bg:#f6f7f9;--card:#fff;--ink:#14171c;--mute:#5b6572;--line:#dfe3e8;--accent:#1d5fd6;--ok:#17703d;--bad:#b3261e;--warn:#8a5a00;--chip:#eef1f5}
@media (prefers-color-scheme:dark){:root{--bg:#101318;--card:#181c23;--ink:#eceff3;--mute:#9aa4b2;--line:#2a313b;--accent:#6ea2ff;--ok:#5fd08b;--bad:#ff8a80;--warn:#f0c060;--chip:#222934}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:860px;margin:0 auto;padding:20px 16px 60px}h1{font-size:20px;margin:0 0 4px}.sub{color:var(--mute);margin:0 0 16px}
.bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:16px}
.card h2{font-size:16px;margin:0 0 2px}.mute{color:var(--mute);font-size:13px}.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px;word-break:break-all}
ul{margin:8px 0;padding-left:20px}.step{border-top:1px solid var(--line);margin-top:12px;padding-top:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px}
button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:7px 12px;border-radius:8px;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}button:disabled{opacity:.45;cursor:not-allowed}
.chip{display:inline-block;background:var(--chip);border-radius:999px;padding:1px 9px;font-size:12px}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 12px;margin:8px 0}dt{color:var(--mute);font-size:13px}dd{margin:0}
.banner{border:1px solid var(--warn);color:var(--warn);border-radius:8px;padding:8px 10px;margin:8px 0;font-size:14px}
</style></head><body><main>
<h1>Liquity wallet signer</h1>
<p class="sub">Plans your agent prepared show up here. Nothing is sent until you press Send and then approve in your wallet. This page never sees your key.</p>
<div class="bar"><button id="connect" class="primary">Connect wallet</button><span id="who" class="mute">Not connected</span><span id="net" class="mute"></span></div>
<div id="list"><p class="mute">No plans yet. Ask your agent to send a plan to the wallet.</p></div>
</main>
<script nonce="${nonce}">
"use strict";
const token = location.hash.slice(1);
let account = null, chainOk = false, lastJson = "", known = new Set(), lastNow = Date.now();
const $ = (id) => document.getElementById(id);
const h = (tag, attrs, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs || {})) { if (k === "class") e.className = v; else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e[k] = v; } for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c))); return e; };
async function api(path, method = "GET", body) {
  const r = await fetch(path, { method, headers: { "x-signer-token": token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || ("HTTP " + r.status)); return j;
}
const short = (a) => a.slice(0, 6) + "…" + a.slice(-4);
async function connect() {
  if (!window.ethereum) { $("who").textContent = "No browser wallet found. Install MetaMask or Rabby, or open this page in a browser that has one."; return; }
  try {
    const accts = await window.ethereum.request({ method: "eth_requestAccounts" });
    account = accts[0]; await ensureMainnet(); if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
  } catch (e) { $("who").textContent = "Wallet connection was refused: " + (e && e.message || e); }
  paint(true);
}
async function ensureMainnet() {
  let id = await window.ethereum.request({ method: "eth_chainId" });
  if (id !== "0x1") { try { await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x1" }] }); id = await window.ethereum.request({ method: "eth_chainId" }); } catch (e) {} }
  chainOk = id === "0x1";
}
function paintHeader() {
  $("who").textContent = account ? "Connected: " + short(account) : "Not connected";
  $("net").textContent = account ? (chainOk ? "Ethereum mainnet" : "Wrong network: switch your wallet to Ethereum mainnet") : "";
  $("net").className = chainOk ? "mute" : "bad";
}
if (window.ethereum && window.ethereum.on) {
  window.ethereum.on("accountsChanged", (a) => { account = a[0] || null; paint(true); });
  window.ethereum.on("chainChanged", async () => { await ensureMainnet(); paint(true); });
}
$("connect").addEventListener("click", connect);
async function act(fn) { try { await fn(); } catch (e) { alert(e && e.message || String(e)); } await refresh(true); }
function stepView(p, s, idx) {
  const prevDone = p.steps.slice(0, idx).every((x) => x.state === "confirmed");
  const mine = account && account.toLowerCase() === p.from.toLowerCase();
  const chip = { new: "not checked", checked: "checked: would succeed", "check-failed": "check failed", sent: "waiting to be mined", confirmed: "confirmed", failed: "reverted", mismatch: "MISMATCH" }[s.state];
  const cls = s.state === "confirmed" || s.state === "checked" ? "ok" : (s.state === "check-failed" || s.state === "failed" || s.state === "mismatch") ? "bad" : "mute";
  const args = h("dl", {}, s.decoded.flatMap((d) => [h("dt", {}, d.name), h("dd", { class: "mono" }, d.value, d.human ? h("span", { class: "mute" }, "  = " + d.human + " (if 18 decimals)") : null)]));
  const canSend = s.state === "checked" && prevDone && mine && chainOk;
  return h("div", { class: "step" },
    h("div", {}, h("strong", {}, "Step " + s.order + " of " + p.steps.length + ": " + s.functionName), " ", h("span", { class: "chip " + cls }, chip)),
    h("div", { class: "mute" }, "On " + s.contract + " at ", h("span", { class: "mono" }, s.to)),
    h("div", { class: "mute" }, "Plan's description: " + s.label),
    args,
    s.note ? h("div", { class: cls }, s.note) : null,
    s.planSimulation === "blocked" && s.state !== "confirmed" ? h("div", { class: "mute" }, "This step could not be simulated when the plan was made because it needs the earlier step first. Use Check after that step confirms.") : null,
    s.hash ? h("div", { class: "mute" }, "Transaction: ", h("a", { href: "https://etherscan.io/tx/" + s.hash, target: "_blank", rel: "noopener noreferrer", textContent: s.hash }) ) : null,
    h("div", { class: "row" },
      h("button", { disabled: !prevDone || s.state === "confirmed" || s.state === "sent", onclick: () => act(() => api("/api/plans/" + p.id + "/steps/" + s.order + "/check", "POST")) }, "Check now"),
      h("button", { class: "primary", disabled: !canSend, onclick: () => act(() => send(p, s)) }, "Send to wallet"),
      !prevDone ? h("span", { class: "mute" }, "Waiting for the earlier step to confirm.") : null,
      prevDone && s.state === "new" ? h("span", { class: "mute" }, "Press Check first; it re-simulates against the live chain.") : null));
}
async function send(p, s) {
  await ensureMainnet(); if (!chainOk) throw new Error("Switch your wallet to Ethereum mainnet first.");
  let hash;
  try { hash = await window.ethereum.request({ method: "eth_sendTransaction", params: [{ from: p.from, to: s.to, data: s.data, value: "0x0" }] }); }
  catch (e) { if (e && e.code === 4001) throw new Error("You rejected the transaction in your wallet. Nothing was sent."); throw e; }
  await api("/api/plans/" + p.id + "/steps/" + s.order + "/sent", "POST", { hash });
}
function planView(p) {
  const mine = account && account.toLowerCase() === p.from.toLowerCase();
  const old = lastNow - p.createdAt > 15 * 60 * 1000;
  return h("div", { class: "card" },
    h("h2", {}, p.action), h("div", { class: "mute" }, "For wallet ", h("span", { class: "mono" }, p.from)),
    account && !mine ? h("div", { class: "banner" }, "Your connected wallet is " + short(account) + ", but this plan is for " + short(p.from) + ". Switch accounts in your wallet to send it.") : null,
    old ? h("div", { class: "banner" }, "This plan is more than 15 minutes old. Prices and balances may have changed; Check re-simulates each step before you send it.") : null,
    h("ul", {}, p.summary.map((t) => h("li", {}, t))),
    p.steps.map((s, i) => stepView(p, s, i)),
    h("div", { class: "row" }, h("button", { onclick: () => act(() => api("/api/plans/" + p.id, "DELETE")) }, "Dismiss plan")));
}
function paint(force) {
  paintHeader();
  const data = window.__plans || [];
  const json = JSON.stringify(data) + account + chainOk;
  if (!force && json === lastJson) return; lastJson = json;
  const list = $("list"); list.replaceChildren();
  if (!data.length) list.append(h("p", { class: "mute" }, "No plans yet. Ask your agent to send a plan to the wallet."));
  for (const p of data) list.append(planView(p));
}
async function refresh(force) {
  try {
    const r = await api("/api/plans"); lastNow = r.now; window.__plans = r.plans;
    for (const p of r.plans) { if (!known.has(p.id)) { { document.title = "(" + r.plans.length + ") Plan waiting - Liquity signer"; if ("Notification" in window && Notification.permission === "granted") new Notification("Liquity signer", { body: p.action }); } known.add(p.id); } }
    for (const p of r.plans) for (const s of p.steps) if (s.state === "sent") api("/api/plans/" + p.id + "/steps/" + s.order + "/verify", "POST").catch(() => {});
    paint(force);
  } catch (e) { $("who").textContent = "Cannot reach the signer: " + e.message; }
}
window.addEventListener("focus", () => { document.title = "Liquity wallet signer"; });
refresh(true); setInterval(() => refresh(false), 2500);
</script></body></html>`;
}
