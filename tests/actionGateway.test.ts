import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ActionGateway, notConnectedExecutor, type EdgeRequest, type TicketContextProvider } from "../src/actions/actionGateway.js";
import { ActionCatalog, DEFAULT_ACTIONS } from "../src/actions/catalog.js";
import type { AuditRecord } from "../src/audit/auditLog.js";
import { ActionTier } from "../src/contract.js";
import { TenantMap, type TicketContext } from "../src/tenancy/tenantMap.js";

const tenants = TenantMap.fromJson({
  tenants: [
    {
      id: "uni",
      name: "University",
      callers: ["agent-helpdesk"],
      support: [{ system: "freshservice", instance: "uni.freshservice.com" }],
      sites: [
        {
          id: "uni-main",
          name: "Main",
          cores: [
            { id: "chapel-core", name: "Chapel", assets: ["1042"] },
            { id: "arena-core", name: "Arena", assets: ["1043"], readOnly: true },
          ],
        },
      ],
    },
    {
      id: "acme",
      name: "Acme",
      callers: ["agent-acme"],
      support: [{ system: "generic", instance: "acme" }],
      sites: [{ id: "acme-hq", name: "HQ", cores: [{ id: "acme-core", name: "HQ" }] }],
    },
  ],
});

const tickets: Record<string, TicketContext> = {
  "77": { system: "freshservice", instance: "uni.freshservice.com", ticketId: "77", assetIds: ["1042"] },
  "78": { system: "freshservice", instance: "uni.freshservice.com", ticketId: "78" },
};
const provider: TicketContextProvider = { getTicketContext: async (_c, id) => tickets[id] };

function setup(executorResult: unknown = { ok: true }) {
  const calls: EdgeRequest[] = [];
  const audit: AuditRecord[] = [];
  const gateway = new ActionGateway({
    catalog: new ActionCatalog(DEFAULT_ACTIONS),
    tenants,
    tickets: provider,
    executor: {
      execute: async (req) => {
        calls.push(req);
        return executorResult;
      },
    },
    audit: (r) => audit.push(r),
  });
  return { gateway, calls, audit };
}

describe("ActionCatalog", () => {
  it("rejects bad names, duplicates and reserved arguments", () => {
    const base = { tier: ActionTier.Read, description: "d", edgeTool: "t", input: {} };
    expect(() => new ActionCatalog([{ ...base, name: "Core Status" }])).toThrow(/invalid action name/);
    expect(() => new ActionCatalog([{ ...base, name: "a.b" }, { ...base, name: "a.b" }])).toThrow(/duplicate/);
    expect(() => new ActionCatalog([{ ...base, name: "a.b", input: { coreId: z.string() } }])).toThrow(/may not declare/);
  });

  it("lists only actions within a tier", () => {
    const catalog = new ActionCatalog(DEFAULT_ACTIONS);
    expect(catalog.list(ActionTier.Read).every((a) => a.tier === ActionTier.Read)).toBe(true);
    expect(catalog.list(ActionTier.Restricted)).toHaveLength(DEFAULT_ACTIONS.length);
    expect(ActionCatalog.toolName("core.status")).toBe("gateway_core_status");
  });
});

