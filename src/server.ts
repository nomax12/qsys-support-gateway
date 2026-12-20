import http from "node:http";
import https from "node:https";
import { TLSSocket } from "node:tls";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CredentialStore, type AuthFailure, type PeerCertificate } from "./security/credentials.js";
import { checkHostAndOrigin } from "./security/hostCheck.js";
import { GATEWAY_VERSION } from "./version.js";

export const GATEWAY_NAME = "qsys-support-gateway";
const MAX_EDGE_BODY_BYTES = 4096;

/** One sign-in outcome. Never carries a token. G0.4 writes these to the audit log. */
export interface AuthEvent {
  timestamp: string;
  endpoint: "/mcp" | "/edge/hello";
  ok: boolean;
  principalId?: string;
  siteId?: string;
  reason?: AuthFailure | "host_not_allowed" | "origin_not_allowed";
  remoteAddress?: string;
}

export interface GatewayServerOptions {
  store: CredentialStore;
  allowedHosts: readonly string[];
  allowedOrigins: readonly string[];
  /** PEM contents. With `ca`, the server asks for client certificates (box edges). */
  tls?: { cert: string | Buffer; key: string | Buffer; ca?: string | Buffer };
  onAuthEvent?: (event: AuthEvent) => void;
}

/**
 * The gateway's HTTP(S) server.
 *
 * - `GET /health`: liveness, no sign-in, no details.
 * - `POST /mcp`: MCP Streamable HTTP for callers, bearer token required. Stateless: each request
 *   is authenticated on its own and gets a fresh MCP server bound to that caller.
 * - `POST /edge/hello`: edge sign-in preflight, `{ "siteId": "…" }`. Plugins use a bearer token,
 *   boxes a client certificate. The edge WebSocket (Q-SYS-MCP 5.16) reuses this check.
 */
export function createGatewayServer(options: GatewayServerOptions): http.Server {
  if (options.store.hasBoxEdges && !options.tls?.ca) {
    throw new Error(
      "Box edges sign in with client certificates, so the gateway needs native TLS with a client CA " +
        "(GATEWAY_TLS_CERT, GATEWAY_TLS_KEY and GATEWAY_TLS_CLIENT_CA).",
    );
  }

  const emit = (event: Omit<AuthEvent, "timestamp">) =>
    options.onAuthEvent?.({ timestamp: new Date().toISOString(), ...event });

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://gateway.invalid").pathname;
    const remoteAddress = req.socket.remoteAddress;

    if (path === "/health") {
      if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" });
      return sendJson(res, 200, { status: "ok" });
    }

    if (path !== "/mcp" && path !== "/edge/hello") return sendJson(res, 404, { error: "not_found" });
    const endpoint = path;

    const hostCheck = checkHostAndOrigin(req.headers, options.allowedHosts, options.allowedOrigins);
    if (!hostCheck.ok) {
      emit({ endpoint, ok: false, reason: hostCheck.reason, remoteAddress });
      return sendJson(res, 403, { error: "forbidden" });
    }

    if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });

    if (endpoint === "/mcp") {
      const auth = options.store.authenticateCaller(req.headers.authorization);
      if (!auth.ok) {
        emit({ endpoint, ok: false, reason: auth.reason, remoteAddress });
        return sendUnauthorized(res);
      }
      emit({ endpoint, ok: true, principalId: auth.principal.id, remoteAddress });

      const mcp = buildMcpServer(auth.principal.id);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }

    // /edge/hello
    const body = await readJsonBody(req, MAX_EDGE_BODY_BYTES);
    if (!body.ok) return sendJson(res, body.status, { error: body.error });
    const siteId = (body.value as { siteId?: unknown } | null)?.siteId;
    if (typeof siteId !== "string" || siteId === "") {
      return sendJson(res, 400, { error: "siteId is required" });
    }

    const auth = options.store.authenticateEdge({
      authorization: req.headers.authorization,
      peerCertificate: peerCertificateOf(req),
      claimedSiteId: siteId,
    });
    if (!auth.ok) {
      emit({ endpoint, ok: false, reason: auth.reason, siteId, remoteAddress });
      return auth.reason === "site_mismatch" ? sendJson(res, 403, { error: "forbidden" }) : sendUnauthorized(res);
    }
    emit({ endpoint, ok: true, principalId: auth.principal.id, siteId, remoteAddress });
    return sendJson(res, 200, { edgeId: auth.principal.id, siteId: auth.principal.siteId, kind: auth.principal.kind });
  };

  const wrapped = (req: http.IncomingMessage, res: http.ServerResponse) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      else res.end();
    });
  };

  if (options.tls) {
    return https.createServer(
      {
        cert: options.tls.cert,
        key: options.tls.key,
        ca: options.tls.ca,
        requestCert: Boolean(options.tls.ca),
        // Callers sign in with tokens and present no certificate, so the handshake must not
        // fail without one. Edge sign-in checks `authorized` itself.
        rejectUnauthorized: false,
        minVersion: "TLSv1.2",
      },
      wrapped,
    );
  }
  return http.createServer(wrapped);
}

function buildMcpServer(callerId: string): McpServer {
  const server = new McpServer({ name: GATEWAY_NAME, version: GATEWAY_VERSION });
  server.registerTool(
    "gateway_whoami",
    {
      title: "Who am I",
      description: "Return the signed-in caller's ID and the gateway version. Tier 1 (read).",
    },
    async () => ({
      content: [{ type: "text", text: JSON.stringify({ callerId, gatewayVersion: GATEWAY_VERSION }) }],
    }),
  );
  return server;
}

function peerCertificateOf(req: http.IncomingMessage): PeerCertificate | undefined {
  const socket = req.socket;
  if (!(socket instanceof TLSSocket)) return undefined;
  const cert = socket.getPeerCertificate();
  if (!cert || !cert.fingerprint256) return undefined;
  return { authorized: socket.authorized, fingerprint256: cert.fingerprint256 };
}

function sendUnauthorized(res: http.ServerResponse): void {
  sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": `Bearer realm="${GATEWAY_NAME}"` });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

type BodyResult = { ok: true; value: unknown } | { ok: false; status: number; error: string };

function readJsonBody(req: http.IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (result: BodyResult) => {
      if (!done) {
        done = true;
        resolve(result);
      }
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        finish({ ok: false, status: 413, error: "body_too_large" });
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        finish({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json" });
      }
    });
    req.on("error", () => finish({ ok: false, status: 400, error: "bad_request" }));
  });
}
