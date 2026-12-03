import { describe, expect, it } from "vitest";
import { getGovernancePosition, getGovernanceState, getInitiativeStates } from "../src/index.js";
import { LiquityAgentKitError } from "../src/core/errors.js";
import { addGovernance, E18, INIT_A, INIT_B, INIT_UNKNOWN, makeWorld, mockProxyOf, OTHER, OWNER, setGovUser, STAKING_V1, LQTY_TOKEN } from "./helpers/world.js";
import { getAddress } from "viem";

const codeOf = async (p: Promise<unknown>) => { try { await p; return "no error"; } catch (e) { return e instanceof LiquityAgentKitError ? e.code : `other:${String(e)}`; } };

describe("getGovernanceState", () => {
  it("reads epoch timing, totals and config at one pinned block", async () => {
    const w = makeWorld(); const g = addGovernance(w);
    const r = await getGovernanceState(w.chain.client());
    expect(r.data).toMatchObject({ epoch: 50n, secondsWithinEpoch: 100_000n, secondsUntilNextEpoch: 504_800n, upvotesOpen: true, totalVotes: 1_000_000n * E18,
      votingThreshold: 20_000n * E18, boldAccrued: 300n * E18, totalLQTYStakedV1: 5_000_000n * E18, lqtyToken: LQTY_TOKEN, stakingV1: STAKING_V1 });
    expect(r.data.config.registrationFee).toBe(100n * E18);
    expect(r.provenance.blockNumber).toBe(w.chain.head);
    expect(new Set(w.chain.calls.filter((c) => c.method === "eth_call").map((c) => c.blockTag)).size).toBe(1);
    expect(r.warnings).toEqual([]);
    expect(g.epoch).toBe(50n);
  });
  it("closes upvotes after the voting cutoff", async () => {
    const w = makeWorld(); const g = addGovernance(w); g.secondsWithinEpoch = 600_000n;
    expect((await getGovernanceState(w.chain.client())).data.upvotesOpen).toBe(false);
  });
  it("warns on a stale snapshot and on a BOLD address mismatch", async () => {
    const w = makeWorld(); const g = addGovernance(w); g.shouldUpdate = true; g.bold = OTHER;
    const r = await getGovernanceState(w.chain.client());
    expect(r.warnings.join(" ")).toMatch(/not been refreshed/);
    expect(r.warnings.join(" ")).toMatch(/differs from the kit's BOLD/);
  });
});

describe("getInitiativeStates", () => {
  it("maps status codes and flags unregistered addresses", async () => {
    const w = makeWorld(); const g = addGovernance(w);
    g.initiatives.set(INIT_A.toLowerCase(), { registeredAt: 12n, status: 3, lastEpochClaim: 48n, claimable: 250n * E18, votes: 5n, vetos: 1n, forEpoch: 49n, lastCounted: 49n, voteLQTY: 700n * E18, vetoLQTY: 2n * E18 });
    g.initiatives.set(INIT_B.toLowerCase(), { registeredAt: 30n, status: 1, lastEpochClaim: 0n, claimable: 0n, votes: 0n, vetos: 0n, forEpoch: 0n, lastCounted: 0n, voteLQTY: 0n, vetoLQTY: 0n });
    const r = await getInitiativeStates(w.chain.client(), [INIT_A, INIT_B, INIT_UNKNOWN, INIT_A]);
    expect(r.data.initiatives).toHaveLength(3); // duplicate removed
    const byAddr = Object.fromEntries(r.data.initiatives.map((i) => [i.initiative, i]));
    expect(byAddr[INIT_A]).toMatchObject({ registered: true, status: "claimable", claimableBold: 250n * E18, currentVoteLQTY: 700n * E18, currentVetoLQTY: 2n * E18, registeredAtEpoch: 12n });
    expect(byAddr[INIT_B]!.status).toBe("warmUp");
    expect(byAddr[INIT_UNKNOWN]).toMatchObject({ registered: false, status: "nonexistent" });
    expect(r.warnings.join(" ")).toContain(INIT_UNKNOWN);
    expect(r.data.epoch).toBe(50n);
  });
  it("uses no event logs", async () => {
    const w = makeWorld(); addGovernance(w);
    await getInitiativeStates(w.chain.client(), [INIT_A]);
    expect(w.chain.calls.some((c) => c.method === "eth_getLogs")).toBe(false);
  });
  it("validates the address list", async () => {
    const w = makeWorld(); addGovernance(w);
    expect(await codeOf(getInitiativeStates(w.chain.client(), []))).toBe("INVALID_INPUT");
    expect(await codeOf(getInitiativeStates(w.chain.client(), Array.from({ length: 26 }, (_, i) => getAddress(`0x${(i + 1).toString(16).padStart(40, "0")}`))))).toBe("INVALID_INPUT");
    expect(await codeOf(getInitiativeStates(w.chain.client(), ["0x123" as never]))).toBe("INVALID_INPUT");
  });
});

describe("getGovernancePosition", () => {
  it("returns staked LQTY, V1 rewards, allocation and voting power", async () => {
    const w = makeWorld(); const g = addGovernance(w);
    setGovUser(w, g, OWNER, { unallocated: 60n * E18, allocated: 40n * E18, staked: 100n * E18, pendingLusd: 7n * E18, pendingEth: 3n * E18,
      allocations: new Map([[INIT_A.toLowerCase(), { voteLQTY: 40n * E18, vetoLQTY: 0n, atEpoch: 49n }]]) });
    const r = await getGovernancePosition(w.chain.client(), OWNER, { initiatives: [INIT_A, INIT_B] });
    expect(r.data).toMatchObject({ owner: OWNER, userProxy: mockProxyOf(OWNER), userProxyDeployed: true, stakedLQTY: 100n * E18, unallocatedLQTY: 60n * E18, allocatedLQTY: 40n * E18, pendingLusdGain: 7n * E18, pendingEthGain: 3n * E18 });
    expect(r.data.unallocatedVotingPower).toBe(60n * E18 * w.chain.timestamp);
    expect(r.data.allocations).toEqual([
      { initiative: INIT_A, voteLQTY: 40n * E18, vetoLQTY: 0n, atEpoch: 49n },
      { initiative: INIT_B, voteLQTY: 0n, vetoLQTY: 0n, atEpoch: 0n }]);
    expect(r.warnings).toEqual([]);
  });
  it("reports a wallet with no UserProxy without failing", async () => {
    const w = makeWorld(); addGovernance(w);
    const r = await getGovernancePosition(w.chain.client(), OTHER);
    expect(r.data).toMatchObject({ userProxyDeployed: false, stakedLQTY: 0n, allocatedLQTY: 0n });
    expect(r.warnings.join(" ")).toMatch(/no Governance UserProxy/);
  });
  it("warns when V1 stake and governance totals disagree", async () => {
    const w = makeWorld(); const g = addGovernance(w);
    setGovUser(w, g, OWNER, { unallocated: 10n * E18, allocated: 0n, staked: 25n * E18 });
    expect((await getGovernancePosition(w.chain.client(), OWNER)).warnings.join(" ")).toMatch(/differs from Governance/);
  });
  it("rejects a bad owner", async () => {
    const w = makeWorld(); addGovernance(w);
    expect(await codeOf(getGovernancePosition(w.chain.client(), "nope" as never))).toBe("INVALID_INPUT");
  });
});
