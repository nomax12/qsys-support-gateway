import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionGateway } from "../src/actions/actionGateway.js";
import { ActionCatalog, DEFAULT_ACTIONS } from "../src/actions/catalog.js";
import type { AuditRecord } from "../src/audit/auditLog.js";
import { FakeFreshservice, FakeServiceNow, FakeZohoDesk, type FakeHelpdesk, type FakeMessage } from "../src/cli/fakeHelpdesk.js";
import { CredentialStore } from "../src/security/credentials.js";
import { createGatewayServer } from "../src/server.js";
import type { SupportConnector } from "../src/support/connector.js";
import { htmlToText } from "../src/support/fields.js";
import { FreshserviceConnector } from "../src/support/freshservice.js";
import { loadConnectors } from "../src/support/providers.js";
import { scrub } from "../src/support/scrub.js";
import { ServiceNowConnector } from "../src/support/serviceNow.js";
import { SupportDesk } from "../src/support/supportDesk.js";
import { ZohoDeskConnector } from "../src/support/zohoDesk.js";
import { TenantMap } from "../src/tenancy/tenantMap.js";
import { CALLER_TOKEN, close, credentialData, listen } from "./helpers.js";

const SECRET = "s3cret-value";
const ORG = "2389290";

/** Every helpdesk runs the same suite. To add one, add a line here and a fake. */
const SYSTEMS = [
  {
    system: "freshservice",
    name: "Freshservice",
    instance: "uni.freshservice.com",
    fake: (secret = SECRET): FakeHelpdesk => new FakeFreshservice(secret),
    connect: (instance: string, baseUrl: string, secret = SECRET): SupportConnector => new FreshserviceConnector(instance, secret, baseUrl),
    otherInstance: "other.freshservice.com",
    ref: (n: number) => String(n),
    typed: ["INC-77", "#77", "sr-77"],
    malformed: ["../agents", "77?x=1", "0", "", "INC-"],
    noteIsPrivate: { private: true },
  },
  {
    system: "zohodesk",
    name: "Zoho Desk",
    instance: `desk.zoho.com/${ORG}`,
    fake: (secret = SECRET): FakeHelpdesk => new FakeZohoDesk(secret),
    connect: (instance: string, baseUrl: string, clientSecret = SECRET): SupportConnector =>
      new ZohoDeskConnector({ instance, clientId: "client", clientSecret, refreshToken: "refresh", assetField: "cf_core_asset", baseUrl }),
    otherInstance: "desk.zoho.eu/555",
    ref: (n: number) => String(n),
    typed: ["77", "#77"],
    malformed: ["../agents", "77&limit=9", "0", "", "INC-77"],
    noteIsPrivate: { isPublic: false },
  },
  {
    system: "servicenow",
    name: "ServiceNow",
    instance: "uni.service-now.com",
    fake: (secret = SECRET): FakeHelpdesk => new FakeServiceNow(secret),
    connect: (instance: string, baseUrl: string, clientSecret = SECRET): SupportConnector => new ServiceNowConnector({ instance, clientId: "client", clientSecret, baseUrl }),
    otherInstance: "other.service-now.com",
    ref: (n: number) => `INC${String(n).padStart(7, "0")}`,
    typed: ["INC0000077", "inc0000077"],
    malformed: ["../agents", "INC0000077^ORnumber=INC0000078", "77", "", "INC"],
    noteIsPrivate: {},
  },
] as const;

const tenant = (id: string, callers: string[], support: object, core: object) => ({
  id,
  name: id,
  callers,
  support: [support],
  sites: [{ id: `${id}-site`, name: "Main", cores: [{ name: "Core", ...core }] }],
});
const message = (n: number, change: Partial<FakeMessage> = {}): FakeMessage => ({
  from: n % 2 ? "support" : "requester",
  internal: false,
  text: `m${n}`,
  at: new Date(Date.UTC(2026, 11, 22, 8, n)).toISOString(),
  ...change,
});

