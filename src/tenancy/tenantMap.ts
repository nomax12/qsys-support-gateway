import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Tenant map (ROADMAP G0.2): which Cores a ticket may reach.
 *
 * The gateway resolves a ticket's scope on the server from facts the support tool reports
 * (which helpdesk instance, which assets, which department), never from text the agent
 * supplies. An agent can then act only on a Core inside that scope.
 *
 * Resolution order inside a tenant:
 *   1. Cores linked to an asset on the ticket (most specific).
 *   2. Cores linked to the ticket's department.
 *   3. Every Core of the tenant (the agent must still pick one; writes need approval anyway).
 * A ticket from an instance no tenant claims resolves to nothing.
 */

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/, "letters, digits, '.', '_' and '-' only");
const SupportSystem = z.enum(["freshservice", "generic"]);
const Instance = z
  .string()
  .min(1)
  .transform((s) => s.trim().toLowerCase());

const CoreSchema = z
  .object({
    id: Id,
    name: z.string().min(1),
    /** Asset IDs in this tenant's support tool that stand for this Core (e.g. Freshservice asset display IDs). */
    assets: z.array(z.string().min(1)).default([]),
    /** Department IDs whose tickets may reach this Core. */
    departments: z.array(z.string().min(1)).default([]),
    readOnly: z.boolean().default(false),
  })
  .strict();

const SiteSchema = z
  .object({
    /** Must equal the `siteId` of the site's edge credential. */
    id: Id,
    name: z.string().min(1),
    readOnly: z.boolean().default(false),
    cores: z.array(CoreSchema).min(1, "a site needs at least one Core"),
  })
  .strict();

const TenantSchema = z
  .object({
    id: Id,
    name: z.string().min(1),
    /** Caller IDs (from the credentials file) allowed to act for this tenant. */
    callers: z.array(Id).min(1, "at least one caller must be allowed"),
    /** Helpdesk instances whose tickets belong to this tenant, e.g. `{ system: "freshservice", instance: "example.freshservice.com" }`. */
    support: z.array(z.object({ system: SupportSystem, instance: Instance }).strict()).min(1),
    readOnly: z.boolean().default(false),
    sites: z.array(SiteSchema).min(1, "a tenant needs at least one site"),
  })
  .strict();

const TenantFileSchema = z
  .object({
    /** Global kill switch: no tenant may write while true. */
    readOnly: z.boolean().default(false),
    tenants: z.array(TenantSchema).min(1, "at least one tenant is required"),
  })
  .strict();

type TenantFile = z.infer<typeof TenantFileSchema>;
type Tenant = TenantFile["tenants"][number];

export type SupportSystemName = z.infer<typeof SupportSystem>;

/**
 * What the support-tool connector reports about a ticket. It is fetched by the gateway from
 * the helpdesk API, so it is trusted; nothing in it comes from ticket text.
 */
export interface TicketContext {
  system: SupportSystemName;
  instance: string;
  ticketId: string;
  assetIds?: string[];
  departmentId?: string;
}

export interface CoreInScope {
  coreId: string;
  name: string;
  siteId: string;
  /** True when the global, tenant, site or Core read-only switch is on. */
  readOnly: boolean;
}

export interface TicketScope {
  tenantId: string;
  ticketId: string;
  source: "asset" | "department" | "tenant";
  cores: CoreInScope[];
}

export type ScopeFailure = "unknown_tenant" | "caller_not_allowed" | "core_out_of_scope";
export type ScopeResult<T> = { ok: true; value: T } | { ok: false; reason: ScopeFailure };

export const SCOPE_MESSAGES: Record<"unknown_ticket" | ScopeFailure, string> = {
  unknown_ticket: "the support tool has no such ticket",
  unknown_tenant: "the ticket's helpdesk is not mapped to a tenant",
  caller_not_allowed: "this caller may not act for the ticket's tenant",
  core_out_of_scope: "that Core is not in this ticket's scope",
};

export class TenantMap {
  private readonly byInstance = new Map<string, Tenant>();
  private readonly siteIds = new Set<string>();

  private constructor(private readonly file: TenantFile) {
    const tenantIds = new Set<string>();
    const coreIds = new Set<string>();
    for (const tenant of file.tenants) {
      unique(tenantIds, tenant.id, "tenant id");
      for (const s of tenant.support) {
        const key = instanceKey(s.system, s.instance);
        if (this.byInstance.has(key)) throw new Error(`helpdesk ${s.system}:${s.instance} is claimed by more than one tenant`);
        this.byInstance.set(key, tenant);
      }
      const assets = new Set<string>();
      for (const site of tenant.sites) {
        unique(this.siteIds, site.id, "site id");
        for (const core of site.cores) {
          unique(coreIds, core.id, "Core id");
          for (const asset of core.assets) unique(assets, asset, `asset in tenant "${tenant.id}" (an asset maps to one Core)`);
        }
      }
    }
  }