describe("ActionGateway.invoke", () => {
  it("runs a Tier 1 read on a Core in scope and audits it", async () => {
    const { gateway, calls, audit } = setup({ engine: "Running" });
    const r = await gateway.invoke("agent-helpdesk", ActionTier.Read, "core.status", { ticketId: "77", coreId: "chapel-core" });
    expect(r).toEqual({ status: "ok", action: "core.status", tenantId: "uni", coreId: "chapel-core", result: { engine: "Running" } });
    expect(calls).toEqual([
      { requestId: expect.any(String), siteId: "uni-main", coreId: "chapel-core", tool: "qsys_status", args: { coreId: "chapel-core" } },
    ]);
    expect(audit).toEqual([
      expect.objectContaining({ type: "action", caller: "agent-helpdesk", ticketId: "77", organizationId: "uni", coreId: "chapel-core", result: "ok" }),
    ]);
  });

  it("always applies fixed arguments and refuses undeclared ones", async () => {
    const { gateway, calls } = setup();
    await gateway.invoke("agent-helpdesk", ActionTier.Read, "room.readiness", { ticketId: "77", coreId: "chapel-core", args: { nameFilter: "Chapel" } });
    expect(calls[0]!.args).toEqual({ nameFilter: "Chapel", autoHeal: false, allowUnmute: false, coreId: "chapel-core" });

    const sneaky = await gateway.invoke("agent-helpdesk", ActionTier.Read, "room.readiness", {
      ticketId: "77",
      coreId: "chapel-core",
      args: { autoHeal: true },
    });
    expect(sneaky).toMatchObject({ status: "rejected", reason: "invalid_arguments" });
    expect(calls).toHaveLength(1);
  });

  it("rejects a Core outside the ticket's scope, including another tenant's, and records what was asked", async () => {
    const { gateway, calls, audit } = setup();
    const otherRoom = await gateway.invoke("agent-helpdesk", ActionTier.Read, "core.status", { ticketId: "77", coreId: "arena-core" });
    expect(otherRoom).toMatchObject({ status: "rejected", reason: "core_out_of_scope" });
    const otherTenant = await gateway.invoke("agent-helpdesk", ActionTier.Read, "core.status", { ticketId: "78", coreId: "acme-core" });
    expect(otherTenant).toMatchObject({ status: "rejected", reason: "core_out_of_scope" });
    expect(calls).toHaveLength(0);
    expect(audit.at(-1)).toMatchObject({ result: "rejected", detail: "core_out_of_scope", coreId: "acme-core", organizationId: "uni" });
  });

  it("rejects unknown tickets, unknown actions and callers not allowed for the tenant", async () => {
    const { gateway } = setup();
    expect(await gateway.invoke("agent-helpdesk", ActionTier.Read, "core.status", { ticketId: "999", coreId: "chapel-core" })).toMatchObject({
      reason: "unknown_ticket",
    });
    expect(await gateway.invoke("agent-helpdesk", ActionTier.Restricted, "core.reboot", { ticketId: "77", coreId: "chapel-core" })).toMatchObject({
      reason: "unknown_action",
    });
    expect(await gateway.invoke("agent-acme", ActionTier.Read, "core.status", { ticketId: "77", coreId: "chapel-core" })).toMatchObject({
      reason: "caller_not_allowed",
    });
  });

  it("refuses actions above the caller's tier", async () => {
    const { gateway } = setup();
    const r = await gateway.invoke("agent-helpdesk", ActionTier.Read, "control.set", {
      ticketId: "77",
      coreId: "chapel-core",
      args: { name: "Chapel.gain", value: -6 },
    });
    expect(r).toMatchObject({ status: "rejected", reason: "tier_not_allowed" });
  });

  it("holds writes for approval, never runs them, and audits them as pending", async () => {
    const { gateway, calls, audit } = setup();
    const r = await gateway.invoke("agent-helpdesk", ActionTier.AllowlistedWrite, "control.set", {
      ticketId: "77",
      coreId: "chapel-core",
      args: { name: "Chapel.gain", value: -6 },
    });
    expect(r).toMatchObject({ status: "approval_required", tier: ActionTier.AllowlistedWrite, coreId: "chapel-core" });
    expect(calls).toHaveLength(0);
    expect(audit.at(-1)).toMatchObject({ result: "pending", control: "Chapel.gain", newValue: -6 });
  });

  it("refuses writes on a read-only Core outright", async () => {
    const { gateway, calls } = setup();
    const r = await gateway.invoke("agent-helpdesk", ActionTier.Restricted, "snapshot.load", {
      ticketId: "78",
      coreId: "arena-core",
      args: { name: "Arena Snapshots", bank: 1 },
    });
    expect(r).toMatchObject({ status: "rejected", reason: "read_only" });
    expect(calls).toHaveLength(0);
  });

  it("reports a missing edge as an error, not a success", async () => {
    const audit: AuditRecord[] = [];
    const gateway = new ActionGateway({
      catalog: new ActionCatalog(DEFAULT_ACTIONS),
      tenants,
      tickets: provider,
      executor: notConnectedExecutor,
      audit: (r) => audit.push(r),
    });
    const r = await gateway.invoke("agent-helpdesk", ActionTier.Read, "core.status", { ticketId: "77", coreId: "chapel-core" });
    expect(r).toMatchObject({ status: "error", reason: "edge_not_connected" });
    expect(audit.at(-1)).toMatchObject({ result: "error", detail: "edge_not_connected" });
  });
});
