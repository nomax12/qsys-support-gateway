import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import type http from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { EdgeRequest } from "../src/actions/actionGateway.js";
import { EdgeClient, EdgeToolError, type EdgeClientOptions } from "../src/edge/edgeClient.js";
import { EdgeLink, type EdgeLinkEvent, type EdgeLinkOptions } from "../src/edge/edgeLink.js";
import { CredentialStore, hashToken } from "../src/security/credentials.js";
import { createGatewayServer, type AuthEvent, type GatewayServerOptions } from "../src/server.js";
import { CALLER_TOKEN, close, credentialData, listen, PLUGIN_TOKEN } from "./helpers.js";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/tls/${name}`, import.meta.url)));
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function gateway(linkOptions: EdgeLinkOptions = {}, extraEdges: unknown[] = [], server: Partial<GatewayServerOptions> = {}) {
  const events: EdgeLinkEvent[] = [];
  const auth: AuthEvent[] = [];
  const link = new EdgeLink({ onEvent: (e) => events.push(e), ...linkOptions });
  const http: http.Server = createGatewayServer({
    store: CredentialStore.fromJson(credentialData(extraEdges)),
    allowedHosts: ["127.0.0.1", "localhost"],
    allowedOrigins: [],
    onAuthEvent: (e) => auth.push(e),
    edgeLink: link,
    ...server,
  });
  const port = await listen(http);
  cleanup.push(() => {
    link.close();
    return close(http);
  });
  return { link, port, events, auth };
}

function edge(port: number, options: Partial<EdgeClientOptions> = {}) {
  const client = new EdgeClient({
    gatewayUrl: `ws://127.0.0.1:${port}`,
    siteId: "acme-hq",
    version: "test",
    cores: ["core-1"],
    tools: ["qsys_status"],
    token: PLUGIN_TOKEN,
    run: async (tool, args) => ({ tool, args }),
    retryMs: 20,
    ...options,
  });
  cleanup.push(() => client.stop());
  client.start();
  return client;
}

let next = 0;
const request = (extra: Partial<EdgeRequest> = {}): EdgeRequest => ({
  requestId: `r${next++}`,
  siteId: "acme-hq",
  coreId: "core-1",
  tool: "qsys_status",
  args: { nameFilter: "x", coreId: "core-1" },
  ...extra,
});
const connected = (link: EdgeLink) => expect.poll(() => link.status("acme-hq", "core-1").edge).toBe("connected");

/** A raw socket, for edges that misbehave. */
function raw(port: number, headers: Record<string, string> = { Authorization: `Bearer ${PLUGIN_TOKEN}` }, path = "/edge/link") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  cleanup.push(() => ws.terminate());
  const frames: Record<string, unknown>[] = [];
  ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
  ws.on("error", () => {});
  const closed = new Promise<number>((r) => ws.on("close", r));
  const refused = new Promise<number>((r) => ws.on("unexpected-response", (_q, res) => r(res.statusCode!)));
  const opened = new Promise<void>((r) => ws.on("open", () => r()));
  return { ws, frames, closed, refused, opened, send: (m: unknown) => ws.send(typeof m === "string" ? m : JSON.stringify(m)) };
}
const hello = { type: "hello", protocol: 1, siteId: "acme-hq", version: "t", cores: ["core-1"], tools: ["qsys_status"] };

