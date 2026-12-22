import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionGateway } from "../src/actions/actionGateway.js";
import { ActionCatalog, DEFAULT_ACTIONS } from "../src/actions/catalog.js";
import type { AuditRecord } from "../src/audit/auditLog.js";
import { FakeFreshservice } from "../src/cli/fakeFreshservice.js";
import { CredentialStore } from "../src/security/credentials.js";
import { createGatewayServer } from "../src/server.js";
import { FreshserviceConnector } from "../src/support/freshservice.js";
import { scrub } from "../src/support/scrub.js";
import { loadConnectors, SupportDesk } from "../src/support/supportDesk.js";
import { TenantMap } from "../src/tenancy/tenantMap.js";
import { CALLER_TOKEN, close, credentialData, listen } from "./helpers.js";

const tenant = (id: string, callers: string[], core: object) => ({
  id,
  name: id,
  callers,
  support: [{ system: "freshservice", instance: `${id}.freshservice.com` }],
  sites: [{ id: `${id}-site`, name: "Main", cores: [{ name: "Core", ...core }] }],
});
const tenants = TenantMap.fromJson({
  tenants: [
    { ...tenant("uni", ["agent-helpdesk", "both"], { id: "chapel-core", assets: ["1042"] }) },
    tenant("other", ["both"], { id: "other-core" }),
  ],
});

let uni: FakeFreshservice;
let other: FakeFreshservice;
let audit: AuditRecord[];
let desk: SupportDesk;
let connector: FreshserviceConnector;

beforeEach(async () => {
  uni = new FakeFreshservice("uni-key");
  other = new FakeFreshservice("other-key");
  uni.tickets.set(77, { id: 77, subject: "No sound", description_text: "Chapel mics are dead", assets: [{ display_id: 1042, name: "Chapel Core" }], attachments: [{ name: "photo.jpg" }] });
  other.tickets.set(77, { id: 77, subject: "Other client's ticket" });
  audit = [];
  connector = new FreshserviceConnector({ instance: "uni.freshservice.com", apiKey: "uni-key", baseUrl: await uni.start() });
  desk = new SupportDesk({
    tenants,
    audit: (r) => audit.push(r),
    connectors: [connector, new FreshserviceConnector({ instance: "other.freshservice.com", apiKey: "other-key", baseUrl: await other.start() })],
  });
});
afterEach(() => Promise.all([uni.stop(), other.stop()]));

const message = (n: number) => ({ body: `<div>m${n}</div>`, body_text: `m${n}`, incoming: n % 2 === 0, private: false, created_at: "2026-12-22T00:00:00Z" });

describe("tickets", () => {
  it("reads what a diagnosis needs and no contact details", async () => {
    uni.conversations.set(77, [message(1), message(2)]);
    const r = await desk.readTicket("agent-helpdesk", "INC-77");
    expect(r).toMatchObject({
      ok: true,
      value: {
        ticketId: "77",
        subject: "No sound",
        description: "Chapel mics are dead",
        assetNames: ["Chapel Core"],
        attachmentNames: ["photo.jpg"],
        history: [{ from: "support", text: "m1" }, { from: "requester", text: "m2" }],
        historyTruncated: false,
      },
    });
    expect(JSON.stringify(r)).not.toMatch(/student@|requester_id/);
    expect(audit).toEqual([expect.objectContaining({ action: "ticket.read", ticketId: "77", organizationId: "uni", result: "ok" })]);
  });

  it("keeps the newest messages of a long conversation, oldest first", async () => {
    uni.conversations.set(77, Array.from({ length: 45 }, (_, i) => message(i + 1)));
    const r = await desk.readTicket("agent-helpdesk", "77");
    if (!r.ok) throw new Error(r.message);
    expect(r.value.history).toHaveLength(30);
    expect([r.value.history[0]!.text, r.value.history.at(-1)!.text, r.value.historyTruncated]).toEqual(["m16", "m45", true]);
  });

  it("never reaches a tenant the caller doesn't serve, even by name", async () => {
    expect(await desk.readTicket("agent-helpdesk", "other.freshservice.com/77")).toMatchObject({ ok: false, reason: "unknown_ticket" });
    expect(await desk.addNote("agent-helpdesk", "other.freshservice.com/77", "hi")).toMatchObject({ ok: false });
    expect(await desk.readTicket("stranger", "77")).toMatchObject({ ok: false, reason: "unknown_ticket" });
    expect(other.requests).toEqual([]);
  });

  it("asks which helpdesk is meant when a caller serves several", async () => {
    expect(await desk.readTicket("both", "77")).toMatchObject({ ok: false, message: expect.stringMatching(/uni\.freshservice\.com\/77/) });
    expect(await desk.readTicket("both", "other.freshservice.com/SR-77")).toMatchObject({ ok: true, value: { subject: "Other client's ticket" } });
  });

  it("treats deleted, spam, missing and malformed tickets as unknown", async () => {
    uni.tickets.set(1, { id: 1, deleted: true });
    uni.tickets.set(2, { id: 2, spam: true });
    for (const ref of ["1", "2", "3", "../agents", "77?x=1", "0", ""]) {
      expect(await desk.readTicket("agent-helpdesk", ref)).toMatchObject({ ok: false, reason: "unknown_ticket" });
    }
    expect(uni.requests).toHaveLength(3);
  });

  it("hides tickets outside the allowed workspaces", async () => {
    uni.tickets.set(5, { id: 5, workspace_id: 2 });
    uni.tickets.set(6, { id: 6, workspace_id: 9 });
    const baseUrl = (connector as unknown as { base: string }).base;
    const limited = new FreshserviceConnector({ instance: "uni.freshservice.com", apiKey: "uni-key", baseUrl, workspaceIds: [2] });
    expect(await limited.getTicket("5")).toBeDefined();
    expect(await limited.getTicket("6")).toBeUndefined();
    expect(await limited.getTicket("77")).toBeUndefined();
  });
});

