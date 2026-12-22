import type http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { EdgeNotConnectedError, type CoreLinkStatus, type EdgeExecutor, type EdgeRequest } from "../actions/actionGateway.js";
import type { EdgeCredential } from "../security/credentials.js";
import {
  CloseCode,
  EDGE_PROTOCOL_VERSION,
  EdgeMessageSchema,
  HelloSchema,
  MAX_FRAME_BYTES,
  type CoreState,
  type GatewayRequest,
  type Hello,
  type Welcome,
} from "./protocol.js";

export interface EdgeLinkEvent {
  event: "edge_connected" | "edge_disconnected";
  edgeId: string;
  siteId: string;
  detail?: string;
}

export interface EdgeLinkOptions {
  onEvent?: (event: EdgeLinkEvent) => void;
  requestTimeoutMs?: number;
  helloTimeoutMs?: number;
  /** An edge is dropped after three intervals without a message. */
  heartbeatSeconds?: number;
  /** Requests in flight per edge, so one slow site can't pile up work. */
  maxPending?: number;
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface Connection {
  edge: EdgeCredential;
  hello: Hello;
  ws: WebSocket;
  pending: Map<string, Pending>;
  coreStates: Map<string, CoreState>;
}

/**
 * The gateway end of the edge link (ROADMAP G0.6, docs/adr/0001-edge-link.md).
 *
 * The HTTP server signs an edge in before the WebSocket opens, so every socket here already
 * belongs to one credential and one site. Requests are routed by the site in the tenant map,
 * and an answer is only accepted on the connection its request was sent on.
 */
export class EdgeLink implements EdgeExecutor {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  private readonly connections = new Map<string, Connection>();
  private readonly requestTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly heartbeatSeconds: number;
  private readonly maxPending: number;

  constructor(private readonly options: EdgeLinkOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
    this.heartbeatSeconds = options.heartbeatSeconds ?? 30;
    this.maxPending = options.maxPending ?? 32;
  }