  static fromJson(data: unknown): TenantMap {
    const parsed = TenantFileSchema.safeParse(data);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`invalid tenant map: ${detail}`);
    }
    return new TenantMap(parsed.data);
  }

  static fromFile(path: string): TenantMap {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      throw new Error(`cannot read tenant map ${path}: ${(err as Error).message}`);
    }
    try {
      return TenantMap.fromJson(JSON.parse(raw));
    } catch (err) {
      throw new Error(`${path}: ${(err as Error).message}`);
    }
  }

  hasSite(siteId: string): boolean {
    return this.siteIds.has(siteId);
  }

  hasSupport(system: SupportSystemName, instance: string): boolean {
    return this.byInstance.has(instanceKey(system, instance));
  }

  /** Whether a caller may act for the tenant that owns a helpdesk. */
  callerServes(callerId: string, system: SupportSystemName, instance: string): boolean {
    return this.byInstance.get(instanceKey(system, instance))?.callers.includes(callerId) ?? false;
  }

  /** Every edge credential must point at a site in this map, or the gateway refuses to start. */
  assertEdgeSitesKnown(edgeSiteIds: Iterable<string>): void {
    const unknown = [...new Set(edgeSiteIds)].filter((id) => !this.siteIds.has(id));
    if (unknown.length > 0) {
      throw new Error(`edge credentials name sites missing from the tenant map: ${unknown.sort().join(", ")}`);
    }
  }

  /** Every caller the map allows must exist in the credentials file, so a typo can't lock a tenant out unnoticed. */
  assertCallersKnown(callerIds: Iterable<string>): void {
    const known = new Set(callerIds);
    const unknown = [...new Set(this.file.tenants.flatMap((t) => t.callers))].filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new Error(`the tenant map allows callers missing from the credentials file: ${unknown.sort().join(", ")}`);
    }
  }

  /** Resolve which Cores a ticket may reach for this caller. */
  resolveTicketScope(callerId: string, ticket: TicketContext): ScopeResult<TicketScope> {
    const tenant = this.byInstance.get(instanceKey(ticket.system, ticket.instance.trim().toLowerCase()));
    if (!tenant) return { ok: false, reason: "unknown_tenant" };
    if (!tenant.callers.includes(callerId)) return { ok: false, reason: "caller_not_allowed" };

    const all = tenant.sites.flatMap((site) =>
      site.cores.map((core) => ({
        core,
        entry: {
          coreId: core.id,
          name: core.name,
          siteId: site.id,
          readOnly: this.file.readOnly || tenant.readOnly || site.readOnly || core.readOnly,
        },
      })),
    );

    const assetIds = new Set(ticket.assetIds ?? []);
    const byAsset = all.filter(({ core }) => core.assets.some((a) => assetIds.has(a)));
    if (byAsset.length > 0) return scope(tenant, ticket, "asset", byAsset);

    if (ticket.departmentId !== undefined) {
      const byDepartment = all.filter(({ core }) => core.departments.includes(ticket.departmentId!));
      if (byDepartment.length > 0) return scope(tenant, ticket, "department", byDepartment);
    }
    return scope(tenant, ticket, "tenant", all);
  }

  /** Check that the Core an agent asks for is inside the ticket's scope. */
  authorizeCore(scope: TicketScope, coreId: string): ScopeResult<CoreInScope> {
    const core = scope.cores.find((c) => c.coreId === coreId);
    return core ? { ok: true, value: core } : { ok: false, reason: "core_out_of_scope" };
  }
}

function scope(
  tenant: Tenant,
  ticket: TicketContext,
  source: TicketScope["source"],
  matches: { entry: CoreInScope }[],
): ScopeResult<TicketScope> {
  return { ok: true, value: { tenantId: tenant.id, ticketId: ticket.ticketId, source, cores: matches.map((m) => m.entry) } };
}

function instanceKey(system: string, instance: string): string {
  return `${system}:${instance}`;
}

function unique(seen: Set<string>, value: string, what: string): void {
  if (seen.has(value)) throw new Error(`duplicate ${what}: "${value}"`);
  seen.add(value);
}
