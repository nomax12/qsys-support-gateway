import https from "node:https";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CredentialStore } from "../src/security/credentials.js";
import { createGatewayServer } from "../src/server.js";
import { CALLER_TOKEN, close, credentialData, listen } from "./helpers.js";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/tls/${name}`, import.meta.url)));
const boxFingerprint = new X509Certificate(fixture("box.pem")).fingerprint256;
const boxEdge = { id: "box-acme-hq", siteId: "acme-hq", kind: "box", certFingerprint256: boxFingerprint };

let server: ReturnType<typeof createGatewayServer>;
let port: number;

beforeAll(async () => {
  server = createGatewayServer({
    store: CredentialStore.fromJson(credentialData([boxEdge])),
    allowedHosts: ["localhost", "127.0.0.1"],
    allowedOrigins: [],
    tls: { cert: fixture("server.pem"), key: fixture("server.key"), ca: fixture("ca.pem") },
  });
  port = await listen(server);
});

afterAll(() => close(server));

function hello(siteId: string, client?: "box" | "rogue", headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path: "/edge/hello",
        method: "POST",
        servername: "localhost",
        ca: fixture("server.pem"),
        cert: client ? fixture(`${client}.pem`) : undefined,
        key: client ? fixture(`${client}.key`) : undefined,
        headers: { "content-type": "application/json", ...headers },
        agent: false,
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ siteId }));
  });
}

describe("box edges over mutual TLS", () => {
  it("refuses to build a server with box edges but no client CA", () => {
    expect(() =>
      createGatewayServer({
        store: CredentialStore.fromJson(credentialData([boxEdge])),
        allowedHosts: ["localhost"],
        allowedOrigins: [],
      }),
    ).toThrow(/client CA/);
  });

  it("accepts the box certificate for its own site", async () => {
    const r = await hello("acme-hq", "box");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ edgeId: "box-acme-hq", siteId: "acme-hq", kind: "box" });
  });

  it("refuses the box certificate claiming another site", async () => {
    expect((await hello("globex-1", "box")).status).toBe(403);
  });

  it("refuses a certificate not signed by the client CA", async () => {
    expect((await hello("acme-hq", "rogue")).status).toBe(401);
  });

  it("refuses an edge with no certificate and no token", async () => {
    expect((await hello("acme-hq")).status).toBe(401);
  });

  it("still lets token callers in without a client certificate", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "GET",
          servername: "localhost",
          ca: fixture("server.pem"),
          headers: { authorization: `Bearer ${CALLER_TOKEN}` },
          agent: false,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.on("error", reject);
      req.end();
    });
    // 405 (POST only) proves the TLS handshake and host check passed without a client certificate.
    expect(status).toBe(405);
  });
});
