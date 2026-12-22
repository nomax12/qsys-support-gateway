import { z } from "zod";
import { defineProvider, HISTORY_LIMIT, SupportToolError, type SupportConnector, type Ticket, type TicketMessage } from "./connector.js";
import { flag, htmlToText, id, optionalId, optionalText, text } from "./fields.js";
import { OAuthTokens, SupportHttp } from "./http.js";
import { envName } from "./settings.js";

/**
 * Zoho Desk API v1, from https://desk.zoho.com/DeskAPIDocument and github.com/zoho/zohodesk-oas
 * (read 2026-12-22). Every Zoho Desk field name lives in this file. See docs/zoho-desk.md.
 */

const SearchResponse = z.object({ data: z.array(z.object({ id, ticketNumber: id })) });

const TicketResponse = z.object({
  id,
  ticketNumber: id,
  subject: text,
  description: text,
  category: optionalText,
  subCategory: optionalText,
  createdTime: optionalText,
  departmentId: optionalId,
  productId: optionalId,
  product: z.object({ productName: optionalText }).nullish(),
  contact: z.object({ account: z.object({ id: optionalId }).nullish() }).nullish(),
  cf: z.record(z.unknown()).nullish(),
  // The docs show some of these as text ("false").
  isSpam: flag,
  isTrashed: flag,
  isDeleted: flag,
});

const ConversationsResponse = z.object({
  data: z.array(
    z.object({
      type: text,
      // Threads: emails, portal posts and replies. The list only carries a summary of each.
      summary: text,
      direction: optionalText,
      visibility: optionalText,
      isDescriptionThread: flag,
      createdTime: optionalText,
      // Comments.
      content: text,
      isPublic: flag,
      commentedTime: optionalText,
      commenter: z.object({ type: optionalText }).nullish(),
    }),
  ),
});

const CONVERSATION_PAGE = 200;

export interface ZohoDeskOptions {
  /** `desk.zoho.com/<orgId>`: the data center and the organization. */
  instance: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** API name of the custom ticket field that holds a Core's asset ID. Without it, the ticket's product is used. */
  assetField?: string;
  baseUrl?: string;
}

export class ZohoDeskConnector implements SupportConnector {
  readonly system = "zohodesk";
  readonly instance: string;
  private readonly http: SupportHttp;

  constructor(private readonly options: ZohoDeskOptions) {
    this.instance = options.instance;
    const [host, orgId] = options.instance.split("/") as [string, string];
    const tokens = new OAuthTokens("Zoho", `${options.baseUrl ?? `https://${host.replace(/^desk\./, "accounts.")}`}/oauth/v2/token`, {
      grant_type: "refresh_token",
      client_id: options.clientId,
      client_secret: options.clientSecret,
      refresh_token: options.refreshToken,
    });
    const auth = async (fresh: boolean) => ({ orgId, Authorization: `Zoho-oauthtoken ${await tokens.get(fresh)}` });
    this.http = new SupportHttp("Zoho Desk", `${options.baseUrl ?? `https://${host}`}/api/v1`, auth, true);
  }

  /** `101` or `#101`, the number people see. */
  parseTicketId(value: string): string | undefined {
    return /^#?([1-9]\d{0,15})$/.exec(value)?.[1];
  }

  async getTicket(ticketId: string): Promise<Ticket | undefined> {
    // The API reads tickets by an internal ID, so look that up from the number first.
    const search = await this.http.get(`/tickets/search?ticketNumber=${ticketId}&limit=2`, SearchResponse);
    const hits = (search?.data ?? []).filter((t) => t.ticketNumber === ticketId);
    if (hits.length > 1) throw new SupportToolError(`Zoho Desk has more than one ticket numbered ${ticketId}`);
    if (!hits[0]) return undefined;
    const t = await this.http.get(`/tickets/${encodeURIComponent(hits[0].id)}?include=contacts,products`, TicketResponse);
    if (!t || t.isSpam || t.isTrashed || t.isDeleted) return undefined;
    const { assetField } = this.options;
    const asset = assetField ? optionalId.safeParse(t.cf?.[assetField]).data : t.productId;
    const productName = t.product?.productName;
    return {
      context: {
        system: this.system,
        instance: this.instance,
        ticketId: t.ticketNumber,
        assetIds: asset ? [asset] : [],
        departmentId: t.departmentId,
        accountId: t.contact?.account?.id,
      },
      recordId: t.id,
      subject: t.subject,
      description: htmlToText(t.description),
      category: t.category,
      subCategory: t.subCategory,
      createdAt: t.createdTime,
      assetNames: productName ? [productName] : [],
    };
  }

  async getHistory(ticket: Ticket): Promise<{ messages: TicketMessage[]; truncated: boolean }> {
    const body = await this.http.get(`/tickets/${encodeURIComponent(ticket.recordId!)}/conversations?limit=${CONVERSATION_PAGE}`, ConversationsResponse);
    const all = body?.data ?? [];
    const messages = all
      // The first thread repeats the ticket's description.
      .filter((c) => !c.isDescriptionThread)
      .map((c): TicketMessage => {
        const comment = c.type === "comment";
        return {
          from: comment ? (c.commenter?.type === "END_USER" ? "requester" : "support") : c.direction === "in" ? "requester" : "support",
          internal: comment ? !c.isPublic : c.visibility !== undefined && c.visibility !== "public",
          text: htmlToText(comment ? c.content : c.summary),
          createdAt: comment ? c.commentedTime : c.createdTime,
        };
      })
      // The docs don't promise an order.
      .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
    return { messages: messages.slice(-HISTORY_LIMIT), truncated: messages.length > HISTORY_LIMIT || all.length >= CONVERSATION_PAGE };
  }

  async addInternalNote(ticket: Ticket, note: string): Promise<void> {
    // `zsu[@user:…]zsu` would notify that agent or team.
    const content = note.replace(/zsu\[/gi, "zsu (");
    const path = `/tickets/${encodeURIComponent(ticket.recordId!)}/comments`;
    const done = await this.http.send("POST", path, z.unknown(), { content, contentType: "plainText", isPublic: false });
    if (done === undefined) throw new SupportToolError("Zoho Desk has no such ticket");
  }
}

export const zohoDesk = defineProvider({
  system: "zohodesk",
  instance: {
    // Credentials only ever go to Zoho's own data centers.
    pattern: /^desk\.(zoho\.(com|eu|in|com\.au|com\.cn|jp|sa|uk|ae|sg)|zohocloud\.ca)\/\d+$/,
    example: "desk.zoho.com/<orgId>",
  },
  settings: {
    clientId: z.string().min(1),
    clientSecretEnv: envName,
    refreshTokenEnv: envName,
    assetField: z.string().regex(/^cf_\w+$/, "a custom field's API name, such as cf_core_asset").optional(),
  },
  create: ({ instance, settings, secret, testUrl }) =>
    new ZohoDeskConnector({
      instance,
      clientId: settings.clientId,
      clientSecret: secret(settings.clientSecretEnv),
      refreshToken: secret(settings.refreshTokenEnv),
      assetField: settings.assetField,
      baseUrl: testUrl,
    }),
});
