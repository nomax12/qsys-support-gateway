/**
 * Shared contract types for the support gateway.
 *
 * These mirror the permission model in docs/SUPPORT_ROADMAP.md.
 */

/** Permission tiers. The gateway assigns them; a prompt can never raise one. */
export enum ActionTier {
  /** Status, inventory, component and control reads. No approval. */
  Read = 1,
  /** Named controls on the site's allowlist, within set value ranges. */
  AllowlistedWrite = 2,
  /** Any other write, trigger or interface change. A person approves every time. */
  Restricted = 3,
}

/** A gateway action as declared in the action catalog (ROADMAP G0.3). */
export interface ActionDeclaration {
  name: string;
  tier: ActionTier;
  description: string;
}

/**
 * Tier for an action name. Anything not declared in the catalog is treated as
 * Tier 3, so a new or misspelled action can never run without approval.
 */
export function tierFor(
  action: string,
  catalog: ReadonlyMap<string, ActionDeclaration>,
): ActionTier {
  return catalog.get(action)?.tier ?? ActionTier.Restricted;
}

/** One audit entry per gateway call (ROADMAP G0.4). */
export interface GatewayAuditEntry {
  timestamp: string;
  caller: string;
  ticketId?: string;
  /** Tenant ID. Absent when a request was refused before its tenant was known. */
  organizationId?: string;
  /** The Core acted on, or the Core the agent asked for when the request was refused. Absent for ticket actions. */
  coreId?: string;
  action: string;
  tier: ActionTier;
  control?: string;
  oldValue?: unknown;
  newValue?: unknown;
  approvedBy?: string;
  result: "ok" | "rejected" | "pending" | "error";
  detail?: string;
}
