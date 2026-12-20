import type http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ActionGateway } from "../src/actions/actionGateway.js";
import { ActionCatalog, DEFAULT_ACTIONS } from "../src/actions/catalog.js";
import { CredentialStore, hashToken } from "../src/security/credentials.js";
import { createGatewayServer } from "../src/server.js";
import { TenantMap } from "../src/tenancy/tenantMap.js";
import { close, listen } from "./helpers.js";

const READER = "reader-token-cccccccccccccccccccccccccccccccccccc";
const TECH = "tech-token-dddddddddddddddddddddddddddddddddddddddd";

let server: http.Server;
let port: number;

beforeAll(async () => {
  const tenants = TenantMap.fromJson({
    tenants: [
      {
        id: "uni",
        name: "University",
        callers: ["reader", "tech"],
        support: [{ system: "freshservice", instance: "uni.freshservice.com" }],
        sites: [{ id: "uni-main", name: "Main", cores: [{ id: "chapel-core", name: "Chapel", assets: ["1042"] }] }],
      },
    ],
  });
  server = createGatewayServer({
    store: CredentialStore.fromJson({
      callers: [
        { id: "reader", tokenSha256: hashToken(READER) },
        { id: "tech", tokenSha256: hashToken(TECH), maxTier: 2 },
      ],
    }),
    allowedHosts: ["127.0.0.1"],
    allowedOrigins: [],
    actions: new ActionGateway({
      catalog: new ActionCatalog(DEFAULT_ACTIONS),
      tenants,
      tickets: {
        getTicketContext: async (_c, id) =>
          id === "77" ? { system: "freshservice", instance: "uni.freshservice.com", ticketId: "77", assetIds: ["1042"] } : undefined,
      },
      executor: { execute: async (req) => ({ ranTool: req.tool }) },
    }),
  });
  port = await listen(server);
});

afterAll(() => close(server));

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const parse = (r: Awaited<ReturnType<Client["callTool"]>>) => JSON.parse((r.content as { text: string }[])[0]!.text);

describe("catalog actions over MCP", () => {
  it("lists only the actions within the caller's tier", async () => {
    const reader = await connect(READER);
    const names = (await reader.listTools()).tools.map((t) => t.name);
    expect(names).toContain("gateway_ticket_scope");
    expect(names).toContain("gateway_core_status");
    expect(names).not.toContain("gateway_control_set");
    await reader.close();

    const tech = await connect(TECH);
    const techNames = (await tech.listTools()).tools.map((t) => t.name);
    expect(techNames).toContain("gateway_control_set");
    expect(techNames).not.toContain("gateway_snapshot_load");
    await tech.close();
  });

  it("resolves a ticket's scope and runs a read", async () => {
    const client = await connect(READER);
    const scope = parse(await client.callTool({ name: "gateway_ticket_scope", arguments: { ticketId: "77" } }));
    expect(scope).toMatchObject({ tenantId: "uni", source: "asset", cores: [{ coreId: "chapel-core" }] });
    const status = parse(await client.callTool({ name: "gateway_core_status", arguments: { ticketId: "77", coreId: "chapel-core" } }));
    expect(status).toMatchObject({ status: "ok", result: { ranTool: "qsys_status" } });
    await client.close();
  });

  it("marks refusals as tool errors", async () => {
    const client = await connect(READER);
    const r = await client.callTool({ name: "gateway_core_status", arguments: { ticketId: "77", coreId: "someone-elses-core" } });
    expect(r.isError).toBe(true);
    expect(parse(r)).toMatchObject({ status: "rejected", reason: "core_out_of_scope" });
    await client.close();
  });

  it("holds a Tier 2 write for approval", async () => {
    const client = await connect(TECH);
    const r = parse(
      await client.callTool({
        name: "gateway_control_set",
        arguments: { ticketId: "77", coreId: "chapel-core", name: "Chapel.gain", value: -6 },
      }),
    );
    expect(r).toMatchObject({ status: "approval_required" });
    await client.close();
  });
});
