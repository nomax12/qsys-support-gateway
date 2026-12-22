import { z } from "zod";
import { defineProvider, HISTORY_LIMIT, SupportToolError, type SupportConnector, type Ticket, type TicketMessage } from "./connector.js";
import { text } from "./fields.js";
import { OAuthTokens, SupportHttp } from "./http.js";
import { envName } from "./settings.js";

/**
 * ServiceNow Table API, from the Australia release docs at https://www.servicenow.com/docs
 * (read 2026-12-22). Every ServiceNow field name lives in this file. See docs/servicenow.md.
 *
 * ServiceNow ignores a query condition it doesn't understand and returns rows anyway, so
 * nothing here trusts a query: each row must prove it is the one that was asked for.
 */

/** With `sysparm_display_value=all` each field has a stored and a readable value. */
const field = z
  .union([z.object({ value: text, display_value: text }), z.literal("")])
  .nullish()
  .transform((f) => (f ? { value: f.value, label: f.display_value } : { value: "", label: "" }));

const TicketFields = {
  sys_id: field,
  number: field,
  short_description: field,
  description: field,
  category: field,
  subcategory: field,
  opened_at: field,
  company: field,
  cmdb_ci: field,
  "caller_id.department": field,
  "caller_id.user_name": field,
};
const TicketsResponse = z.object({ result: z.array(z.object(TicketFields)) });

const JOURNAL_FIELDS = ["element", "element_id", "value", "sys_created_on", "sys_created_by"] as const;
const JournalResponse = z.object({
  result: z.array(z.object({ element: text, element_id: text, value: text, sys_created_on: text, sys_created_by: text })),
});

const NoteResponse = z.object({ result: z.object({ work_notes: text }) });

export interface ServiceNowOptions {
  /** `<name>.service-now.com` */
  instance: string;
  clientId: string;
  clientSecret: string;
  /** The table tickets are in. Default: `incident`. */
  table?: string;
  baseUrl?: string;
}

export class ServiceNowConnector implements SupportConnector {
  readonly system = "servicenow";
  readonly instance: string;
  private readonly http: SupportHttp;
  private readonly table: string;

  constructor(options: ServiceNowOptions) {
    this.instance = options.instance;
    this.table = options.table ?? "incident";
    const base = options.baseUrl ?? `https://${options.instance}`;
    const tokens = new OAuthTokens("ServiceNow", `${base}/oauth_token.do`, {
      grant_type: "client_credentials",
      client_id: options.clientId,
      client_secret: options.clientSecret,
    });
    this.http = new SupportHttp("ServiceNow", `${base}/api/now/table`, async (fresh) => ({ Authorization: `Bearer ${await tokens.get(fresh)}` }), true);
  }

  /** `INC0010023`. Letters and digits only, so it can't add conditions to a query. */
  parseTicketId(value: string): string | undefined {
    return /^#?([A-Za-z]{2,10}\d{3,15})$/.exec(value)?.[1]?.toUpperCase();
  }

  async getTicket(ticketId: string): Promise<Ticket | undefined> {
    const query = new URLSearchParams({
      sysparm_query: `number=${ticketId}`,
      sysparm_fields: Object.keys(TicketFields).join(","),
      sysparm_display_value: "all",
      sysparm_exclude_reference_link: "true",
      sysparm_limit: "2",
    });
    const rows = (await this.http.get(`/${this.table}?${query}`, TicketsResponse))?.result ?? [];
    const hits = rows.filter((row) => row.number.value === ticketId);
    // ServiceNow doesn't force numbers to be unique, and picking one could pick another client's.
    if (hits.length > 1) throw new SupportToolError(`ServiceNow has more than one ticket numbered ${ticketId}`);
    const t = hits[0];
    if (!t) return undefined;
    // This goes into queries and paths, where `^` or `/` would change their meaning.
    if (!/^\w{1,32}$/.test(t.sys_id.value)) throw new SupportToolError("ServiceNow's answer has an unexpected record ID");
    return {
      context: {
        system: this.system,
        instance: this.instance,
        ticketId,
        assetIds: t.cmdb_ci.value ? [t.cmdb_ci.value] : [],
        departmentId: t["caller_id.department"].value || undefined,
        accountId: t.company.value || undefined,
      },
      recordId: t.sys_id.value,
      requesterId: t["caller_id.user_name"].value || undefined,
      subject: t.short_description.value,
      description: t.description.value,
      category: t.category.label || undefined,
      subCategory: t.subcategory.label || undefined,
      createdAt: utc(t.opened_at.value),
      assetNames: t.cmdb_ci.label ? [t.cmdb_ci.label] : [],
    };
  }

  async getHistory(ticket: Ticket): Promise<{ messages: TicketMessage[]; truncated: boolean }> {
    const query = new URLSearchParams({
      sysparm_query: `element_id=${ticket.recordId}^elementINcomments,work_notes^ORDERBYDESCsys_created_on`,
      sysparm_fields: JOURNAL_FIELDS.join(","),
      sysparm_limit: String(HISTORY_LIMIT + 1),
    });
    const rows = (await this.http.get(`/sys_journal_field?${query}`, JournalResponse))?.result ?? [];
    if (rows.some((row) => row.element_id !== ticket.recordId)) {
      throw new SupportToolError("ServiceNow returned another ticket's messages, so none are shown");
    }
    const messages = rows
      .filter((row) => row.element === "comments" || row.element === "work_notes")
      .slice(0, HISTORY_LIMIT)
      .map((row): TicketMessage => ({
        from: ticket.requesterId !== undefined && row.sys_created_by === ticket.requesterId ? "requester" : "support",
        internal: row.element === "work_notes",
        text: row.value,
        createdAt: utc(row.sys_created_on),
      }))
      .reverse();
    return { messages, truncated: rows.length > HISTORY_LIMIT };
  }

  /** Work notes are internal. `comments`, which the requester sees, is never written. */
  async addInternalNote(ticket: Ticket, note: string): Promise<void> {
    // ServiceNow renders what is between [code] tags as HTML.
    const work_notes = note.replace(/\[(\/?)code\]/gi, "($1code)");
    const query = "sysparm_fields=work_notes&sysparm_display_value=true";
    const done = await this.http.send("PATCH", `/${this.table}/${ticket.recordId}?${query}`, NoteResponse, { work_notes });
    if (done === undefined) throw new SupportToolError("ServiceNow has no such ticket");
    // A field the account may not write is dropped without an error.
    if (!squash(done.result.work_notes).includes(squash(work_notes))) {
      throw new SupportToolError("ServiceNow didn't show the note after saving it; check the ticket before adding it again");
    }
  }
}

/** Stored times are UTC, written `2026-12-22 14:05:00`. */
function utc(value: string): string | undefined {
  return value ? `${value.replace(" ", "T")}Z` : undefined;
}

function squash(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export const serviceNow = defineProvider({
  system: "servicenow",
  instance: { pattern: /^[a-z0-9][a-z0-9-]*\.service-now\.com$/, example: "<name>.service-now.com" },
  settings: {
    clientId: z.string().min(1),
    clientSecretEnv: envName,
    table: z.string().regex(/^[a-z][a-z0-9_]*$/, "a table name, such as incident").optional(),
  },
  create: ({ instance, settings, secret, testUrl }) =>
    new ServiceNowConnector({ instance, clientId: settings.clientId, clientSecret: secret(settings.clientSecretEnv), table: settings.table, baseUrl: testUrl }),
});
