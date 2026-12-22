import { beforeEach, describe, expect, it } from "vitest";
import { analyzeBoldRoutes, clearMarketPriceCache, compareRoutes, executeTool, fetchBoldMarketPrice, type RouteInputs } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { getAddress } from "viem";
import { LIQUITY_V2_MAINNET, collateralRegistryReadAbi } from "../src/index.js";
import { makeWorld, E18 } from "./helpers/world.js";

function worldWithFee() {
  const w = makeWorld(); addPlanWorld(w);
  const REG = getAddress(LIQUITY_V2_MAINNET.shared.collateralRegistry.address);
  const reg = w.chain.contracts.get(REG.toLowerCase())!;
  w.chain.add(REG, { abi: [...reg.abi, ...collateralRegistryReadAbi] as never, call: (fn, args, ctx) => fn === "getRedemptionRateForRedeemedAmount" ? 5n * 10n ** 15n : reg.call(fn, args, ctx) });
  return w;
}

beforeEach(() => clearMarketPriceCache());
const KEY = "ethereum:0x6440f144b7e50d6a8439336510312d2f54beb01d";
const coins = (price: unknown, extra: object = {}) => (async () => new Response(JSON.stringify({ coins: { [KEY]: { price, timestamp: 1_000, confidence: 0.99, ...extra } } }))) as unknown as typeof fetch;
const llama = (async () => new Response(JSON.stringify({ data: [{ chain: "Ethereum", project: "yearn-finance", symbol: "BOLD", pool: "p1", tvlUsd: 6e6, apy: 7, apyBase: 7, apyReward: 0 }, { chain: "Ethereum", project: "curve-dex", symbol: "BOLD-USDC", pool: "p3", tvlUsd: 8e5, apy: 30, apyBase: 2, apyReward: 28 }] }))) as unknown as typeof fetch;

const base: RouteInputs = { amountBold: 10_000, from: "wallet", horizonDays: 365, ethPriceUsd: 2000, gasPriceGwei: 10,
  stabilityPools: [{ branch: "WETH", collateral: "WETH", aprPercent: 5 }, { branch: "rETH", collateral: "rETH", aprPercent: 9 }],
  outside: [{ project: "yearn", symbol: "BOLD", pool: "p1", aprPercent: 7, rewardShare: 0, tvlUsd: 6e6 }],
  boldPriceUsd: 0.98, redemptionFeePercent: 0.5, slippageBps: 0, exitCostBps: 0 };

describe("route maths", () => {
  it("ranks by net yield after gas and computes breakeven versus staying put", () => {
    const r = compareRoutes(base);
    // gas for SP deposit: 250k * 10 gwei = 0.0025 ETH = $5
    const rEth = r.options.find((o) => o.id === "sp-rETH")!;
    expect(rEth.grossUsd).toBe(900); expect(rEth.switchGasUsd).toBe(5); expect(rEth.netUsd).toBe(895);
    expect(r.best.id).toBe("sp-rETH"); expect(r.bestActionable.id).toBe("sp-rETH"); expect(r.current.id).toBe("hold");
    expect(rEth.breakevenDays).toBeCloseTo(5 / (900 / 365), 1);
    expect(r.opportunityCostUsdPerDay).toBeCloseTo(900 / 365, 2);
    expect(r.options.find((o) => o.id === "out-p1")!.actionable).toBe(false);
    const hi = compareRoutes({ ...base, outside: [{ project: "x", symbol: "BOLD-USDC", pool: "hi", aprPercent: 20, rewardShare: 0.9, tvlUsd: 1e6 }] });
    expect(hi.best.id).toBe("out-hi"); expect(hi.bestActionable.id).toBe("sp-rETH");
    expect(hi.opportunityCostActionableUsdPerDay).toBeCloseTo(900 / 365, 2); expect(hi.opportunityCostUsdPerDay).toBeCloseTo(2000 / 365, 2);
  });
  it("charges exit gas when starting in a pool and gives no switch cost for the current place", () => {
    const r = compareRoutes({ ...base, from: "WETH" });
    expect(r.current.id).toBe("sp-WETH"); expect(r.current.switchGasUsd).toBe(0);
    // exit $4.40 (220k) + enter $5
    expect(r.options.find((o) => o.id === "sp-rETH")!.switchGasUsd).toBe(9.4);
    expect(r.options.find((o) => o.id === "hold")!.breakevenDays).toBeNull();
  });
  it("evaluates the peg route: pays below par, not above", () => {
    const p = compareRoutes(base).peg!;
    // gas (700k+360k)*10gwei*2000 = $21.2; gain per BOLD 0.995-0.98 = 0.015 => 150-21.2
    expect(p.status).toBe("pays"); expect(p.netUsd).toBeCloseTo(128.8, 1);
    expect(p.minAmountBold).toBe(Math.ceil(21.2 / 0.015));
    expect(compareRoutes({ ...base, boldPriceUsd: 1.001 }).peg).toMatchObject({ status: "does-not-pay", minAmountBold: null });
    expect(compareRoutes({ ...base, boldPriceUsd: null }).peg).toBeNull();
  });
});

