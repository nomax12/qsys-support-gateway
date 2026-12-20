import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CredentialStore } from "../src/security/credentials.js";
import { createGatewayServer, type AuthEvent } from "../src/server.js";
import { CALLER_TOKEN, PLUGIN_TOKEN, close, credentialData, listen } from "./helpers.js";

const events: AuthEvent[] = [];
let server: http.Server;
let port: number;

beforeAll(async () => {
  server = createGatewayServer({
    store: CredentialStore.fromJson(credentialData()),
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedOrigins: [],
    onAuthEvent: (e) => events.push(e),
  });
  port = await listen(server);
});

afterAll(() => close(server));

function request(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: init.method ?? "POST", headers: { "content-type": "application/json", ...init.headers } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (init.body !== undefined) req.write(typeof init.body === "string" ? init.body : JSON.stringify(init.body));
    req.end();
  });
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};
const mcpHeaders = { accept: "application/json, text/event-stream" };

describe("health", () => {
  it("answers without sign-in and reveals nothing", async () => {
    const r = await request("/health", { method: "GET" });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ status: "ok" });
  });
});

describe("/mcp sign-in", () => {
  it("returns 401 with a Bearer challenge when the token is missing", async () => {
    const r = await request("/mcp", { headers: mcpHeaders, body: initialize });
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toMatch(/^Bearer realm=/);
    expect(JSON.parse(r.body)).toEqual({ error: "unauthorized" });
  });

  it("returns 401 for a wrong token and for an edge token", async () => {
    const wrong = await request("/mcp", { headers: { ...mcpHeaders, authorization: `Bearer ${"x".repeat(43)}` }, body: initialize });
    expect(wrong.status).toBe(401);
    const edge = await request("/mcp", { headers: { ...mcpHeaders, authorization: `Bearer ${PLUGIN_TOKEN}` }, body: initialize });
    expect(edge.status).toBe(401);
  });

  it("refuses a foreign Host or Origin before checking the token", async () => {
    const auth = { ...mcpHeaders, authorization: `Bearer ${CALLER_TOKEN}` };
    const host = await request("/mcp", { headers: { ...auth, host: "evil.example.net" }, body: initialize });
    expect(host.status).toBe(403);
    const origin = await request("/mcp", { headers: { ...auth, origin: "http://evil.example.net" }, body: initialize });
    expect(origin.status).toBe(403);
    expect(events.some((e) => e.reason === "host_not_allowed")).toBe(true);
    expect(events.some((e) => e.reason === "origin_not_allowed")).toBe(true);
  });

  it("only allows POST", async () => {
    const r = await request("/mcp", { method: "GET", headers: { authorization: `Bearer ${CALLER_TOKEN}` } });
    expect(r.status).toBe(405);
    expect(r.headers.allow).toBe("POST");
  });

  it("lets a signed-in caller use MCP and knows who it is", async () => {
    const client = new Client({ name: "test", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${CALLER_TOKEN}` } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["gateway_whoami"]);
    const result = await client.callTool({ name: "gateway_whoami", arguments: {} });
    const text = (result.content as { type: string; text: string }[])[0]!.text;
    expect(JSON.parse(text).callerId).toBe("agent-helpdesk");
    await client.close();
  });

  it("never records a token in auth events", () => {
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(CALLER_TOKEN);
    expect(serialized).not.toContain(PLUGIN_TOKEN);
  });
});

describe("/edge/hello", () => {
  const auth = { authorization: `Bearer ${PLUGIN_TOKEN}` };

  it("accepts a plugin for its own site", async () => {
    const r = await request("/edge/hello", { headers: auth, body: { siteId: "acme-hq" } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ edgeId: "plugin-acme-hq", siteId: "acme-hq", kind: "plugin" });
  });

  it("refuses a plugin claiming another site with 403", async () => {
    const r = await request("/edge/hello", { headers: auth, body: { siteId: "globex-1" } });
    expect(r.status).toBe(403);
    expect(events.at(-1)).toMatchObject({ endpoint: "/edge/hello", ok: false, reason: "site_mismatch", siteId: "globex-1" });
  });

  it("refuses missing credentials, a caller token, and bad bodies", async () => {
    expect((await request("/edge/hello", { body: { siteId: "acme-hq" } })).status).toBe(401);
    expect(
      (await request("/edge/hello", { headers: { authorization: `Bearer ${CALLER_TOKEN}` }, body: { siteId: "acme-hq" } })).status,
    ).toBe(401);
    expect((await request("/edge/hello", { headers: auth, body: "{not json" })).status).toBe(400);
    expect((await request("/edge/hello", { headers: auth, body: {} })).status).toBe(400);
    expect((await request("/edge/hello", { headers: auth, body: { siteId: "x".repeat(5000) } })).status).toBe(413);
  });
});

describe("unknown paths", () => {
  it("returns 404", async () => {
    expect((await request("/admin", { method: "GET" })).status).toBe(404);
  });
});
