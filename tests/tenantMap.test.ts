import { describe, expect, it } from "vitest";
import { TenantMap, type TicketContext } from "../src/tenancy/tenantMap.js";

const data = {
  tenants: [
    {
      id: "uni",
      name: "University",
      callers: ["agent-helpdesk"],
      support: [{ system: "freshservice", instance: "Uni.Freshservice.com" }],
      sites: [
        {
          id: "uni-main",
          name: "Main campus",
          cores: [
            { id: "chapel-core", name: "Chapel", assets: ["1042"], departments: ["ministries"] },
            { id: "arena-core", name: "Arena", assets: ["1043"], departments: ["athletics"], readOnly: true },
          ],
        },
      ],
    },
    {
      id: "acme",
      name: "Acme Corp",
      callers: ["agent-helpdesk", "agent-acme"],
      support: [{ system: "generic", instance: "acme-portal" }],
      readOnly: true,
      sites: [{ id: "acme-hq", name: "HQ", cores: [{ id: "acme-core", name: "HQ Core" }] }],
    },
  ],
};
const map = TenantMap.fromJson(data);
const ticket = (over: Partial<TicketContext> = {}): TicketContext => ({
  system: "freshservice",
  instance: "uni.freshservice.com",
  ticketId: "77",
  ...over,
});

describe("TenantMap validation", () => {
  it("rejects duplicate ids, shared helpdesks and shared assets", () => {
    const clone = () => JSON.parse(JSON.stringify(data));
    const dupTenant = clone();
    dupTenant.tenants[1].id = "uni";
    expect(() => TenantMap.fromJson(dupTenant)).toThrow(/duplicate tenant id/);

    const dupCore = clone();
    dupCore.tenants[1].sites[0].cores[0].id = "chapel-core";
    expect(() => TenantMap.fromJson(dupCore)).toThrow(/duplicate Core id/);

    const sharedHelpdesk = clone();
    sharedHelpdesk.tenants[1].support = [{ system: "freshservice", instance: "UNI.freshservice.com " }];
    expect(() => TenantMap.fromJson(sharedHelpdesk)).toThrow(/claimed by more than one tenant/);

    const sharedAsset = clone();
    sharedAsset.tenants[0].sites[0].cores[1].assets = ["1042"];
    expect(() => TenantMap.fromJson(sharedAsset)).toThrow(/an asset maps to one Core/);
  });

  it("requires callers, sites and Cores", () => {
    expect(() => TenantMap.fromJson({ tenants: [] })).toThrow(/at least one tenant/);
    const noCallers = JSON.parse(JSON.stringify(data));
    noCallers.tenants[0].callers = [];
    expect(() => TenantMap.fromJson(noCallers)).toThrow(/caller/);
  });

  it("refuses callers missing from the credentials file", () => {
    expect(() => map.assertCallersKnown(["agent-helpdesk", "agent-acme"])).not.toThrow();
    expect(() => map.assertCallersKnown(["agent-helpdesk"])).toThrow(/agent-acme/);
  });

  it("refuses edge credentials for unknown sites", () => {
    expect(() => map.assertEdgeSitesKnown(["uni-main", "acme-hq"])).not.toThrow();
    expect(() => map.assertEdgeSitesKnown(["uni-main", "ghost-site"])).toThrow(/ghost-site/);
  });
});

describe("resolveTicketScope", () => {
  it("narrows to the Core linked to a ticket asset", () => {
    const r = map.resolveTicketScope("agent-helpdesk", ticket({ assetIds: ["1042"] }));
    expect(r).toEqual({
      ok: true,
      value: {
        tenantId: "uni",
        ticketId: "77",
        source: "asset",
        cores: [{ coreId: "chapel-core", name: "Chapel", siteId: "uni-main", readOnly: false }],
      },
    });
  });

  it("falls back to department, then to every Core of the tenant", () => {
    const dept = map.resolveTicketScope("agent-helpdesk", ticket({ departmentId: "athletics" }));
    expect(dept.ok && dept.value.source).toBe("department");
    expect(dept.ok && dept.value.cores.map((c) => c.coreId)).toEqual(["arena-core"]);

    const all = map.resolveTicketScope("agent-helpdesk", ticket({ assetIds: ["9999"], departmentId: "library" }));
    expect(all.ok && all.value.source).toBe("tenant");
    expect(all.ok && all.value.cores.map((c) => c.coreId)).toEqual(["chapel-core", "arena-core"]);
  });

  it("matches the helpdesk instance case-insensitively", () => {
    expect(map.resolveTicketScope("agent-helpdesk", ticket({ instance: " UNI.FRESHSERVICE.COM " })).ok).toBe(true);
  });

  it("rejects unknown helpdesks and callers not allowed for the tenant", () => {
    expect(map.resolveTicketScope("agent-helpdesk", ticket({ instance: "other.freshservice.com" }))).toEqual({
      ok: false,
      reason: "unknown_tenant",
    });
    expect(map.resolveTicketScope("agent-helpdesk", ticket({ system: "generic" }))).toEqual({ ok: false, reason: "unknown_tenant" });
    expect(map.resolveTicketScope("agent-acme", ticket())).toEqual({ ok: false, reason: "caller_not_allowed" });
  });

  it("carries read-only switches from the tenant and Core", () => {
    const uni = map.resolveTicketScope("agent-helpdesk", ticket());
    expect(uni.ok && uni.value.cores.find((c) => c.coreId === "arena-core")!.readOnly).toBe(true);
    const acme = map.resolveTicketScope("agent-acme", { system: "generic", instance: "acme-portal", ticketId: "1" });
    expect(acme.ok && acme.value.cores[0]!.readOnly).toBe(true);
    const global = TenantMap.fromJson({ ...data, readOnly: true }).resolveTicketScope("agent-helpdesk", ticket());
    expect(global.ok && global.value.cores.every((c) => c.readOnly)).toBe(true);
  });
});

describe("authorizeCore (cross-tenant gate)", () => {
  it("allows a Core in scope and rejects any other, including another tenant's", () => {
    const r = map.resolveTicketScope("agent-helpdesk", ticket({ assetIds: ["1042"] }));
    if (!r.ok) throw new Error("expected scope");
    expect(map.authorizeCore(r.value, "chapel-core").ok).toBe(true);
    expect(map.authorizeCore(r.value, "arena-core")).toEqual({ ok: false, reason: "core_out_of_scope" });
    expect(map.authorizeCore(r.value, "acme-core")).toEqual({ ok: false, reason: "core_out_of_scope" });
  });

  it("lets tenants share a helpdesk only when each lists its own accounts", () => {
    const share = (a: object, b: object) => () =>
      TenantMap.fromJson({
        tenants: [a, b].map((support, i) => ({
          id: `t${i}`,
          name: "T",
          callers: ["agent"],
          support: [{ system: "zohodesk", instance: "desk.zoho.com/1", ...support }],
          sites: [{ id: `s${i}`, name: "S", cores: [{ id: `c${i}`, name: "C" }] }],
        })),
      });
    expect(share({ accounts: ["1"] }, { accounts: ["2"] })).not.toThrow();
    expect(share({ accounts: ["1"] }, { accounts: ["1"] })).toThrow(/listed twice/);
    expect(share({ accounts: ["1"] }, {})).toThrow(/more than one tenant/);
    expect(share({}, { accounts: ["1"] })).toThrow(/more than one tenant/);
  });
});
