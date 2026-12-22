/**
 * Starts the local wallet signer. Usage:
 *   ETH_RPC_URL=https://... npm run signer            (optional: -- --port 47615)
 * Open the printed address in a browser that has your wallet extension, press Connect, then ask your agent to send a plan.
 * The address contains a one-time token after the #; keep it to yourself. Ctrl+C stops the signer.
 */
import { createLiquityClient } from "../src/evm/client.js";
import { writeSignerConfig } from "../src/signer/config.js";
import { startSigner } from "../src/signer/server.js";

const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl) { console.error("Set ETH_RPC_URL first (see README Quick start)."); process.exit(2); }
const i = process.argv.indexOf("--port");
const port = i > -1 ? Number(process.argv[i + 1]) : 47615;
if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error("--port must be a number between 0 and 65535."); process.exit(2); }
const client = createLiquityClient({ rpcUrl });
const chainId = await client.getChainId();
if (chainId !== 1) { console.error(`Your RPC is on chain ${chainId}, not Ethereum mainnet.`); process.exit(1); }
const signer = await startSigner({ client, port });
writeSignerConfig({ port: signer.port, token: signer.token });
console.log(`Wallet signer is running.\n\nOpen this address in the browser that has your wallet:\n\n  ${signer.url}\n\nIt only listens on this computer. It never holds a key: every transaction needs your approval in the wallet pop-up.\nPress Ctrl+C to stop.`);
process.on("SIGINT", () => { void signer.close().then(() => process.exit(0)); });
