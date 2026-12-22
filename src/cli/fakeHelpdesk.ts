#!/usr/bin/env node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

/** Stand-ins for the helpdesk APIs the gateway uses, for tests and rehearsals. Data lives in memory. */

/** A ticket in no tool's format. Each fake answers with it in its own tool's shape. */
export interface FakeTicket {
  number: string;
  subject?: string;
  /** HTML in Zoho Desk, plain text elsewhere. */
  description?: string;
  category?: string;
  asset?: { id: string; name: string };
  department?: string;
  account?: string;
  /** In the tool's trash. */
  deleted?: boolean;
  spam?: boolean;
  attachments?: string[];
  messages?: FakeMessage[];
}
export interface FakeMessage {
  from: "requester" | "support";
  internal: boolean;
  text: string;
  /** ISO time. */
  at: string;
}

type Send = (status: number, body: unknown, headers?: Record<string, string>) => void;
interface Request {
  method: string;
  url: URL;
  body: string;
  headers: http.IncomingHttpHeaders;
}

export abstract class FakeHelpdesk {
  readonly tickets = new Map<string, FakeTicket>();
  readonly requests: string[] = [];
  /** Raw bodies of the notes that were posted. */
  readonly posted: string[] = [];
  /** Answer the next API request with this instead. */
  failNext?: { status: number; headers?: Record<string, string>; body?: string };
  private readonly server = http.createServer((req, res) => void this.receive(req, res));

  abstract readonly system: string;
  protected abstract signedIn(headers: http.IncomingHttpHeaders): boolean;
  protected abstract answer(request: Request, send: Send): void;
  /** Handles sign-in requests. */
  protected token(_request: Request, _send: Send): boolean {
    return false;
  }

  add(ticket: FakeTicket): this {
    this.tickets.set(ticket.number, { ...ticket, messages: [...(ticket.messages ?? [])] });
    return this;
  }

  messages(number: string): FakeMessage[] {
    return this.tickets.get(number)!.messages!;
  }

  protected note(ticket: FakeTicket, body: string, text: string, internal: boolean): void {
    this.posted.push(body);
    ticket.messages!.push({ from: "support", internal, text, at: new Date().toISOString() });
  }

  async start(port = 0): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async receive(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request: Request = { method: req.method!, url: new URL(req.url!, "http://fake"), body, headers: req.headers };
    this.requests.push(`${req.method} ${req.url}`);
    const send: Send = (status, data, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(status === 204 ? undefined : typeof data === "string" ? data : JSON.stringify(data));
    };
    if (this.token(request, send)) return;
    const fail = this.failNext;
    if (fail) {
      this.failNext = undefined;
      return send(fail.status, fail.body ?? "{}", fail.headers);
    }
    if (!this.signedIn(req.headers)) return send(401, { message: "not signed in" });
    this.answer(request, send);
  }
}

export class FakeFreshservice extends FakeHelpdesk {
  readonly system = "freshservice";
  constructor(private readonly apiKey: string) {
    super();
  }
  protected signedIn(headers: http.IncomingHttpHeaders): boolean {
    return headers.authorization === `Basic ${Buffer.from(`${this.apiKey}:X`).toString("base64")}`;
  }
  protected answer({ method, url, body }: Request, send: Send): void {
    const match = /^\/api\/v2\/tickets\/(\d+)(\/conversations|\/notes)?$/.exec(url.pathname);
    const t = this.tickets.get(match?.[1] ?? "");
    if (!t) return send(404, {});
    if (match![2] === "/notes" && method === "POST") {
      const note = JSON.parse(body) as { body: string; private?: boolean };
      this.note(t, note.body, note.body.replace(/<br>/g, "\n"), note.private ?? true);
      return send(201, { conversation: { id: 1 } });
    }
    if (method !== "GET") return send(405, {});
    if (match![2]) {
      const all = t.messages!.map((m) => ({ body_text: m.text, incoming: m.from === "requester", private: m.internal, created_at: m.at }));
      if (url.searchParams.get("order_type") !== "asc") all.reverse();
      return send(200, { conversations: all.slice(0, Number(url.searchParams.get("per_page") ?? 30)), meta: { count: all.length } });
    }
    const assets = t.asset ? [{ display_id: Number(t.asset.id), name: t.asset.name }] : [];
    return send(200, {
      ticket: {
        id: Number(t.number),
        subject: t.subject ?? null,
        description_text: t.description ?? null,
        category: t.category ?? null,
        sub_category: null,
        department_id: t.department ?? null,
        workspace_id: t.account ? Number(t.account) : null,
        deleted: t.deleted ?? false,
        spam: t.spam ?? false,
        attachments: (t.attachments ?? []).map((name) => ({ name })),
        requester_id: 1,
        cc_emails: ["student@example.edu"],
        ...(url.searchParams.get("include") === "assets" ? { assets } : {}),
      },
    });
  }
}

