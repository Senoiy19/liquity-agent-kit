import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where a running signer leaves its port and token so the MCP tool on the same computer can find it. Mode 0600. */
export const signerConfigPath = (): string => process.env.LIQUITY_SIGNER_CONFIG ?? join(homedir(), ".liquity-agent-kit", "signer.json");
export interface SignerConfig { port: number; token: string }
export function writeSignerConfig(config: SignerConfig): void {
  const file = signerConfigPath();
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* best effort on Windows */ }
}
export function readSignerConfig(): SignerConfig | null {
  try {
    const c = JSON.parse(readFileSync(signerConfigPath(), "utf8")) as Partial<SignerConfig>;
    return typeof c.port === "number" && typeof c.token === "string" ? { port: c.port, token: c.token } : null;
  } catch { return null; }
}