  /** Take over an upgrade request from an edge that has already signed in. */
  accept(req: http.IncomingMessage, socket: Duplex, head: Buffer, edge: EdgeCredential): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.open(ws, edge));
  }

  status(siteId: string, coreId: string): CoreLinkStatus {
    const connection = this.find(siteId, coreId);
    if (!connection) return { edge: "not_connected" };
    return { edge: "connected", core: connection.coreStates.get(coreId) ?? "unknown" };
  }

  async execute(request: EdgeRequest): Promise<unknown> {
    const connection = this.find(request.siteId, request.coreId, request.tool);
    if (!connection) {
      if (this.find(request.siteId, request.coreId)) throw new Error(`the edge at site "${request.siteId}" does not offer ${request.tool}`);
      throw new EdgeNotConnectedError(`no edge serving Core "${request.coreId}" is connected for site "${request.siteId}"`);
    }
    if (connection.pending.size >= this.maxPending) throw new Error(`the edge at site "${request.siteId}" is busy; try again shortly`);

    // The Core travels once, outside `args`, so the edge can't check one Core and act on another.
    const { coreId: _core, ...args } = request.args;
    const frame: GatewayRequest = {
      type: "request",
      id: request.requestId,
      coreId: request.coreId,
      tool: request.tool,
      args,
      expiresAt: new Date(Date.now() + this.requestTimeoutMs).toISOString(),
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(request.requestId);
        reject(new Error(`the edge at site "${request.siteId}" did not answer within ${this.requestTimeoutMs / 1000} s`));
      }, this.requestTimeoutMs);
      connection.pending.set(request.requestId, { resolve, reject, timer });
      connection.ws.send(JSON.stringify(frame), (err) => {
        if (!err || !connection.pending.delete(request.requestId)) return;
        clearTimeout(timer);
        reject(new Error(`could not send to the edge at site "${request.siteId}": ${err.message}`));
      });
    });
  }

  /** Drop every edge, for shutdown. Edges reconnect on their own. */
  close(): void {
    for (const connection of [...this.connections.values()]) this.drop(connection, "gateway stopping");
    for (const ws of this.wss.clients) hangUp(ws, 1001, "gateway stopping");
  }

  /** The connection for a Core. A box is preferred over a connector plugin at the same site. */
  private find(siteId: string, coreId: string, tool?: string): Connection | undefined {
    return [...this.connections.values()]
      .filter((c) => c.edge.siteId === siteId && c.hello.cores.includes(coreId) && (!tool || c.hello.tools.includes(tool)))
      .sort((a, b) => Number(a.edge.kind === "plugin") - Number(b.edge.kind === "plugin"))[0];
  }

  private open(ws: WebSocket, edge: EdgeCredential): void {
    let connection: Connection | undefined;
    let timer = setTimeout(() => hangUp(ws, CloseCode.helloTimeout, "no hello"), this.helloTimeoutMs);
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (connection) this.drop(connection, "heartbeat timeout");
        hangUp(ws, CloseCode.heartbeatTimeout, "no heartbeat");
      }, this.heartbeatSeconds * 3000);
    };

    ws.on("error", () => ws.terminate());
    ws.on("close", (code, reason) => {
      clearTimeout(timer);
      if (connection) this.drop(connection, `closed ${code}${reason.length > 0 ? ` ${reason.toString("utf8")}` : ""}`);
    });
    ws.on("message", (data, isBinary) => {
      if (ws.readyState !== ws.OPEN) return;
      const message = isBinary ? undefined : parse(data);
      if (connection) {
        if (!this.receive(connection, message)) {
          // Stop sending it work now, not when the close handshake ends.
          this.drop(connection, "invalid message");
          return hangUp(ws, CloseCode.badMessage, "invalid message");
        }
        return alive();
      }

      const hello = HelloSchema.safeParse(message);
      if (!hello.success) return hangUp(ws, CloseCode.badMessage, "expected hello");
      if (hello.data.protocol !== EDGE_PROTOCOL_VERSION) {
        return hangUp(ws, CloseCode.unsupportedProtocol, `gateway speaks protocol ${EDGE_PROTOCOL_VERSION}`);
      }
      if (hello.data.siteId !== edge.siteId) return hangUp(ws, CloseCode.siteMismatch, "credential belongs to another site");

      // After a network drop the old socket can look open for a while, so the newest one wins.
      const previous = this.connections.get(edge.id);
      if (previous) {
        this.drop(previous, "replaced");
        hangUp(previous.ws, CloseCode.replaced, "replaced by a newer connection");
      }
      connection = { edge, hello: hello.data, ws, pending: new Map(), coreStates: new Map() };
      this.connections.set(edge.id, connection);
      const welcome: Welcome = {
        type: "welcome",
        protocol: EDGE_PROTOCOL_VERSION,
        gatewayTime: new Date().toISOString(),
        heartbeatSeconds: this.heartbeatSeconds,
      };
      ws.send(JSON.stringify(welcome));
      alive();
      this.options.onEvent?.({ event: "edge_connected", edgeId: edge.id, siteId: edge.siteId });
    });
  }

  /** Returns false when the message breaks the protocol. */
  private receive(connection: Connection, raw: unknown): boolean {
    const parsed = EdgeMessageSchema.safeParse(raw);
    if (!parsed.success) return false;
    const message = parsed.data;
    if (message.type === "event") {
      if (message.event === "core_state") {
        if (!connection.hello.cores.includes(message.coreId)) return false;
        connection.coreStates.set(message.coreId, message.state);
      }
      return true;
    }
    // An unknown ID is normal: the answer to a request that has already timed out.
    const pending = connection.pending.get(message.id);
    if (pending) {
      connection.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(`the edge reported ${message.error.code}: ${message.error.message}`));
    }
    return true;
  }

  private drop(connection: Connection, detail: string): void {
    if (this.connections.get(connection.edge.id) !== connection) return;
    this.connections.delete(connection.edge.id);
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`the link to site "${connection.edge.siteId}" dropped before it answered`));
    }
    connection.pending.clear();
    this.options.onEvent?.({ event: "edge_disconnected", edgeId: connection.edge.id, siteId: connection.edge.siteId, detail });
  }
}

/** Close a socket, and cut it off if the peer doesn't answer: a silent or hostile one never will. */
function hangUp(ws: WebSocket, code: number, reason: string): void {
  ws.close(code, reason);
  setTimeout(() => ws.terminate(), 1000).unref();
}

function parse(data: RawData): unknown {
  try {
    return JSON.parse(data.toString());
  } catch {
    return undefined;
  }
}
