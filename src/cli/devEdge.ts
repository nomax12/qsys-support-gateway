#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_ACTIONS } from "../actions/catalog.js";
import { ActionTier } from "../contract.js";
import { EdgeClient } from "../edge/edgeClient.js";
import { GATEWAY_VERSION } from "../version.js";

const USAGE = `Development edge: links a gateway to a running Q-SYS-MCP server (npm run start:http there).
It offers Tier 1 reads only. For real sites, use Q-SYS-MCP's own edge mode (5.16).

  DEV_EDGE_GATEWAY_URL   ws://127.0.0.1:3180 (default), or wss://…
  DEV_EDGE_SITE_ID       site ID from the tenant map (required)
  DEV_EDGE_CORES         comma-separated Core IDs, the same in the tenant map and Q-SYS-MCP (required)
  DEV_EDGE_QSYS_MCP_URL  http://127.0.0.1:3171/mcp (default)
  DEV_EDGE_TOKEN         plugin token, or instead a box certificate:
  DEV_EDGE_CERT, DEV_EDGE_KEY
  DEV_EDGE_CA            CA that signed the gateway's certificate, if not a public one`;

function main(env: NodeJS.ProcessEnv): void {
  const siteId = env.DEV_EDGE_SITE_ID;
  const cores = (env.DEV_EDGE_CORES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const hasCert = env.DEV_EDGE_CERT && env.DEV_EDGE_KEY;
  if (!siteId || cores.length === 0 || Boolean(env.DEV_EDGE_TOKEN) === Boolean(hasCert)) {
    console.error(USAGE);
    process.exit(2);
  }
  const mcpUrl = new URL(env.DEV_EDGE_QSYS_MCP_URL ?? "http://127.0.0.1:3171/mcp");
  const file = (path?: string) => (path ? readFileSync(path) : undefined);

  const edge = new EdgeClient({
    gatewayUrl: env.DEV_EDGE_GATEWAY_URL ?? "ws://127.0.0.1:3180",
    siteId,
    cores,
    version: `dev-edge/${GATEWAY_VERSION}`,
    tools: DEFAULT_ACTIONS.filter((a) => a.tier === ActionTier.Read).map((a) => a.edgeTool),
    token: env.DEV_EDGE_TOKEN,
    tls: { cert: file(env.DEV_EDGE_CERT), key: file(env.DEV_EDGE_KEY), ca: file(env.DEV_EDGE_CA) },
    run: (tool, args) => callTool(mcpUrl, tool, args),
    onState: (state, detail) => console.error(`[dev-edge] ${state}: ${detail}`),
  });
  edge.start();
  const stop = () => edge.stop();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

/** One MCP session per call, so a restarted Q-SYS-MCP needs no special handling. */
async function callTool(url: URL, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const client = new Client({ name: "dev-edge", version: GATEWAY_VERSION });
  const transport = new StreamableHTTPClientTransport(url);
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: tool, arguments: args });
    const text = (result.content as { type: string; text?: string }[]).map((c) => c.text ?? "").join("\n");
    if (result.isError) throw new Error(text || `${tool} failed`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

main(process.env);
