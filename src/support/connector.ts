import type { z } from "zod";
import type { SupportSystemName, TicketContext } from "../tenancy/tenantMap.js";

/** A ticket as the gateway uses it. Contact details are left out on purpose (docs/support-tools.md). */
export interface Ticket {
  context: TicketContext;
  /** The tool's own record ID, when it differs from the number people use. */
  recordId?: string;
  /** Who opened the ticket, as the tool names them. Only used to label messages, never shown to an agent. */
  requesterId?: string;
  subject: string;
  description: string;
  category?: string;
  subCategory?: string;
  createdAt?: string;
  assetNames: string[];
  /** Undefined when the connector doesn't look. */
  attachmentNames?: string[];
}

export interface TicketMessage {
  from: "requester" | "support";
  /** True for internal notes the requester can't see. */
  internal: boolean;
  text: string;
  createdAt?: string;
}

/** How many of a ticket's newest messages an agent sees. */
export const HISTORY_LIMIT = 30;

/**
 * One helpdesk instance. A connector only translates: it knows the tool's URLs and field names.
 * Who may see or do what, caching, limits, scrubbing and auditing all live in `SupportDesk`.
 */
export interface SupportConnector {
  readonly system: SupportSystemName;
  readonly instance: string;
  /** Turn what a person would type (`INC-123`) into the tool's ticket number, or undefined if it can't be one. */
  parseTicketId(text: string): string | undefined;
  /** Undefined when the ticket doesn't exist. Throws `SupportToolError` when the tool can't answer. */
  getTicket(id: string): Promise<Ticket | undefined>;
  /** The newest messages, oldest first. */
  getHistory(ticket: Ticket): Promise<{ messages: TicketMessage[]; truncated: boolean }>;
  /** Add an internal note that is never sent to the requester. `text` is plain text. */
  addInternalNote(ticket: Ticket, text: string): Promise<void>;
}

/** A failure that is safe to show an agent: never put response bodies or credentials in it. */
export class SupportToolError extends Error {
  override name = "SupportToolError";
}

/**
 * How to set up one kind of helpdesk from the support file. Adding a tool means writing one of
 * these and listing it in providers.ts.
 */
export interface SupportProvider<S extends SupportSystemName = SupportSystemName, C extends z.ZodRawShape = z.ZodRawShape> {
  system: S;
  /** The addresses this tool's credentials may be sent to. */
  instance: { pattern: RegExp; example: string };
  /** The tool's own settings. A name ending in `Env` names an environment variable that holds a secret. */
  settings: C;
  create(options: { instance: string; settings: z.output<z.ZodObject<C>>; secret(envName: string): string; testUrl?: string }): SupportConnector;
}

export function defineProvider<S extends SupportSystemName, C extends z.ZodRawShape>(provider: SupportProvider<S, C>): SupportProvider<S, C> {
  return provider;
}