abstract class FakeOAuthHelpdesk extends FakeHelpdesk {
  protected abstract readonly tokenPath: string;
  protected abstract readonly grant: Record<string, string>;
  protected abstract readonly scheme: string;
  private issued = 0;
  /** Forget the current token, as when an admin revokes it. */
  revoke(): void {
    this.issued += 1000;
  }
  protected override token({ method, url, body }: Request, send: Send): boolean {
    if (url.pathname !== this.tokenPath) return false;
    const form = Object.fromEntries(new URLSearchParams(body));
    const ok = method === "POST" && Object.entries(this.grant).every(([k, v]) => form[k] === v);
    // Zoho answers 200 with an error.
    if (!ok) send(this.system === "zohodesk" ? 200 : 401, { error: "invalid_client" });
    else send(200, { access_token: `token-${++this.issued}`, expires_in: 3600, token_type: "Bearer" });
    return true;
  }
  protected signedIn(headers: http.IncomingHttpHeaders): boolean {
    return this.issued > 0 && headers.authorization === `${this.scheme} token-${this.issued}`;
  }
}

export class FakeZohoDesk extends FakeOAuthHelpdesk {
  readonly system = "zohodesk";
  protected readonly tokenPath = "/oauth/v2/token";
  protected readonly scheme = "Zoho-oauthtoken";
  protected readonly grant: Record<string, string>;
  constructor(clientSecret: string, private readonly orgId = "2389290") {
    super();
    this.grant = { grant_type: "refresh_token", client_id: "client", client_secret: clientSecret, refresh_token: "refresh" };
  }
  protected override signedIn(headers: http.IncomingHttpHeaders): boolean {
    return super.signedIn(headers) && headers.orgid === this.orgId;
  }
  protected answer({ method, url, body }: Request, send: Send): void {
    const recordId = (t: FakeTicket) => `18920000000${t.number}`;
    if (url.pathname === "/api/v1/tickets/search") {
      const t = this.tickets.get(url.searchParams.get("ticketNumber") ?? "");
      return t ? send(200, { data: [{ id: recordId(t), ticketNumber: t.number }] }) : send(204, "");
    }
    const match = /^\/api\/v1\/tickets\/(\d+)(\/conversations|\/comments)?$/.exec(url.pathname);
    const t = [...this.tickets.values()].find((x) => recordId(x) === match?.[1]);
    if (!t) return send(404, { errorCode: "URL_NOT_FOUND" });
    if (match![2] === "/comments" && method === "POST") {
      const note = JSON.parse(body) as { content: string; isPublic?: boolean };
      this.note(t, note.content, note.content, note.isPublic === false);
      return send(200, { id: "1", isPublic: note.isPublic });
    }
    if (method !== "GET") return send(405, {});
    if (match![2] === "/conversations") {
      const type = (m: FakeMessage) => (m.from === "requester" ? "END_USER" : "AGENT");
      const data = t.messages!.map((m) =>
        m.internal
          ? { type: "comment", content: m.text, isPublic: false, commentedTime: m.at, commenter: { type: type(m), email: "agent@example.com" } }
          : { type: "thread", summary: m.text, direction: m.from === "requester" ? "in" : "out", visibility: "public", createdTime: m.at, author: { type: type(m), email: "someone@example.com" } },
      );
      const first = { type: "thread", isDescriptionThread: true, summary: "the description again", direction: "in", visibility: "public", createdTime: "2016-01-01T00:00:00.000Z" };
      return send(200, { data: [...data.reverse(), first].slice(0, Number(url.searchParams.get("limit") ?? 100)) });
    }
    return send(200, {
      id: recordId(t),
      ticketNumber: t.number,
      subject: t.subject ?? null,
      description: t.description ?? null,
      category: t.category ?? null,
      subCategory: null,
      departmentId: t.department ?? null,
      productId: null,
      product: t.asset ? { id: "9", productName: t.asset.name } : null,
      contact: { email: "carol@example.com", phone: "1 888 900 9646", account: t.account ? { id: t.account, accountName: "x" } : null },
      cf: { cf_core_asset: t.asset?.id ?? null },
      email: "carol@example.com",
      isSpam: t.spam ?? false,
      isTrashed: t.deleted ?? false,
      isDeleted: String(t.deleted ?? false),
    });
  }
}