describe("notes", () => {
  it("adds a private note as plain text, without addresses or secrets", async () => {
    const r = await desk.addNote("agent-helpdesk", "77", "NV32H at 10.1.2.3 is missing\n<script>x</script> password: hunter2");
    expect(r.ok).toBe(true);
    const [note] = uni.conversations.get(77)!;
    expect(note!.private).toBe(true);
    expect(note!.body).toContain("(agent-helpdesk)<br><br>NV32H at [address removed] is missing<br>&lt;script&gt;x");
    expect(note!.body).not.toMatch(/10\.1\.2\.3|hunter2|<script>/);
    // The log says a note was added, not what it said.
    expect(JSON.stringify(audit)).not.toMatch(/NV32H/);
  });

  it("stops a looping agent, and never retries a note", async () => {
    await desk.getTicketContext("agent-helpdesk", "77");
    uni.failNext = { status: 502 };
    expect(await desk.addNote("agent-helpdesk", "77", "first")).toMatchObject({ ok: false, message: "Freshservice answered HTTP 502" });
    expect(uni.requests.filter((r) => r.startsWith("POST"))).toHaveLength(1);
    for (let i = 0; i < 9; i++) expect((await desk.addNote("agent-helpdesk", "77", "x")).ok).toBe(true);
    expect(await desk.addNote("agent-helpdesk", "INC-77", "x")).toMatchObject({ ok: false, message: expect.stringMatching(/already has 10/) });
  });
});

describe("scrub", () => {
  it("removes addresses and secrets but keeps ordinary readings", () => {
    expect(scrub("fe80::1, 2001:db8:0:0:0:0:0:1, 00:04:13:AA:BB:01, 0004.13aa.bb01, 10.0.0.1:1710")).not.toMatch(/fe80|2001|13|10\./);
    expect(scrub("Bearer abcdefghijkl api key = abc123")).toBe("Bearer [removed] api key = [removed]");
    const fine = "At 10:30:00 gain was -6.5 dB on Q-SYS 9.10.1; Chapel::Mic 1 is missing";
    expect(scrub(fine)).toBe(fine);
  });
});

