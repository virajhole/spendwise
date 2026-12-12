import { describe, expect, it } from "vitest";
import { friendBalances, myNetInSplit, splitEqually, type SharedMember, type SharedSplit } from "./balances";

const member = (p: Partial<SharedMember> & { name: string; share: number }): SharedMember => ({
  id: p.name, splitId: "s", userId: null, inviteId: null, isPayer: false, settledAt: null, ...p,
});
const split = (id: string, amount: number, members: SharedMember[]): SharedSplit => ({ id, createdBy: "me", description: id, amount, spentOn: "2026-12-12", createdAt: "", members });

describe("splitwise balances", () => {
  it("splits equally with every paise assigned", () => {
    expect(splitEqually(100, 3)).toEqual([33.34, 33.33, 33.33]);
    expect(splitEqually(0.01, 2)).toEqual([0.01, 0]);
  });

  it("an invited person who hasn't joined owes the payer", () => {
    const s = split("dinner", 500, [
      member({ name: "Me", userId: "me", share: 250, isPayer: true, settledAt: "x" }),
      member({ name: "Arbaaz", inviteId: "t1", share: 250 }),
    ]);
    expect(myNetInSplit(s, "me")).toBe(250);
    expect(friendBalances([s], "me")).toEqual([{ key: "invite:t1", name: "Arbaaz", userId: null, inviteId: "t1", net: 250 }]);
  });

  it("after joining, the friend sees what they owe the payer", () => {
    const s = split("dinner", 500, [
      member({ name: "Viraj", userId: "me", share: 250, isPayer: true, settledAt: "x" }),
      member({ name: "Arbaaz", userId: "arbaaz", share: 250 }),
    ]);
    expect(myNetInSplit(s, "arbaaz")).toBe(-250);
    expect(friendBalances([s], "arbaaz")[0]).toMatchObject({ key: "me", name: "Viraj", net: -250 });
  });

  it("nets across splits and ignores settled shares and third parties", () => {
    const a = split("a", 300, [
      member({ name: "Me", userId: "me", share: 100, isPayer: true }),
      member({ name: "Arbaaz", userId: "arb", share: 100 }),
      member({ name: "Rini", userId: "rini", share: 100, settledAt: "x" }),
    ]);
    const b = split("b", 90, [
      member({ name: "Arbaaz", userId: "arb", share: 30, isPayer: true }),
      member({ name: "Me", userId: "me", share: 30 }),
      member({ name: "Rini", userId: "rini", share: 30 }),
    ]);
    const rows = friendBalances([a, b], "me");
    expect(rows.find(r => r.key === "arb")?.net).toBe(70);
    expect(rows.find(r => r.key === "rini")?.net).toBe(0);
  });
});