describe("edge link", () => {
  it("runs a request at the site and names the Core only once", async () => {
    const { link, port, events } = await gateway();
    expect(link.status("acme-hq", "core-1")).toEqual({ edge: "not_connected" });
    await expect(link.execute(request())).rejects.toThrow(/no edge serving/);
    const client = edge(port);
    await connected(link);
    expect(await link.execute(request())).toEqual({ tool: "qsys_status", args: { nameFilter: "x", coreId: "core-1" } });
    client.reportCore("core-1", "offline");
    await expect.poll(() => link.status("acme-hq", "core-1")).toEqual({ edge: "connected", core: "offline" });
    client.stop();
    await expect.poll(() => events.map((e) => e.event)).toEqual(["edge_connected", "edge_disconnected"]);
    expect(link.status("acme-hq", "core-1")).toEqual({ edge: "not_connected" });
  });

  it("refuses other sites, unserved Cores and tools the edge does not offer", async () => {
    const { link, port } = await gateway();
    edge(port);
    await connected(link);
    await expect(link.execute(request({ siteId: "other" }))).rejects.toThrow(/no edge serving/);
    await expect(link.execute(request({ coreId: "core-2" }))).rejects.toThrow(/no edge serving/);
    await expect(link.execute(request({ tool: "qsys_set_control" }))).rejects.toThrow(/does not offer qsys_set_control/);
  });

  it("passes on the edge's errors, and times out when it never answers", async () => {
    const { link, port } = await gateway({ requestTimeoutMs: 150, maxPending: 1 });
    let hang = false;
    edge(port, {
      run: () => (hang ? new Promise(() => {}) : Promise.reject(new EdgeToolError("core_offline", "Core did not answer"))),
    });
    await connected(link);
    await expect(link.execute(request())).rejects.toThrow("the edge reported core_offline: Core did not answer");
    hang = true;
    const slow = link.execute(request());
    await expect(link.execute(request())).rejects.toThrow(/busy/);
    await expect(slow).rejects.toThrow(/did not answer within/);
  });

  it("fails waiting requests when the link drops, then the edge reconnects", async () => {
    const { link, port } = await gateway();
    const states: string[] = [];
    edge(port, { run: () => new Promise(() => {}), onState: (s) => states.push(s) });
    await connected(link);
    const waiting = link.execute(request());
    link.close();
    await expect(waiting).rejects.toThrow(/dropped before it answered/);
    await expect.poll(() => states).toEqual(["connected", "disconnected", "connected"]);
  });

  it("refuses to open the socket without a valid edge credential", async () => {
    const { port, auth } = await gateway();
    expect(await raw(port, {}).refused).toBe(401);
    // A caller's token must not work as an edge's.
    expect(await raw(port, { Authorization: `Bearer ${CALLER_TOKEN}` }).refused).toBe(401);
    expect(await raw(port, { Authorization: `Bearer ${PLUGIN_TOKEN}`, Origin: "https://evil.example" }).refused).toBe(403);
    expect(await raw(port, undefined, "/mcp").refused).toBe(404);
    expect(auth.map((e) => e.reason)).toEqual(["missing_credentials", "unknown_credentials", "origin_not_allowed"]);
  });

  it("refuses the edge, and keeps running, when sign-ins can't be audited", async () => {
    const { port } = await gateway({}, [], {
      onAuthEvent: () => {
        throw new Error("disk full");
      },
    });
    expect(await raw(port).refused).toBe(500);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
  });

  it("closes edges that break the protocol", async () => {
    const { link, port } = await gateway({ helloTimeoutMs: 100 });
    const closeCode = async (...messages: unknown[]) => {
      const s = raw(port);
      await s.opened;
      messages.forEach(s.send);
      return s.closed;
    };
    expect(await closeCode()).toBe(4408);
    expect(await closeCode("not json")).toBe(4400);
    expect(await closeCode({ ...hello, siteId: "other-site" })).toBe(4403);
    expect(await closeCode({ ...hello, protocol: 2 })).toBe(4406);
    expect(await closeCode(hello, { type: "event", event: "core_state", coreId: "not-mine", state: "online" })).toBe(4400);
    expect(link.status("acme-hq", "core-1").edge).toBe("not_connected");
  });

  it("cuts off a peer that ignores the close, and settles waiting requests at shutdown", async () => {
    const { link, port, events } = await gateway();
    // A paused socket never reads, so it never answers the close frame.
    const ignoresClose = async (first: unknown) => {
      const s = raw(port);
      await s.opened;
      s.send(first);
      s.ws.pause();
      return s;
    };
    const sockets = (link as unknown as { wss: { clients: Set<unknown> } }).wss.clients;
    await ignoresClose({ ...hello, siteId: "other-site" });
    await expect.poll(() => sockets.size).toBe(1);
    await expect.poll(() => sockets.size, { timeout: 3000 }).toBe(0);

    await ignoresClose(hello);
    await connected(link);
    const waiting = link.execute(request());
    link.close();
    expect(link.status("acme-hq", "core-1")).toEqual({ edge: "not_connected" });
    await expect(waiting).rejects.toThrow(/dropped before it answered/);
    expect(events.at(-1)).toMatchObject({ event: "edge_disconnected", detail: "gateway stopping" });
    await expect.poll(() => sockets.size, { timeout: 3000 }).toBe(0);
  });

  it("fails a request at once when it can't be sent", async () => {
    const { link, port } = await gateway();
    edge(port);
    await connected(link);
    // The socket has started closing, but the gateway hasn't seen it end yet.
    for (const ws of (link as unknown as { wss: { clients: Set<WebSocket> } }).wss.clients) ws.close();
    await expect(link.execute(request())).rejects.toThrow(/could not send/);
  });

  it("drops an edge that stops sending heartbeats", async () => {
    const { link, port, events } = await gateway({ heartbeatSeconds: 0.05 });
    const s = raw(port);
    await s.opened;
    s.send(hello);
    await connected(link);
    expect(await s.closed).toBe(4410);
    expect(events.at(-1)).toMatchObject({ event: "edge_disconnected", detail: "heartbeat timeout" });
    // A live edge outlasts the same limit.
    edge(port);
    await connected(link);
    await new Promise((r) => setTimeout(r, 400));
    expect(link.status("acme-hq", "core-1").edge).toBe("connected");
  });

  it("keeps the newest connection of a credential", async () => {
    const { link, port } = await gateway();
    const old = raw(port);
    await old.opened;
    old.send(hello);
    await connected(link);
    edge(port);
    expect(await old.closed).toBe(4409);
    expect(await link.execute(request())).toMatchObject({ tool: "qsys_status" });
  });

  it("accepts an answer only from the connection that was asked", async () => {
    const OTHER = "other-token-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const { link, port } = await gateway({}, [{ id: "plugin-other", siteId: "other", kind: "plugin", tokenSha256: hashToken(OTHER) }]);
    const other = raw(port, { Authorization: `Bearer ${OTHER}` });
    await other.opened;
    other.send({ ...hello, siteId: "other" });
    const s = raw(port);
    await s.opened;
    s.send(hello);
    await connected(link);
    const waiting = link.execute(request({ requestId: "mine" }));
    await expect.poll(() => s.frames.at(-1)).toMatchObject({ type: "request", id: "mine", args: { nameFilter: "x" } });
    other.send({ type: "response", id: "mine", ok: true, result: "forged" });
    // The gateway has read the forged answer once it has recorded the state sent after it.
    other.send({ type: "event", event: "core_state", coreId: "core-1", state: "fault" });
    await expect.poll(() => link.status("other", "core-1")).toMatchObject({ core: "fault" });
    s.send({ type: "response", id: "mine", ok: true, result: "real" });
    expect(await waiting).toBe("real");
  });

  it("links a box over mutual TLS, prefers it over the plugin, and refuses an untrusted certificate", async () => {
    const boxEdge = { id: "box-acme-hq", siteId: "acme-hq", kind: "box", certFingerprint256: new X509Certificate(fixture("box.pem")).fingerprint256 };
    const { link, port, auth } = await gateway({}, [boxEdge], { tls: { cert: fixture("server.pem"), key: fixture("server.key"), ca: fixture("ca.pem") } });
    const ca = fixture("server.pem");
    const gatewayUrl = `wss://localhost:${port}`;
    edge(port, { gatewayUrl, tls: { ca }, run: async () => "plugin" });
    await connected(link);
    expect(await link.execute(request())).toBe("plugin");
    edge(port, { gatewayUrl, token: undefined, tls: { ca, cert: fixture("box.pem"), key: fixture("box.key") }, run: async () => "box" });
    await expect.poll(() => link.execute(request())).toBe("box");
    edge(port, { gatewayUrl, token: undefined, tls: { ca, cert: fixture("rogue.pem"), key: fixture("rogue.key") } });
    await expect.poll(() => auth.some((e) => e.reason === "untrusted_certificate")).toBe(true);
  });
});