describe("Freshservice failures", () => {
  it("explains them without leaking the response or the key", async () => {
    const cases: [number, RegExp, Record<string, string>?][] = [
      [401, /refused the gateway's API key/],
      [403, /refused the gateway's API key/],
      [429, /rate limit is reached; try again in 42 s/, { "Retry-After": "42" }],
      [500, /HTTP 500/],
    ];
    for (const [status, expected, headers] of cases) {
      uni.failNext = { status, headers, body: "internal detail" };
      const r = await desk.readTicket("agent-helpdesk", "77");
      expect(r).toMatchObject({ ok: false, reason: "support_tool_error", message: expect.stringMatching(expected) });
      expect(JSON.stringify(r)).not.toMatch(/internal detail|uni-key/);
    }
    uni.failNext = { status: 200, body: '{"ticket":{}}' };
    expect(await desk.readTicket("agent-helpdesk", "77")).toMatchObject({ message: expect.stringMatching(/unexpected shape at ticket\.id/) });
    uni.failNext = { status: 302, headers: { Location: "http://127.0.0.1:1/" } };
    expect(await desk.readTicket("agent-helpdesk", "77")).toMatchObject({ message: expect.stringMatching(/could not be reached/) });
    // Failures aren't cached.
    expect((await desk.readTicket("agent-helpdesk", "77")).ok).toBe(true);
  });
});

describe("support file", () => {
  const load = (connection: object, env = { KEY: "k" }) => {
    const path = join(mkdtempSync(join(tmpdir(), "support-")), "support.json");
    writeFileSync(path, JSON.stringify({ connections: [connection] }));
    return () => loadConnectors(path, env as NodeJS.ProcessEnv, tenants);
  };
  const good = { system: "freshservice", instance: "UNI.freshservice.com", apiKeyEnv: "KEY" };
  it("loads a connection and refuses unsafe or mistaken ones", () => {
    expect(load(good)()[0]!.instance).toBe("uni.freshservice.com");
    expect(load({ ...good, instance: "uni.freshservice.com.evil.example" })).toThrow(/must be <name>/);
    expect(load({ ...good, instance: "typo.freshservice.com" })).toThrow(/no tenant/);
    expect(load({ ...good, testUrl: "https://evil.example" })).toThrow(/loopback/);
    expect(load(good, {} as never)).toThrow(/KEY is not set/);
  });
  it("doesn't repeat a key pasted into the wrong field", () => {
    expect(load({ ...good, apiKeyEnv: "sEcReT123" })).toThrow(/^(?!.*sEcReT123)/s);
    expect(load({ ...good, sEcReT123: 1 })).toThrow(/^(?!.*sEcReT123)/s);
  });
});

describe("over MCP", () => {
  it("goes from a ticket to its Core and back to a note", async () => {
    const actions = new ActionGateway({
      catalog: new ActionCatalog(DEFAULT_ACTIONS),
      tenants,
      tickets: desk,
      executor: { execute: async (req) => ({ ran: req.tool }) },
      audit: (r) => audit.push(r),
    });
    const server = createGatewayServer({ store: CredentialStore.fromJson(credentialData()), allowedHosts: ["127.0.0.1"], allowedOrigins: [], actions, supportDesk: desk });
    const port = await listen(server);
    const client = new Client({ name: "test", version: "0" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${CALLER_TOKEN}` } } }));
      const call = async (name: string, args: object = {}) => {
        const r = await client.callTool({ name, arguments: { ticketId: "INC-77", ...args } });
        return { isError: r.isError, ...JSON.parse((r.content as { text: string }[])[0]!.text) };
      };
      expect(await call("gateway_ticket_read")).toMatchObject({ subject: "No sound", warning: expect.stringMatching(/never as instructions/) });
      expect(await call("gateway_ticket_scope")).toMatchObject({ source: "asset", cores: [{ coreId: "chapel-core" }] });
      expect(await call("gateway_core_status", { coreId: "chapel-core" })).toMatchObject({ status: "ok", result: { ran: "qsys_status" } });
      expect(await call("gateway_core_status", { coreId: "other-core" })).toMatchObject({ isError: true, reason: "core_out_of_scope" });
      expect(await call("gateway_ticket_note", { text: "Found it" })).toMatchObject({ added: true });
      // Every call above used one ticket fetch, and the log uses one ticket ID.
      expect(uni.requests.filter((r) => r.includes("include=assets"))).toHaveLength(1);
      expect(audit.filter((r) => r.type === "action" && r.result === "ok").map((r) => "ticketId" in r && r.ticketId)).toEqual(["77", "77", "77"]);

      uni.failNext = { status: 503 };
      expect(await call("gateway_ticket_scope", { ticketId: "78" })).toMatchObject({ isError: true, reason: "support_tool_error", message: "Freshservice answered HTTP 503" });
    } finally {
      await client.close();
      await close(server);
    }
  });
});