export class FakeServiceNow extends FakeOAuthHelpdesk {
  readonly system = "servicenow";
  protected readonly tokenPath = "/oauth_token.do";
  protected readonly scheme = "Bearer";
  protected readonly grant: Record<string, string>;
  /** Pretend the account may not write work notes. ServiceNow drops the field and still answers 200. */
  dropNotes = false;
  /** Pretend a query field doesn't exist. ServiceNow then ignores the condition. */
  ignoreQueries = false;
  /** Pretend two records have the same number. */
  duplicates = false;
  /** Give every record this ID. */
  badSysId?: string;
  constructor(clientSecret: string) {
    super();
    this.grant = { grant_type: "client_credentials", client_id: "client", client_secret: clientSecret };
  }
  protected answer({ method, url, body }: Request, send: Send): void {
    const sysId = (t: FakeTicket) => t.number.replace(/\D/g, "").padStart(32, "a");
    const all = [...this.tickets.values()].filter((t) => !t.deleted);
    const query = url.searchParams.get("sysparm_query") ?? "";
    const condition = (name: string) => new RegExp(`(?:^|\\^)${name}=([^^]*)`).exec(query)?.[1];
    const limit = Number(url.searchParams.get("sysparm_limit") ?? 10000);
    if (method === "GET" && url.pathname === "/api/now/table/incident") {
      const found = all.filter((t) => this.ignoreQueries || t.number === condition("number"));
      const rows = (this.duplicates ? [...found, ...found] : found).slice(0, limit);
      const f = (value?: string, display_value = value) => ({ value: value ?? "", display_value: display_value ?? "" });
      const row = (t: FakeTicket) => ({
        sys_id: f(this.badSysId ?? sysId(t)),
        number: f(t.number),
        short_description: f(t.subject),
        description: f(t.description),
        category: f(t.category?.toLowerCase(), t.category),
        subcategory: f(),
        opened_at: f("2026-12-22 14:05:00", "12/22/2026 08:05:00"),
        company: f(t.account, "A company"),
        cmdb_ci: f(t.asset?.id, t.asset?.name),
        "caller_id.department": f(t.department, "A department"),
        "caller_id.user_name": f("abel.tuter"),
      });
      return send(200, { result: rows.map(row) });
    }
    if (method === "GET" && url.pathname === "/api/now/table/sys_journal_field") {
      const rows = all
        .filter((t) => this.ignoreQueries || sysId(t) === condition("element_id"))
        .flatMap((t) =>
          t.messages!.map((m) => ({
            element: m.internal ? "work_notes" : "comments",
            element_id: sysId(t),
            value: m.text,
            sys_created_on: m.at.slice(0, 19).replace("T", " "),
            sys_created_by: m.from === "requester" ? "abel.tuter" : "av.support",
          })),
        );
      return send(200, { result: rows.reverse().slice(0, limit) });
    }
    const t = all.find((x) => url.pathname === `/api/now/table/incident/${sysId(x)}`);
    if (!t || method !== "PATCH") return send(404, { error: { message: "No Record found" } });
    const change = JSON.parse(body) as { work_notes?: string; comments?: string };
    if (change.comments) this.note(t, change.comments, change.comments, false);
    if (change.work_notes && !this.dropNotes) this.note(t, change.work_notes, change.work_notes, true);
    const shown = t.messages!.filter((m) => m.internal).map((m) => `12/22/2026 08:05:00 - Q-SYS Gateway (Work notes)\n${m.text}\n\n`);
    return send(200, { result: { work_notes: shown.reverse().join("") } });
  }
}

const EXAMPLES = {
  freshservice: { make: (secret: string) => new FakeFreshservice(secret), number: "101", say: "INC-101", asset: "1042", secrets: "the API key" },
  zohodesk: { make: (secret: string) => new FakeZohoDesk(secret), number: "101", say: "101", asset: "1042", secrets: 'the client secret, with clientId "client", refresh token "refresh" and organization 2389290' },
  servicenow: { make: (secret: string) => new FakeServiceNow(secret), number: "INC0010101", say: "INC0010101", asset: "1042", secrets: 'the client secret, with clientId "client"' },
};

async function main(): Promise<void> {
  const system = (process.argv[2] ?? "freshservice") as keyof typeof EXAMPLES;
  const example = EXAMPLES[system];
  if (!example) {
    console.error(`usage: fake-helpdesk [${Object.keys(EXAMPLES).join("|")}]`);
    process.exit(1);
  }
  const fake = example.make("fake-key").add({
    number: example.number,
    subject: "No sound in the chapel",
    description: "The microphones aren't working and service starts at 10.",
    category: "Audio Visual",
    asset: { id: example.asset, name: "Chapel Core 110f" },
  });
  const url = await fake.start(Number(process.env.FAKE_HELPDESK_PORT ?? 3190));
  console.error(`[fake-helpdesk] ${system} at ${url} with ticket ${example.say}. "fake-key" is ${example.secrets}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
