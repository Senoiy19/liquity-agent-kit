import { createPublicClient, custom, decodeFunctionData, encodeEventTopics, encodeFunctionResult, numberToHex, pad, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { mainnet } from "viem/chains";

export interface MockContract { abi: Abi; call(fn: string, args: readonly unknown[], ctx?: { from?: Address }): unknown }
export interface MockLog { address: Address; blockNumber: bigint; topics: Hex[]; data: Hex; logIndex: number }
export interface MockChainOptions { chainId?: number; head?: bigint; timestamp?: bigint }

/** In-memory JSON-RPC node: viem still performs real ABI encoding/decoding and block-tag handling. */
export class MockChain {
  readonly contracts = new Map<string, MockContract>();
  readonly logs: MockLog[] = [];
  /** Addresses that report non-empty code via eth_getCode, besides every registered contract. */
  /** Simulates an RPC plan: eth_getLogs ranges wider than this throw; state reads older than `oldestState` blocks back throw. */
  maxLogRange: bigint | null = null;
  maxStateDepth: bigint | null = null;
  readonly codeAddresses = new Set<string>();
  /** Mined transactions by hash, for tests of the wallet signer. `mined: false` means known but not yet in a block. */
  readonly txs = new Map<string, { from: Address; to: Address; input: Hex; value?: bigint; status?: "success" | "reverted"; mined?: boolean }>();
  readonly calls: Array<{ method: string; blockTag?: string; to?: string; fn?: string }> = [];
  chainId: number; head: bigint; timestamp: bigint; gasPrice = 20_000_000_000n;
  constructor(o: MockChainOptions = {}) { this.chainId = o.chainId ?? 1; this.head = o.head ?? 24_000_000n; this.timestamp = o.timestamp ?? 1_790_000_000n; }

  add(address: Address, contract: MockContract) { this.contracts.set(address.toLowerCase(), contract); }
  addTransfer(nft: Address, abi: Abi, from: Address, to: Address, tokenId: bigint, blockNumber: bigint) {
    const topics = encodeEventTopics({ abi, eventName: "Transfer", args: { from, to, tokenId } }) as Hex[];
    this.logs.push({ address: nft, blockNumber, topics, data: "0x", logIndex: this.logs.length });
  }
  blockHash(n: bigint): Hex { return pad(numberToHex(n + 0xabc000n), { size: 32 }); }

  client(): PublicClient {
    return createPublicClient({ chain: mainnet, transport: custom({ request: async ({ method, params }: { method: string; params?: unknown }) => this.handle(method, (params ?? []) as any[]) }, { retryCount: 0 }) }) as PublicClient;
  }

  private handle(method: string, params: any[]): unknown {
    switch (method) {
      case "eth_chainId": return numberToHex(this.chainId);
      case "eth_blockNumber": this.calls.push({ method }); return numberToHex(this.head);
      case "eth_getBlockByNumber": {
        this.calls.push({ method, blockTag: params[0] });
        const n = BigInt(params[0]);
        return { number: numberToHex(n), hash: this.blockHash(n), parentHash: this.blockHash(n - 1n), timestamp: numberToHex(this.timestamp), transactions: [], uncles: [], nonce: "0x0000000000000000", sha3Uncles: pad("0x0", { size: 32 }), logsBloom: "0x" + "00".repeat(256), transactionsRoot: pad("0x0", { size: 32 }), stateRoot: pad("0x0", { size: 32 }), receiptsRoot: pad("0x0", { size: 32 }), miner: "0x0000000000000000000000000000000000000000", difficulty: "0x0", totalDifficulty: "0x0", extraData: "0x", size: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0", mixHash: pad("0x0", { size: 32 }), baseFeePerGas: "0x1" };
      }
      case "eth_call": {
        const tx = params[0] as { to: Address; from?: Address; data?: Hex; input?: Hex };
        const data = (tx.data ?? tx.input) as Hex;
        const c = this.contracts.get(tx.to.toLowerCase());
        if (!c) throw new Error(`MockChain: no contract at ${tx.to}`);
        if (this.maxStateDepth !== null && /^0x/.test(String(params[1])) && this.head - BigInt(params[1]) > this.maxStateDepth) throw new Error("missing trie node: state not available");
        const { functionName, args } = decodeFunctionData({ abi: c.abi, data });
        this.calls.push({ method, blockTag: params[1], to: tx.to, fn: functionName });
        return encodeFunctionResult({ abi: c.abi, functionName, result: c.call(functionName, (args ?? []) as readonly unknown[], tx.from ? { from: tx.from } : {}) as never });
      }
      case "eth_getBalance": {
        this.calls.push({ method, blockTag: params[1] });
        if (this.maxStateDepth !== null && this.head - BigInt(params[1]) > this.maxStateDepth) throw new Error("missing trie node: state not available");
        return "0x0";
      }
      case "eth_gasPrice": return numberToHex(this.gasPrice);
      case "eth_getCode": { this.calls.push({ method }); const a = String(params[0]).toLowerCase(); return this.contracts.has(a) || this.codeAddresses.has(a) ? "0x6000" : "0x"; }
      case "eth_getLogs": {
        const f = params[0] as { address?: Address; fromBlock: Hex; toBlock: Hex; topics?: Array<Hex | null> };
        this.calls.push({ method, blockTag: `${BigInt(f.fromBlock)}-${BigInt(f.toBlock)}` });
        const from = BigInt(f.fromBlock), to = BigInt(f.toBlock);
        if (this.maxLogRange !== null && to - from + 1n > this.maxLogRange) throw new Error("query exceeds max block range of " + this.maxLogRange);
        return this.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to
          && (!f.address || l.address.toLowerCase() === String(f.address).toLowerCase())
          && (f.topics ?? []).every((t, i) => t === null || t === undefined || (Array.isArray(t) ? t.includes(l.topics[i]!) : t.toLowerCase() === l.topics[i]!.toLowerCase())))
          .map((l) => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: numberToHex(l.blockNumber), blockHash: this.blockHash(l.blockNumber), transactionHash: pad(numberToHex(l.blockNumber), { size: 32 }), transactionIndex: "0x0", logIndex: numberToHex(l.logIndex), removed: false }));
      }
      case "eth_getTransactionByHash": {
        const t = this.txs.get(String(params[0]).toLowerCase()); if (!t) return null;
        const z = pad("0x0", { size: 32 });
        return { blockHash: this.blockHash(this.head), blockNumber: numberToHex(this.head), from: t.from, gas: "0x30d40", gasPrice: "0x1", hash: params[0], input: t.input, nonce: "0x1", to: t.to, transactionIndex: "0x0", value: numberToHex(t.value ?? 0n), type: "0x0", v: "0x1b", r: z, s: z };
      }
      case "eth_getTransactionReceipt": {
        const t = this.txs.get(String(params[0]).toLowerCase()); if (!t || t.mined === false) return null;
        return { blockHash: this.blockHash(this.head), blockNumber: numberToHex(this.head), contractAddress: null, cumulativeGasUsed: "0x5208", effectiveGasPrice: "0x1", from: t.from, gasUsed: "0x5208", logs: [], logsBloom: "0x" + "00".repeat(256), status: t.status === "reverted" ? "0x0" : "0x1", to: t.to, transactionHash: params[0], transactionIndex: "0x0", type: "0x0" };
      }
      default: throw new Error(`MockChain: unsupported method ${method}`);
    }
  }
}
