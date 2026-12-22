import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ActionTier, type GatewayAuditEntry } from "../contract.js";
import type { AuditRecord } from "../audit/auditLog.js";
import type { CoreInScope, ScopeFailure, TenantMap, TicketContext, TicketScope } from "../tenancy/tenantMap.js";
import { ActionCatalog, type CatalogAction } from "./catalog.js";

/**
 * Fetches what the support tool knows about a ticket. The Freshservice connector (G1.2)
 * implements this from the helpdesk API; nothing here comes from the agent.
 */
export interface TicketContextProvider {
  getTicketContext(callerId: string, ticketId: string): Promise<TicketContext | undefined>;
}

/** Runs a Q-SYS-MCP tool at a site. `EdgeLink` implements this over the site's WebSocket. */
export interface EdgeExecutor {
  execute(request: EdgeRequest): Promise<unknown>;
  /** Whether a Core can be reached right now, and what its edge last said about it. */
  status?(siteId: string, coreId: string): CoreLinkStatus;
}

export type CoreLinkStatus =
  | { edge: "not_connected" }
  | { edge: "connected"; core: "online" | "fault" | "offline" | "unknown" };

export interface EdgeRequest {
  requestId: string;
  siteId: string;
  coreId: string;
  tool: string;
  args: Record<string, unknown>;
}

export class EdgeNotConnectedError extends Error {
  override name = "EdgeNotConnectedError";
}

/** For a gateway without an edge link: every Tier 1 read fails with a clear reason. */
export const notConnectedExecutor: EdgeExecutor = {
  async execute(request) {
    throw new EdgeNotConnectedError(`no edge is connected for site "${request.siteId}"`);
  },
};

/** Used until a support-tool connector exists: no ticket can be resolved. */
export const noTicketProvider: TicketContextProvider = {
  async getTicketContext() {
    return undefined;
  },
};

export type RejectReason =
  | "unknown_action"
  | "tier_not_allowed"
  | "invalid_arguments"
  | "unknown_ticket"
  | ScopeFailure
  | "read_only";

export type InvokeResult =
  | { status: "ok"; action: string; tenantId: string; coreId: string; result: unknown }
  | { status: "approval_required"; action: string; tier: ActionTier; tenantId: string; coreId: string; message: string }
  | { status: "rejected"; action: string; reason: RejectReason; message: string }
  | { status: "error"; action: string; reason: "edge_not_connected" | "edge_error"; message: string };

export interface InvokeRequest {
  ticketId: string;
  coreId: string;
  args?: Record<string, unknown>;
}

export interface ActionGatewayOptions {
  catalog: ActionCatalog;
  tenants: TenantMap;
  tickets: TicketContextProvider;
  executor: EdgeExecutor;
  audit?: (record: AuditRecord) => void;
}

/**
 * Applies every check between an agent's request and a Core, in a fixed order:
 * action exists → caller's tier allows it → arguments are exactly the declared ones →
 * the ticket is known to the support tool → the Core is in that ticket's scope →
 * reads run; writes wait for approval (G3) and are refused outright on read-only Cores.
 * Every request, allowed or not, is audited.
 */
export class ActionGateway {
  constructor(private readonly options: ActionGatewayOptions) {}

  get catalog(): ActionCatalog {
    return this.options.catalog;
  }

  /** The Cores a caller may reach for a ticket, or why none. */
  async ticketScope(
    callerId: string,
    ticketId: string,
  ): Promise<{ ok: true; value: TicketScope } | { ok: false; reason: "unknown_ticket" | ScopeFailure }> {
    const ticket = await this.options.tickets.getTicketContext(callerId, ticketId);
    if (!ticket) return { ok: false, reason: "unknown_ticket" };
    return this.options.tenants.resolveTicketScope(callerId, ticket);
  }

  linkStatus(core: CoreInScope): CoreLinkStatus | undefined {
    return this.options.executor.status?.(core.siteId, core.coreId);
  }

