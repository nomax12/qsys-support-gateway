import type { AddressInfo } from "node:net";
import type http from "node:http";
import { hashToken } from "../src/security/credentials.js";

export const CALLER_TOKEN = "caller-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
export const PLUGIN_TOKEN = "plugin-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

export function credentialData(extraEdges: unknown[] = []) {
  return {
    callers: [{ id: "agent-helpdesk", tokenSha256: hashToken(CALLER_TOKEN) }],
    edges: [
      { id: "plugin-acme-hq", siteId: "acme-hq", kind: "plugin", tokenSha256: hashToken(PLUGIN_TOKEN) },
      ...extraEdges,
    ],
  };
}

export async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

export async function close(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
