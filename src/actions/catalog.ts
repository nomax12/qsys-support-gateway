import { z } from "zod";
import { ActionTier } from "../contract.js";

/**
 * Action catalog (ROADMAP G0.3).
 *
 * The only actions an agent can ask the gateway for. Each one declares its tier, the
 * Q-SYS-MCP tool the site's edge runs, and exactly which arguments the agent may pass.
 * Arguments not declared are refused, and `fixedArgs` are always applied last, so an agent
 * can never switch on a hidden option (for example `autoHeal` on the readiness check).
 */
export interface CatalogAction {
  /** Dotted name, e.g. `core.status`. */
  name: string;
  tier: ActionTier;
  description: string;
  /** Q-SYS-MCP tool the edge runs. */
  edgeTool: string;
  /** Arguments the agent may pass besides `ticketId` and `coreId`. */
  input: z.ZodRawShape;
  /** Arguments the gateway always sets, overriding anything the agent sent. */
  fixedArgs?: Record<string, unknown>;
  /** Argument naming the control, recorded in the audit entry. */
  controlArg?: string;
  /** Argument holding the new value, recorded in the audit entry. */
  valueArg?: string;
}

const ACTION_NAME = /^[a-z]+(\.[a-z][a-z_]*)+$/;

export class ActionCatalog {
  private readonly actions = new Map<string, CatalogAction>();

  constructor(actions: readonly CatalogAction[]) {
    for (const action of actions) {
      if (!ACTION_NAME.test(action.name)) throw new Error(`invalid action name "${action.name}"`);
      if (this.actions.has(action.name)) throw new Error(`duplicate action "${action.name}"`);
      for (const reserved of ["ticketId", "coreId"]) {
        if (reserved in action.input) throw new Error(`action "${action.name}" may not declare "${reserved}"`);
      }
      this.actions.set(action.name, action);
    }
  }

  get(name: string): CatalogAction | undefined {
    return this.actions.get(name);
  }

  /** Actions at or below a tier, in declaration order. */
  list(maxTier: ActionTier): CatalogAction[] {
    return [...this.actions.values()].filter((a) => a.tier <= maxTier);
  }

  /** The MCP tool name for an action: `core.status` → `gateway_core_status`. */
  static toolName(action: string): string {
    return `gateway_${action.replace(/\./g, "_")}`;
  }
}

const nameFilter = z.string().max(200).optional().describe("Optional substring filter for a room, device or subsystem.");

/** The first catalog. Tier 1 reads map one-to-one onto Q-SYS-MCP read tools. */
export const DEFAULT_ACTIONS: readonly CatalogAction[] = [
  {
    name: "core.status",
    tier: ActionTier.Read,
    description: "Core engine status: platform, design name, state and fault code.",
    edgeTool: "qsys_status",
    input: {},
  },
  {
    name: "core.health",
    tier: ActionTier.Read,
    description: "Health of every device and component on the Core, with faults first.",
    edgeTool: "qsys_get_system_health",
    input: { nameFilter },
  },
  {
    name: "core.diagnose",
    tier: ActionTier.Read,
    description: "Q-SYS-aware diagnosis of faults, with likely causes. Read-only: it suggests fixes, it never applies them.",
    edgeTool: "qsys_diagnose_system",
    input: { nameFilter },
  },
  {
    name: "room.readiness",
    tier: ActionTier.Read,
    description: "Readiness check for a room: devices online, mutes, levels. Never heals or recalls snapshots through the gateway.",
    edgeTool: "qsys_room_readiness_check",
    input: { nameFilter },
    fixedArgs: { autoHeal: false, allowUnmute: false },
  },
  {
    name: "component.list",
    tier: ActionTier.Read,
    description: "Named components on the Core.",
    edgeTool: "qsys_list_components",
    input: {
      nameFilter,
      typeFilter: z.string().max(200).optional().describe("Optional substring filter on component type."),
    },
    fixedArgs: { namesOnly: true },
  },
  {
    name: "component.controls",
    tier: ActionTier.Read,
    description: "Controls and current values of one named component.",
    edgeTool: "qsys_get_component_controls",
    input: { componentName: z.string().min(1).max(200).describe("Exact Code Name of the component.") },
  },
  {
    name: "control.get",
    tier: ActionTier.Read,
    description: "Current values of named controls.",
    edgeTool: "qsys_get_control",
    input: { names: z.array(z.string().min(1).max(200)).min(1).max(50).describe("Named Control names.") },
  },
  {
    name: "control.set",
    tier: ActionTier.AllowlistedWrite,
    description: "Set a named control on the site's allowlist, within its value range. Held for approval.",
    edgeTool: "qsys_set_control",
    input: {
      name: z.string().min(1).max(200).describe("Exact name of the Named Control."),
      value: z.union([z.number(), z.string().max(500), z.boolean()]).describe("Target value."),
    },
    controlArg: "name",
    valueArg: "value",
  },
  {
    name: "control.trigger",
    tier: ActionTier.Restricted,
    description: "Fire a trigger or momentary control. A person approves every time.",
    edgeTool: "qsys_trigger_control",
    input: { controlName: z.string().min(1).max(200).describe("Exact trigger control name.") },
    controlArg: "controlName",
  },
  {
    name: "snapshot.load",
    tier: ActionTier.Restricted,
    description: "Recall a snapshot. A person approves every time.",
    edgeTool: "qsys_load_snapshot",
    input: {
      name: z.string().min(1).max(200).describe("Snapshot Controller name."),
      bank: z.number().int().min(1).max(256).describe("Snapshot bank (1-indexed)."),
    },
    controlArg: "name",
    valueArg: "bank",
  },
];
