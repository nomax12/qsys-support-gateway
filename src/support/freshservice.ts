import { z } from "zod";
import { SupportToolError, type SupportConnector, type Ticket, type TicketMessage } from "./connector.js";

/**
 * Freshservice API v2, from https://api.freshservice.com (read 2026-12-22). Every Freshservice
 * field name lives in this file. See docs/freshservice.md.
 */

const id = z.union([z.number(), z.string()]).transform(String);
const text = z.string().nullish().transform((s) => s ?? "");
const optionalText = z.string().nullish().transform((s) => s || undefined);
const attachments = z.array(z.object({ name: text })).nullish().transform((a) => a ?? []);

const TicketResponse = z.object({
  ticket: z.object({
    id,
    subject: text,
    description_text: text,
    category: optionalText,
    sub_category: optionalText,
    department_id: id.nullish(),
    workspace_id: z.number().nullish(),
    created_at: optionalText,
    deleted: z.boolean().nullish(),
    spam: z.boolean().nullish(),
    attachments,
    assets: z.array(z.object({ display_id: id, name: text })).nullish().transform((a) => a ?? []),
  }),
});

const ConversationsResponse = z.object({
  conversations: z.array(z.object({ body_text: text, incoming: z.boolean().nullish(), private: z.boolean().nullish(), created_at: optionalText })),
  meta: z.object({ count: z.number() }).nullish(),
});

const HISTORY_LIMIT = 30;
const TIMEOUT_MS = 10_000;
/** One diagnosis makes several gateway calls. This keeps them to one ticket fetch. */
const CACHE_MS = 30_000;

export interface FreshserviceOptions {
  /** `<name>.freshservice.com` */
  instance: string;
  apiKey: string;
  /** Only tickets in these workspaces exist as far as the gateway is concerned. Default: all. */
  workspaceIds?: readonly number[];
  /** Test server to use instead of `https://<instance>`. */
  baseUrl?: string;
}

export class FreshserviceConnector implements SupportConnector {
  readonly system = "freshservice";
  readonly instance: string;
  private readonly base: string;
  private readonly authorization: string;
  private readonly cache = new Map<string, { until: number; ticket: Promise<Ticket | undefined> }>();

  constructor(private readonly options: FreshserviceOptions) {
    this.instance = options.instance;
    this.base = options.baseUrl ?? `https://${options.instance}`;
    this.authorization = `Basic ${Buffer.from(`${options.apiKey}:X`).toString("base64")}`;
  }

  /** `123`, `INC-123`, `#SR-45`. The API takes the number alone. */
  parseTicketId(value: string): string | undefined {
    return /^#?(?:[A-Za-z]{2,5}-)?([1-9]\d{0,15})$/.exec(value.trim())?.[1];
  }

  getTicket(ticketId: string): Promise<Ticket | undefined> {
    const now = Date.now();
    for (const [key, entry] of this.cache) if (entry.until <= now) this.cache.delete(key);
    const cached = this.cache.get(ticketId);
    if (cached) return cached.ticket;
    const ticket = this.fetchTicket(ticketId);
    this.cache.set(ticketId, { until: now + CACHE_MS, ticket });
    ticket.catch(() => this.cache.delete(ticketId));
    return ticket;
  }

  async getHistory(ticketId: string): Promise<{ messages: TicketMessage[]; truncated: boolean }> {
    // Freshservice returns the newest first, so one page is the end of the conversation.
    const query = `per_page=${HISTORY_LIMIT}&order_by=created_at&order_type=desc`;
    const body = await this.request("GET", `/tickets/${ticketId}/conversations?${query}`, ConversationsResponse);
    const newest = body?.conversations ?? [];
    const messages = newest
      .map((c): TicketMessage => ({ from: c.incoming ? "requester" : "support", internal: c.private ?? false, text: c.body_text, createdAt: c.created_at }))
      .reverse();
    return { messages, truncated: body?.meta ? body.meta.count > newest.length : newest.length === HISTORY_LIMIT };
  }

  async addInternalNote(ticketId: string, note: string): Promise<void> {
    // Notes are HTML. Escaping keeps text copied from a Core or a ticket from becoming markup.
    const body = note.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r?\n/g, "<br>");
    const done = await this.request("POST", `/tickets/${ticketId}/notes`, z.unknown(), { body, private: true });
    if (done === undefined) throw new SupportToolError("Freshservice has no such ticket");
  }

  private async fetchTicket(ticketId: string): Promise<Ticket | undefined> {
    const body = await this.request("GET", `/tickets/${ticketId}?include=assets`, TicketResponse);
    const t = body?.ticket;
    if (!t || t.deleted || t.spam) return undefined;
    const allowed = this.options.workspaceIds;
    if (allowed && (t.workspace_id == null || !allowed.includes(t.workspace_id))) return undefined;
    return {
      context: {
        system: this.system,
        instance: this.instance,
        ticketId: t.id,
        assetIds: t.assets.map((a) => a.display_id),
        ...(t.department_id ? { departmentId: t.department_id } : {}),
      },
      subject: t.subject,
      description: t.description_text,
      category: t.category,
      subCategory: t.sub_category,
      createdAt: t.created_at,
      assetNames: t.assets.map((a) => a.name),
      attachmentNames: t.attachments.map((a) => a.name),
    };
  }

  /** Undefined means 404. Nothing is retried: a note that timed out may still have been added. */
  private async request<T extends z.ZodTypeAny>(method: "GET" | "POST", path: string, schema: T, payload?: unknown): Promise<z.output<T> | undefined> {
    let response: Response;
    let data: unknown;
    try {
      response = await fetch(`${this.base}/api/v2${path}`, {
        method,
        headers: { Authorization: this.authorization, Accept: "application/json", ...(payload ? { "Content-Type": "application/json" } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
        // A redirect could carry the API key to another host.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) data = await response.json();
      else await response.body?.cancel();
    } catch {
      throw new SupportToolError("Freshservice could not be reached or gave an unreadable answer");
    }
    if (response.status === 404) return undefined;
    if (response.status === 401 || response.status === 403) throw new SupportToolError("Freshservice refused the gateway's API key for this request");
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after"));
      throw new SupportToolError(`Freshservice's rate limit is reached${wait > 0 ? `; try again in ${wait} s` : ""}`);
    }
    if (!response.ok) throw new SupportToolError(`Freshservice answered HTTP ${response.status}`);
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new SupportToolError(`Freshservice's answer has an unexpected shape at ${parsed.error.issues[0]?.path.join(".") || "(root)"}`);
    }
    return parsed.data;
  }
}
