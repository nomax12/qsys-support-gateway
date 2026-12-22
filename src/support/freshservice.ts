import { z } from "zod";
import { defineProvider, HISTORY_LIMIT, SupportToolError, type SupportConnector, type Ticket, type TicketMessage } from "./connector.js";
import { escapeHtml, id, optionalId, optionalText, text } from "./fields.js";
import { SupportHttp } from "./http.js";
import { envName } from "./settings.js";

/**
 * Freshservice API v2, from https://api.freshservice.com (read 2026-12-22). Every Freshservice
 * field name lives in this file. See docs/freshservice.md.
 */

const TicketResponse = z.object({
  ticket: z.object({
    id,
    subject: text,
    description_text: text,
    category: optionalText,
    sub_category: optionalText,
    department_id: optionalId,
    workspace_id: optionalId,
    created_at: optionalText,
    deleted: z.boolean().nullish(),
    spam: z.boolean().nullish(),
    attachments: z.array(z.object({ name: text })).nullish(),
    assets: z.array(z.object({ display_id: id, name: text })).nullish(),
  }),
});

const ConversationsResponse = z.object({
  conversations: z.array(z.object({ body_text: text, incoming: z.boolean().nullish(), private: z.boolean().nullish(), created_at: optionalText })),
  meta: z.object({ count: z.number() }).nullish(),
});

export class FreshserviceConnector implements SupportConnector {
  readonly system = "freshservice";
  private readonly http: SupportHttp;

  constructor(readonly instance: string, apiKey: string, baseUrl = `https://${instance}`) {
    const headers = { Authorization: `Basic ${Buffer.from(`${apiKey}:X`).toString("base64")}` };
    this.http = new SupportHttp("Freshservice", `${baseUrl}/api/v2`, async () => headers);
  }

  /** `123`, `INC-123`, `#SR-45`. The API takes the number alone. */
  parseTicketId(value: string): string | undefined {
    return /^#?(?:[A-Za-z]{2,5}-)?([1-9]\d{0,15})$/.exec(value)?.[1];
  }

  async getTicket(ticketId: string): Promise<Ticket | undefined> {
    const t = (await this.http.get(`/tickets/${ticketId}?include=assets`, TicketResponse))?.ticket;
    if (!t || t.deleted || t.spam) return undefined;
    const assets = t.assets ?? [];
    return {
      context: {
        system: this.system,
        instance: this.instance,
        ticketId: t.id,
        assetIds: assets.map((a) => a.display_id),
        departmentId: t.department_id,
        accountId: t.workspace_id,
      },
      subject: t.subject,
      description: t.description_text,
      category: t.category,
      subCategory: t.sub_category,
      createdAt: t.created_at,
      assetNames: assets.map((a) => a.name),
      attachmentNames: (t.attachments ?? []).map((a) => a.name),
    };
  }

  async getHistory(ticket: Ticket): Promise<{ messages: TicketMessage[]; truncated: boolean }> {
    // Freshservice returns the newest first, so one page is the end of the conversation.
    const query = `per_page=${HISTORY_LIMIT}&order_by=created_at&order_type=desc`;
    const body = await this.http.get(`/tickets/${ticket.context.ticketId}/conversations?${query}`, ConversationsResponse);
    const newest = body?.conversations ?? [];
    const messages = newest
      .map((c): TicketMessage => ({ from: c.incoming ? "requester" : "support", internal: c.private ?? false, text: c.body_text, createdAt: c.created_at }))
      .reverse();
    return { messages, truncated: body?.meta ? body.meta.count > newest.length : newest.length === HISTORY_LIMIT };
  }

  async addInternalNote(ticket: Ticket, note: string): Promise<void> {
    const done = await this.http.send("POST", `/tickets/${ticket.context.ticketId}/notes`, z.unknown(), { body: escapeHtml(note), private: true });
    if (done === undefined) throw new SupportToolError("Freshservice has no such ticket");
  }
}

export const freshservice = defineProvider({
  system: "freshservice",
  instance: { pattern: /^[a-z0-9][a-z0-9-]*\.freshservice\.com$/, example: "<name>.freshservice.com" },
  settings: { apiKeyEnv: envName },
  create: ({ instance, settings, secret, testUrl }) => new FreshserviceConnector(instance, secret(settings.apiKeyEnv), testUrl),
});
