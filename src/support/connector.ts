import type { SupportSystemName, TicketContext } from "../tenancy/tenantMap.js";

/** A ticket as the gateway uses it. Contact details are left out on purpose (FERPA, docs/freshservice.md). */
export interface Ticket {
  context: TicketContext;
  subject: string;
  description: string;
  category?: string;
  subCategory?: string;
  createdAt?: string;
  assetNames: string[];
  attachmentNames: string[];
}

export interface TicketMessage {
  from: "requester" | "support";
  /** True for internal notes the requester can't see. */
  internal: boolean;
  text: string;
  createdAt?: string;
}

/**
 * One helpdesk instance. Implement this to add a support tool: everything that decides who
 * may see or do what stays in `SupportDesk` and the tenant map.
 */
export interface SupportConnector {
  readonly system: SupportSystemName;
  readonly instance: string;
  /** Turn what a person would type (`INC-123`) into the tool's ID, or undefined if it can't be one. */
  parseTicketId(text: string): string | undefined;
  /** Undefined when the ticket doesn't exist. Throws `SupportToolError` when the tool can't answer. */
  getTicket(id: string): Promise<Ticket | undefined>;
  /** The newest messages, oldest first. */
  getHistory(id: string): Promise<{ messages: TicketMessage[]; truncated: boolean }>;
  /** Add an internal note that is never sent to the requester. `text` is plain text. */
  addInternalNote(id: string, text: string): Promise<void>;
}

/** A failure that is safe to show an agent: never put response bodies or credentials in it. */
export class SupportToolError extends Error {
  override name = "SupportToolError";
}
