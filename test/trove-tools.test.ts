import { describe, expect, it } from "vitest";
import { agentTools, executeTool } from "../src/index.js";
import { collateralForTargetRatio, debtForTargetRatio, getTroveWatch } from "../src/index.js";
import { addPlanWorld } from "./helpers/plans-world.js";
import { addTrove, E18, makeWorld, OWNER, TROVE_ID } from "./helpers/world.js";

const setup = (patch: Parameters<typeof addTrove>[2] = {}) => { const w = makeWorld(); const p = addPlanWorld(w); addTrove(w, TROVE_ID, patch); return { w, p, client: w.chain.client() }; };
// price 2000, MCR 110%. coll 2 -> value 4000. debt 3600 => ICR 111.1%
describe("target ratio math", () => {
  it("rounds collateral up and debt down", () => {
    expect(collateralForTargetRatio(3000n * E18, 2000n * E18, 15n * E18 / 10n)).toBe(2_250_000_000_000_000_000n);
    expect(debtForTargetRatio(2n * E18, 2000n * E18, 2n * E18)).toBe(2000n * E18);
    expect(collateralForTargetRatio(0n, 1n, 1n)).toBeNull();
    expect(debtForTargetRatio(1n, 1n, 0n)).toBeNull();
  });
});
describe("trove watch", () => {
  it("healthy Trove has no suggestions below target", async () => {
    const { client } = setup();
    const r = await getTroveWatch(client, "WETH", TROVE_ID);
    expect(r.data.status).toBe("healthy");
    expect(r.data.suggestions).toEqual([]);
  });
  it("danger Trove gets add-collateral and repay suggestions that reach the target", async () => {
    const { client } = setup({ debt: 3600n * E18 });
    const r = await getTroveWatch(client, "WETH", TROVE_ID);
    expect(r.data.status).toBe("danger");
    expect(r.data.alerts[0]!.severity).toBe("critical");
    const add = r.data.suggestions.find((s) => s.action === "add-collateral")!;
    expect(add.tool).toBe("liquity_plan_trove_add_collateral");
    expect(add.resultingCollateralRatio! >= 16n * E18 / 10n - 1n).toBe(true);
    const repay = r.data.suggestions.find((s) => s.action === "repay-debt")!;
    expect(repay.amount! <= 3600n * E18 - 2000n * E18).toBe(true);
  });
  it("caution band and liquidatable", async () => {
    expect((await getTroveWatch(setup({ debt: 3000n * E18 }).client, "WETH", TROVE_ID)).data.status).toBe("caution");
    expect((await getTroveWatch(setup({ debt: 3800n * E18 }).client, "WETH", TROVE_ID)).data.status).toBe("liquidatable");
  });
  it("rejects a target at or below the minimum", async () => {
    await expect(getTroveWatch(setup().client, "WETH", TROVE_ID, { targetCollateralRatio: (11n * E18 / 10n).toString() })).rejects.toThrow(/above the branch minimum/);
  });
});
describe("trove tools", () => {
  it("are registered with no target-address field and plan side effects", () => {
    const names = ["set_add_manager", "set_remove_manager", "set_rate_delegate", "revoke_helpers", "open", "add_collateral", "withdraw_collateral", "borrow", "repay", "change_rate", "close"].map((n) => `liquity_plan_trove_${n}`);
    for (const n of names) {
      const t = agentTools.find((x) => x.name === n)!;
      expect(t, n).toBeDefined();
      expect(t.sideEffects).toBe("plan");
      expect(Object.keys(t.inputSchema.properties).some((k) => /^(to|target|spender|receiver|recipient|token|contract)$/i.test(k))).toBe(false);
    }
    expect(agentTools.find((x) => x.name === "liquity_watch_trove")!.sideEffects).toBe("read");
    expect(agentTools.find((x) => x.name === "liquity_get_trove_delegation")!.sideEffects).toBe("read");
  });
  it("executes repay and watch through executeTool", async () => {
    const { p, client } = setup(); p.boldBalance.set(OWNER.toLowerCase(), 500n * E18);
    const r = await executeTool("liquity_plan_trove_repay", { branch: "WETH", owner: OWNER, troveId: TROVE_ID.toString(), amount: (100n * E18).toString() }, { client });
    expect(r.ok).toBe(true);
    const wv = await executeTool("liquity_watch_trove", { branch: "WETH", troveId: TROVE_ID.toString() }, { client });
    expect(wv.ok).toBe(true);
    const bad = await executeTool("liquity_plan_trove_borrow", { branch: "WETH", owner: OWNER, troveId: TROVE_ID.toString(), amount: "0" }, { client });
    expect(bad.ok).toBe(false);
  });
});
