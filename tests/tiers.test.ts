import { describe, expect, it } from "vitest";
import { ActionTier, tierFor, type ActionDeclaration } from "../src/index.js";

const catalog = new Map<string, ActionDeclaration>([
  ["core.status", { name: "core.status", tier: ActionTier.Read, description: "Engine status" }],
  ["control.set", { name: "control.set", tier: ActionTier.AllowlistedWrite, description: "Set an allowlisted control" }],
]);

describe("tierFor", () => {
  it("returns the declared tier", () => {
    expect(tierFor("core.status", catalog)).toBe(ActionTier.Read);
    expect(tierFor("control.set", catalog)).toBe(ActionTier.AllowlistedWrite);
  });

  it("treats undeclared actions as Tier 3", () => {
    expect(tierFor("snapshot.load", catalog)).toBe(ActionTier.Restricted);
    expect(tierFor("", catalog)).toBe(ActionTier.Restricted);
  });
});