describe("market price", () => {
  it("reads, caches and validates", async () => {
    expect((await fetchBoldMarketPrice({ fetchImpl: coins(0.99) })).priceUsd).toBe(0.99);
    clearMarketPriceCache();
    await expect(fetchBoldMarketPrice({ fetchImpl: coins(7) })).rejects.toThrow(/implausible/);
    await expect(fetchBoldMarketPrice({ fetchImpl: coins("x") })).rejects.toThrow(/no usable/);
    await expect(fetchBoldMarketPrice({ fetchImpl: (async () => new Response("", { status: 500 })) as unknown as typeof fetch })).rejects.toThrow(/HTTP 500/);
  });
});

describe("analysis against the mock chain", () => {
  it("combines on-chain yield, gas, price and fee; degrades without a market price", async () => {
    const w = worldWithFee();
    const c = w.chain.client();
    const r = await analyzeBoldRoutes(c, 10_000n * E18, { external: { fetchImpl: llama }, price: { fetchImpl: coins(0.99) } });
    expect(r.data.options.find((o) => o.id === "sp-WETH")!.aprPercent).toBeCloseTo(13.75, 1);
    expect(r.data.inputs.gasPriceGwei).toBe(20); expect(r.data.inputs.boldMarketPriceUsd).toBe(0.99);
    expect(r.data.peg).not.toBeNull(); expect(r.data.assumptions.length).toBeGreaterThan(3);
    clearMarketPriceCache();
    const n = await analyzeBoldRoutes(c, 10_000n * E18, { external: false, price: { fetchImpl: coins(9) } });
    expect(n.data.peg).toBeNull(); expect(n.warnings.join(" ")).toMatch(/market price is unavailable/);
    expect(n.data.options.some((o) => o.thirdParty)).toBe(false);
  });
  it("rejects bad inputs and works through the tool", async () => {
    const w = makeWorld(); addPlanWorld(w); const c = w.chain.client();
    await expect(analyzeBoldRoutes(c, 0n)).rejects.toThrow(/greater than zero/);
    await expect(analyzeBoldRoutes(c, 1n, { horizonDays: 0 })).rejects.toThrow(/horizonDays/);
    await expect(analyzeBoldRoutes(c, 1n, { slippageBps: -1 })).rejects.toThrow(/slippageBps/);
    const t = await executeTool("liquity_analyze_bold_routes", { amount: String(5000n * E18), from: "WETH", horizonDays: "60", includeOutside: "false" }, { client: c });
    expect(JSON.stringify(t, (_k, v) => typeof v === "bigint" ? v.toString() : v)).toMatch(/opportunityCostUsdPerDay/);
  });
});
