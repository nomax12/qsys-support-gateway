#!/usr/bin/env node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

/** The parts of Freshservice API v2 the gateway uses, for tests and rehearsals. Data lives in memory. */
export interface FakeTicket {
  id: number;
  subject?: string;
  description_text?: string;
  department_id?: number | null;
  workspace_id?: number;
  deleted?: boolean;
  spam?: boolean;
  category?: string | null;
  assets?: { display_id: number; name: string }[];
  attachments?: { name: string }[];
}
export interface FakeConversation {
  body: string;
  body_text: string;
  incoming: boolean;
  private: boolean;
  created_at: string;
}

export class FakeFreshservice {
  readonly tickets = new Map<number, FakeTicket>();
  readonly conversations = new Map<number, FakeConversation[]>();
  readonly requests: string[] = [];
  /** Answer the next request with this instead. */
  failNext?: { status: number; headers?: Record<string, string>; body?: string };
  private readonly server = http.createServer((req, res) => void this.handle(req, res));

  constructor(private readonly apiKey: string) {}

  async start(port = 0): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake");
    this.requests.push(`${req.method} ${req.url}`);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };

    const fail = this.failNext;
    if (fail) {
      this.failNext = undefined;
      return send(fail.status, fail.body ?? "{}", fail.headers);
    }
    if (req.headers.authorization !== `Basic ${Buffer.from(`${this.apiKey}:X`).toString("base64")}`) {
      return send(401, { code: "invalid_credentials", message: "You have to be logged in to perform this action." });
    }
    const match = /^\/api\/v2\/tickets\/(\d+)(\/conversations|\/notes)?$/.exec(url.pathname);
    const ticket = this.tickets.get(Number(match?.[1]));
    if (!match || !ticket) return send(404, "{}");

    if (!match[2] && req.method === "GET") {
      const { assets, ...rest } = ticket;
      const included = url.searchParams.get("include")?.split(",") ?? [];
      return send(200, {
        ticket: { subject: null, description_text: null, department_id: null, category: null, sub_category: null, deleted: false, spam: false, attachments: [], requester_id: 1, cc_emails: ["student@example.edu"], ...rest, ...(included.includes("assets") ? { assets: assets ?? [] } : {}) },
      });
    }
    const all = this.conversations.get(ticket.id) ?? [];
    if (match[2] === "/conversations" && req.method === "GET") {
      const newestFirst = url.searchParams.get("order_type") === "asc" ? all : [...all].reverse();
      return send(200, { conversations: newestFirst.slice(0, Number(url.searchParams.get("per_page") ?? 30)), meta: { count: all.length } });
    }
    if (match[2] === "/notes" && req.method === "POST") {
      const note = JSON.parse(raw) as { body: string; private?: boolean };
      const conversation = { body: note.body, body_text: note.body.replace(/<br>/g, "\n"), incoming: false, private: note.private ?? true, created_at: new Date().toISOString() };
      this.conversations.set(ticket.id, [...all, conversation]);
      return send(201, { conversation: { id: 1000 + all.length, ticket_id: ticket.id, ...conversation } });
    }
    return send(405, "{}");
  }
}

async function main(): Promise<void> {
  const apiKey = process.env.FRESHSERVICE_API_KEY || "fake-key";
  const fake = new FakeFreshservice(apiKey);
  fake.tickets.set(101, {
    id: 101,
    subject: "No sound in the chapel",
    description_text: "The microphones aren't working and service starts at 10.",
    category: "Audio Visual",
    assets: [{ display_id: 1042, name: "Chapel Core 110f" }],
  });
  const url = await fake.start(Number(process.env.FAKE_FRESHSERVICE_PORT ?? 3190));
  console.error(`[fake-freshservice] ${url} with ticket INC-101 (API key: ${process.env.FRESHSERVICE_API_KEY ? "from FRESHSERVICE_API_KEY" : apiKey})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