describe("edge client checks", () => {
  it("refuses plain ws:// to another machine", () => {
    expect(() => edge(1, { gatewayUrl: "ws://gateway.example.com" })).toThrow(/wss/);
  });

  it("refuses expired, repeated and disallowed requests, using the gateway's clock", async () => {
    const { WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    cleanup.push(() => wss.close());
    await new Promise((r) => wss.on("listening", r));
    const answers: Record<string, any>[] = [];
    // The gateway's clock is an hour ahead of the site's.
    const at = (s: number) => new Date(Date.now() + 3_600_000 + s * 1000).toISOString();
    const base = { type: "request", coreId: "core-1", tool: "qsys_status", args: {}, expiresAt: at(20) };
    wss.on("connection", (ws) => {
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === "response") return answers.push(m);
        ws.send(JSON.stringify({ type: "welcome", protocol: 1, gatewayTime: at(0), heartbeatSeconds: 30 }));
        for (const r of [
          { ...base, id: "a" },
          { ...base, id: "a" },
          { ...base, id: "b", expiresAt: at(-5) },
          { ...base, id: "c", tool: "qsys_set_control" },
          { ...base, id: "d", coreId: "core-2" },
        ]) ws.send(JSON.stringify(r));
      });
    });
    edge((wss.address() as { port: number }).port);
    await expect.poll(() => answers.length).toBe(5);
    expect(answers.filter((a) => a.ok).map((a) => a.id)).toEqual(["a"]);
    expect(answers.filter((a) => !a.ok).map((a) => `${a.id} ${a.error.code}`).sort()).toEqual(["a refused", "b expired", "c refused", "d refused"]);
  });
});