  async invoke(callerId: string, callerMaxTier: ActionTier, actionName: string, request: InvokeRequest): Promise<InvokeResult> {
    const action = this.options.catalog.get(actionName);
    if (!action) {
      return this.reject(callerId, actionName, ActionTier.Restricted, request, "unknown_action", `no action "${actionName}" in the catalog`);
    }
    if (action.tier > callerMaxTier) {
      return this.reject(callerId, action.name, action.tier, request, "tier_not_allowed", `caller is limited to Tier ${callerMaxTier}`);
    }

    const parsed = z.object(action.input).strict().safeParse(request.args ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(args)"}: ${i.message}`).join("; ");
      return this.reject(callerId, action.name, action.tier, request, "invalid_arguments", detail);
    }

    const scope = await this.ticketScope(callerId, request.ticketId);
    if (!scope.ok) {
      return this.reject(callerId, action.name, action.tier, request, scope.reason, scopeMessage(scope.reason));
    }
    const core = this.options.tenants.authorizeCore(scope.value, request.coreId);
    if (!core.ok) {
      return this.reject(callerId, action.name, action.tier, request, core.reason, scopeMessage(core.reason), scope.value.tenantId);
    }

    const args: Record<string, unknown> = { ...parsed.data, ...action.fixedArgs, coreId: core.value.coreId };
    const base = this.entry(callerId, action, request, scope.value.tenantId, core.value, args);

    if (action.tier >= ActionTier.AllowlistedWrite) {
      if (core.value.readOnly) {
        this.record({ ...base, result: "rejected", detail: "read_only" });
        return { status: "rejected", action: action.name, reason: "read_only", message: `Core "${core.value.coreId}" is read-only` };
      }
      this.record({ ...base, result: "pending", detail: "approval_required" });
      return {
        status: "approval_required",
        action: action.name,
        tier: action.tier,
        tenantId: scope.value.tenantId,
        coreId: core.value.coreId,
        message: "Writes are held for a person to approve. The approval queue arrives in G3; nothing was changed.",
      };
    }

    try {
      const result = await this.options.executor.execute({
        requestId: randomUUID(),
        siteId: core.value.siteId,
        coreId: core.value.coreId,
        tool: action.edgeTool,
        args,
      });
      this.record({ ...base, result: "ok" });
      return { status: "ok", action: action.name, tenantId: scope.value.tenantId, coreId: core.value.coreId, result };
    } catch (err) {
      const reason = err instanceof EdgeNotConnectedError ? "edge_not_connected" : "edge_error";
      this.record({ ...base, result: "error", detail: reason });
      return { status: "error", action: action.name, reason, message: (err as Error).message };
    }
  }

  private entry(
    callerId: string,
    action: CatalogAction,
    request: InvokeRequest,
    tenantId: string,
    core: CoreInScope,
    args: Record<string, unknown>,
  ): Omit<GatewayAuditEntry, "result"> {
    return {
      timestamp: new Date().toISOString(),
      caller: callerId,
      ticketId: request.ticketId,
      organizationId: tenantId,
      coreId: core.coreId,
      action: action.name,
      tier: action.tier,
      ...(action.controlArg ? { control: String(args[action.controlArg]) } : {}),
      ...(action.valueArg ? { newValue: args[action.valueArg] } : {}),
    };
  }

  private reject(
    callerId: string,
    actionName: string,
    tier: ActionTier,
    request: InvokeRequest,
    reason: RejectReason,
    message: string,
    tenantId?: string,
  ): InvokeResult {
    this.record({
      timestamp: new Date().toISOString(),
      caller: callerId,
      ticketId: request.ticketId,
      ...(tenantId ? { organizationId: tenantId } : {}),
      // The requested Core is recorded as asked, so a cross-tenant attempt is visible in the log.
      coreId: request.coreId,
      action: actionName,
      tier,
      result: "rejected",
      detail: reason,
    });
    return { status: "rejected", action: actionName, reason, message };
  }

  private record(entry: GatewayAuditEntry): void {
    this.options.audit?.({ type: "action", ...entry });
  }
}

function scopeMessage(reason: "unknown_ticket" | ScopeFailure): string {
  switch (reason) {
    case "unknown_ticket":
      return "the support tool has no such ticket";
    case "unknown_tenant":
      return "the ticket's helpdesk is not mapped to a tenant";
    case "caller_not_allowed":
      return "this caller may not act for the ticket's tenant";
    case "core_out_of_scope":
      return "that Core is not in this ticket's scope";
  }
}