describe.each(SYSTEMS)("$name", (s) => {
  const id = s.ref(77);
  let uni: FakeHelpdesk;
  let other: FakeHelpdesk;
  let connector: SupportConnector;
  let desk: SupportDesk;
  let audit: AuditRecord[];
  const tenants = TenantMap.fromJson({
    tenants: [
      tenant("uni", ["agent-helpdesk", "both"], { system: s.system, instance: s.instance }, { id: "chapel-core", assets: ["1042"] }),
      tenant("other", ["both"], { system: s.system, instance: s.otherInstance }, { id: "other-core" }),
    ],
  });
  const api = () => uni.requests.filter((r) => !r.includes("token"));

  beforeEach(async () => {
    uni = s.fake().add({ number: id, subject: "No sound", description: "Chapel mics are dead", category: "AV", asset: { id: "1042", name: "Chapel Core" }, department: "12" });
    other = s.fake().add({ number: id, subject: "Other client's ticket" });
    audit = [];
    connector = s.connect(s.instance, await uni.start());
    desk = new SupportDesk({ tenants, audit: (r) => audit.push(r), connectors: [connector, s.connect(s.otherInstance, await other.start())] });
  });
  afterEach(() => Promise.all([uni.stop(), other.stop()]));

  it("reads what a diagnosis needs and no contact details", async () => {
    uni.messages(id).push(message(1), message(2), message(3, { internal: true }));
    const r = await desk.readTicket("agent-helpdesk", id);
    expect(r).toMatchObject({
      ok: true,
      value: {
        ticketId: id,
        subject: "No sound",
        description: "Chapel mics are dead",
        category: "AV",
        assetNames: ["Chapel Core"],
        history: [
          { from: "support", internal: false, text: "m1" },
          { from: "requester", internal: false, text: "m2" },
          { from: "support", internal: true, text: "m3" },
        ],
        historyTruncated: false,
      },
    });
    expect(JSON.stringify(r)).not.toMatch(/@|888|abel\.tuter|requester_id/);
    expect(audit).toEqual([expect.objectContaining({ action: "ticket.read", ticketId: id, organizationId: "uni", result: "ok" })]);
    expect(await connector.getTicket(id)).toMatchObject({ context: { system: s.system, instance: s.instance, assetIds: ["1042"], departmentId: "12" } });
  });

  it("keeps the newest messages of a long conversation, oldest first", async () => {
    uni.messages(id).push(...Array.from({ length: 45 }, (_, i) => message(i + 1)));
    const r = await desk.readTicket("agent-helpdesk", id);
    if (!r.ok) throw new Error(r.message);
    expect(r.value.history).toHaveLength(30);
    expect([r.value.history[0]!.text, r.value.history.at(-1)!.text, r.value.historyTruncated]).toEqual(["m16", "m45", true]);
  });

  it("accepts ticket numbers as people type them", async () => {
    for (const typed of s.typed) expect(await desk.readTicket("agent-helpdesk", ` ${typed} `)).toMatchObject({ ok: true, value: { ticketId: id } });
    expect(await desk.readTicket("agent-helpdesk", `${s.instance}/${id}`)).toMatchObject({ ok: true });
  });

  it("never reaches a tenant the caller doesn't serve, even by name", async () => {
    expect(await desk.readTicket("agent-helpdesk", `${s.otherInstance}/${id}`)).toMatchObject({ ok: false, reason: "unknown_ticket" });
    expect(await desk.addNote("agent-helpdesk", `${s.otherInstance}/${id}`, "hi")).toMatchObject({ ok: false });
    expect(await desk.readTicket("stranger", id)).toMatchObject({ ok: false, reason: "unknown_ticket" });
    expect(other.requests).toEqual([]);
  });

  it("asks which helpdesk is meant when a caller serves several", async () => {
    expect(await desk.readTicket("both", id)).toMatchObject({ ok: false, message: expect.stringContaining(`${s.instance}/${id}`) });
  });

  it("treats deleted, missing and malformed tickets as unknown", async () => {
    uni.add({ number: s.ref(5), deleted: true });
    for (const ref of [s.ref(5), s.ref(6)]) expect(await desk.readTicket("agent-helpdesk", ref)).toMatchObject({ ok: false, reason: "unknown_ticket" });
    const before = api().length;
    for (const ref of s.malformed) expect(await desk.readTicket("agent-helpdesk", ref)).toMatchObject({ ok: false, reason: "unknown_ticket" });
    expect(api()).toHaveLength(before);
  });

  it("splits one helpdesk between clients by account", async () => {
    const shared = (accounts: string[]) => ({ system: s.system, instance: s.instance, accounts });
    const d = new SupportDesk({
      tenants: TenantMap.fromJson({ tenants: [tenant("a", ["agent-a"], shared(["2"]), { id: "core-a" }), tenant("b", ["agent-b"], shared(["9"]), { id: "core-b" })] }),
      connectors: [connector],
    });
    uni.add({ number: s.ref(5), account: "2" }).add({ number: s.ref(6), account: "9" }).add({ number: s.ref(7), account: "40" });
    expect((await d.readTicket("agent-a", s.ref(5))).ok).toBe(true);
    expect(await d.readTicket("agent-a", s.ref(6))).toMatchObject({ ok: false, reason: "caller_not_allowed" });
    expect(await d.addNote("agent-b", s.ref(5), "x")).toMatchObject({ ok: false, reason: "caller_not_allowed" });
    // A client nobody listed, and a ticket that names no client.
    expect(await d.readTicket("agent-a", s.ref(7))).toMatchObject({ ok: false, reason: "unknown_tenant" });
    expect(await d.readTicket("agent-a", id)).toMatchObject({ ok: false, reason: "unknown_tenant" });
    expect(uni.posted).toEqual([]);
  });

  it("adds a private note without addresses or secrets", async () => {
    const r = await desk.addNote("agent-helpdesk", id, "NV32H at 10.1.2.3 is missing\npassword: hunter2");
    expect(r.ok).toBe(true);
    const [note] = uni.messages(id);
    expect(note).toMatchObject({ internal: true, text: expect.stringContaining("(agent-helpdesk)\n\nNV32H at [address removed] is missing") });
    expect(note!.text).not.toMatch(/10\.1\.2\.3|hunter2/);
    // The log says a note was added, not what it said.
    expect(JSON.stringify(audit)).not.toMatch(/NV32H/);
  });

  it("stops a looping agent, and never retries a note", async () => {
    await desk.getTicketContext("agent-helpdesk", id);
    const before = api().length;
    uni.failNext = { status: 502 };
    expect(await desk.addNote("agent-helpdesk", id, "first")).toMatchObject({ ok: false, message: `${s.name} answered HTTP 502` });
    expect(api()).toHaveLength(before + 1);
    for (let i = 0; i < 9; i++) expect((await desk.addNote("agent-helpdesk", id, `n${i}`)).ok).toBe(true);
    expect(await desk.addNote("agent-helpdesk", s.typed[1], "x")).toMatchObject({ ok: false, message: expect.stringMatching(/already has 10/) });
  });

  it("explains failures without leaking the response or the secret", async () => {
    const cases: [number, RegExp, Record<string, string>?][] = [
      [403, /refused the gateway's credentials/],
      [429, /rate limit is reached; try again in 42 s/, { "Retry-After": "42" }],
      [500, /HTTP 500/],
      [302, /could not be reached/, { Location: "http://127.0.0.1:1/" }],
    ];
    for (const [status, expected, headers] of cases) {
      uni.failNext = { status, headers, body: "internal detail" };
      const r = await desk.readTicket("agent-helpdesk", id);
      expect(r).toMatchObject({ ok: false, reason: "support_tool_error", message: expect.stringMatching(expected) });
      expect(JSON.stringify(r)).not.toMatch(new RegExp(`internal detail|${SECRET}|token-`));
    }
    uni.failNext = { status: 200, body: '{"unexpected":1}' };
    expect(await desk.readTicket("agent-helpdesk", id)).toMatchObject({ message: expect.stringMatching(/unexpected shape at \w+/) });
    // Failures aren't cached.
    expect((await desk.readTicket("agent-helpdesk", id)).ok).toBe(true);
  });

  it("reports a wrong secret without repeating it", async () => {
    const wrong = new SupportDesk({ tenants, connectors: [s.connect(s.instance, (connector as never as { http: { base: string } }).http.base.replace(/\/api.*/, ""), "wr0ng-secret")] });
    const r = await wrong.readTicket("agent-helpdesk", id);
    expect(r).toMatchObject({ ok: false, reason: "support_tool_error", message: expect.stringMatching(/refused the gateway's/) });
    expect(JSON.stringify(r)).not.toContain("wr0ng-secret");
  });
});

describe("OAuth sign-in", () => {
  it.each(SYSTEMS.filter((s) => s.system !== "freshservice"))("$name shares one token and replaces a revoked one", async (s) => {
    const fake = s.fake().add({ number: s.ref(1) }).add({ number: s.ref(2) }) as FakeZohoDesk | FakeServiceNow;
    const connector = s.connect(s.instance, await fake.start());
    const signIns = () => fake.requests.filter((r) => r.includes("token")).length;
    try {
      await Promise.all([connector.getTicket(s.ref(1)), connector.getTicket(s.ref(2))]);
      expect(signIns()).toBe(1);
      fake.revoke();
      // Within a minute of the last sign-in another one isn't tried, so a broken account can't flood the tool.
      await expect(connector.getTicket(s.ref(1))).rejects.toThrow(/refused the gateway's credentials/);
      expect(signIns()).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      expect(await connector.getTicket(s.ref(1))).toBeDefined();
      expect(signIns()).toBe(2);
      vi.setSystemTime(Date.now() + 3_600_000);
      expect(await connector.getTicket(s.ref(2))).toBeDefined();
      expect(signIns()).toBe(3);
    } finally {
      vi.useRealTimers();
      await fake.stop();
    }
  });
});

describe("what differs", () => {
  const started: FakeHelpdesk[] = [];
  const open = async <T extends FakeHelpdesk>(fake: T, index: number) => {
    started.push(fake);
    const s = SYSTEMS[index]!;
    const connector = s.connect(s.instance, await fake.start());
    return { fake, connector, id: s.ref(77), note: async (text: string) => connector.addInternalNote((await connector.getTicket(s.ref(77)))!, text) };
  };
  afterEach(() => Promise.all(started.splice(0).map((f) => f.stop())));

  it("Freshservice: notes are HTML, so markup is escaped", async () => {
    const { fake, note } = await open(new FakeFreshservice(SECRET).add({ number: "77", attachments: ["photo.jpg"] }), 0);
    await note("<script>x</script>\n& done");
    expect(fake.posted).toEqual(["&lt;script&gt;x&lt;/script&gt;<br>&amp; done"]);
  });

  it("Zoho Desk: a note can't mention anyone, and HTML becomes text", async () => {
    const { fake, connector, id, note } = await open(new FakeZohoDesk(SECRET).add({ number: "77", description: "<div>No sound<br>at all &amp; it&#39;s 10&nbsp;am</div>" }), 1);
    expect(await connector.getTicket(id)).toMatchObject({ description: "No sound\nat all & it's 10 am" });
    await note("see zsu[@user:11550965]zsu");
    expect(fake.posted[0]).not.toContain("zsu[");
  });

  it("ServiceNow: a note can't carry HTML, and one that was silently dropped is reported", async () => {
    const { fake, note } = await open(new FakeServiceNow(SECRET).add({ number: SYSTEMS[2].ref(77) }), 2);
    await note("[code]<b>x</b>[/code]");
    expect(fake.posted[0]).toBe("(code)<b>x</b>(/code)");
    fake.dropNotes = true;
    await expect(note("a new finding")).rejects.toThrow(/didn't show the note/);
  });

  it("ServiceNow: rows from a query it ignored are never used", async () => {
    const [one, two] = [SYSTEMS[2].ref(77), SYSTEMS[2].ref(78)];
    const { fake, connector } = await open(new FakeServiceNow(SECRET).add({ number: two, messages: [message(1)] }).add({ number: one }), 2);
    const ticket = (await connector.getTicket(one))!;
    fake.ignoreQueries = true;
    expect(await connector.getTicket("INC0099999")).toBeUndefined();
    await expect(connector.getHistory(ticket)).rejects.toThrow(/another ticket's messages/);
  });

  it("ServiceNow: refuses a number two records share, and a record ID that could change a query", async () => {
    const { fake, connector, id } = await open(new FakeServiceNow(SECRET).add({ number: SYSTEMS[2].ref(77) }), 2);
    fake.duplicates = true;
    await expect(connector.getTicket(id)).rejects.toThrow(/more than one ticket numbered INC0000077/);
    fake.duplicates = false;
    for (const bad of ["a^ORnumber=INC1", "../sys_user/1", ""]) {
      fake.badSysId = bad;
      await expect(connector.getTicket(id)).rejects.toThrow(/unexpected record ID/);
    }
  });
});

describe("text", () => {
  it("removes addresses and secrets but keeps ordinary readings", () => {
    expect(scrub("fe80::1, 2001:db8:0:0:0:0:0:1, 00:04:13:AA:BB:01, 0004.13aa.bb01, 10.0.0.1:1710")).not.toMatch(/fe80|2001|13|10\./);
    expect(scrub("Bearer abcdefghijkl api key = abc123")).toBe("Bearer [removed] api key = [removed]");
    expect(scrub('{"password": "two words\\" more", "client_secret":"x1", "pin": 1234, "gain": -6}')).toBe(
      '{"password": "[removed]", "client_secret":"[removed]", "pin": "[removed]", "gain": -6}',
    );
    expect(scrub("rtsp://admin:hunter2@cam.example/live and https://example.com/a@b")).toBe("rtsp://[removed]@cam.example/live and https://example.com/a@b");
    const fine = "At 10:30:00 gain was -6.5 dB on Q-SYS 9.10.1; Chapel::Mic 1 is missing";
    expect(scrub(fine)).toBe(fine);
  });
  it("turns HTML into text and leaves plain text alone", () => {
    expect(htmlToText("<p>One</p><p>Two</p><style>p{}</style>")).toBe("One\nTwo");
    expect(htmlToText("level < 5 dB & rising &unknown; &#99999999;")).toBe("level < 5 dB & rising &unknown; &#99999999;");
  });
});

describe("support file", () => {
  const files = {
    freshservice: { system: "freshservice", instance: "UNI.freshservice.com", apiKeyEnv: "KEY" },
    zohodesk: { system: "zohodesk", instance: `desk.zoho.com/${ORG}`, clientId: "c", clientSecretEnv: "KEY", refreshTokenEnv: "KEY", assetField: "cf_core" },
    servicenow: { system: "servicenow", instance: "uni.service-now.com", clientId: "c", clientSecretEnv: "KEY" },
  };
  const tenants = TenantMap.fromJson({
    tenants: [{ ...tenant("uni", ["a"], {}, { id: "c" }), support: SYSTEMS.map(({ system, instance }) => ({ system, instance })) }],
  });
  const load = (connections: object[], env: object = { KEY: "k" }) => {
    const path = join(mkdtempSync(join(tmpdir(), "support-")), "support.json");
    writeFileSync(path, JSON.stringify({ connections }));
    return () => loadConnectors(path, env as NodeJS.ProcessEnv, tenants);
  };
  it("loads all three side by side", () => {
    expect(load(Object.values(files))().map((c) => [c.system, c.instance])).toEqual(SYSTEMS.map((s) => [s.system, s.instance]));
  });
  it("only sends credentials to the tool's own addresses", () => {
    for (const [file, bad] of [
      [files.freshservice, "uni.freshservice.com.evil.example"],
      [files.zohodesk, "desk.zoho.com.evil.example/1"],
      [files.zohodesk, "desk.zoho.com"],
      [files.servicenow, "evil.example/uni.service-now.com"],
    ] as const) {
      expect(load([{ ...file, instance: bad }])).toThrow(/must look like/);
    }
    expect(load([{ ...files.servicenow, testUrl: "https://evil.example" }])).toThrow(/loopback/);
  });
  it("refuses mistakes, without repeating a secret pasted into the wrong field", () => {
    expect(load([{ ...files.freshservice, instance: "typo.freshservice.com" }])).toThrow(/no tenant/);
    expect(load([files.servicenow], {})).toThrow(/KEY is not set/);
    expect(load([files.servicenow, files.servicenow])).toThrow(/listed twice/);
    expect(load([{ ...files.servicenow, system: "sEcReT123" }])).toThrow(/^(?!.*sEcReT123).*must be one of freshservice, zohodesk, servicenow/s);
    expect(load([{ ...files.zohodesk, refreshTokenEnv: "sEcReT123" }])).toThrow(/^(?!.*sEcReT123)/s);
    expect(load([{ ...files.zohodesk, sEcReT123: 1 }])).toThrow(/^(?!.*sEcReT123)/s);
  });
});

describe("over MCP", () => {
  it("goes from a ticket to its Core and back to a note", async () => {
    const s = SYSTEMS[0];
    const uni = s.fake().add({ number: "77", subject: "No sound", asset: { id: "1042", name: "Chapel Core" } });
    const tenants = TenantMap.fromJson({
      tenants: [
        tenant("uni", ["agent-helpdesk"], { system: s.system, instance: s.instance }, { id: "chapel-core", assets: ["1042"] }),
        tenant("other", ["both"], { system: s.system, instance: s.otherInstance }, { id: "other-core" }),
      ],
    });
    const audit: AuditRecord[] = [];
    const desk = new SupportDesk({ tenants, audit: (r) => audit.push(r), connectors: [s.connect(s.instance, await uni.start())] });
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
      await uni.stop();
    }
  });
});
