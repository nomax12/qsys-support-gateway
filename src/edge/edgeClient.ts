import { WebSocket, type RawData } from "ws";
import {
  EDGE_LINK_PATH,
  EDGE_PROTOCOL_VERSION,
  RequestSchema,
  WelcomeSchema,
  type CoreState,
  type EdgeErrorCode,
  type EdgeMessage,
  type GatewayRequest,
  type Hello,
} from "./protocol.js";

/** Throw from a handler to choose the error code the gateway sees. */
export class EdgeToolError extends Error {
  constructor(readonly code: EdgeErrorCode, message: string) {
    super(message);
  }
}

export interface EdgeClientOptions {
  /** Gateway base URL, `wss://…`. Plain `ws://` is accepted for loopback only. */
  gatewayUrl: string;
  siteId: string;
  version: string;
  cores: string[];
  /** The only tools this site runs, whatever the gateway asks for. */
  tools: string[];
  /** Runs one tool. `args` already carries the checked `coreId`. */
  run: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  token?: string;
  tls?: { cert?: string | Buffer; key?: string | Buffer; ca?: string | Buffer };
  onState?: (state: "connected" | "disconnected", detail: string) => void;
  /** First reconnect delay. It doubles up to a minute, with jitter. */
  retryMs?: number;
}

const STABLE_MS = 60_000;
const MAX_RETRY_MS = 60_000;

/**
 * Reference implementation of the site end of the edge link. The development edge uses it,
 * and Q-SYS-MCP 5.16 should behave the same way.
 */
export class EdgeClient {
  private ws?: WebSocket;
  private stopped = false;
  private attempts = 0;
  private retry?: NodeJS.Timeout;
  /** Gateway clock minus ours. */
  private clockOffsetMs = 0;
  private readonly seen = new Map<string, number>();
  private readonly url: string;

  constructor(private readonly options: EdgeClientOptions) {
    const url = new URL(EDGE_LINK_PATH, options.gatewayUrl);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "wss:" && !(url.protocol === "ws:" && loopback)) {
      throw new Error("the gateway URL must be wss:// (ws:// works for loopback only)");
    }
    this.url = url.href;
  }

  start(): void {
    const ws = new WebSocket(this.url, {
      ...this.options.tls,
      headers: this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {},
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
      maxPayload: 1024 * 1024,
    });
    this.ws = ws;
    let beat: NodeJS.Timeout | undefined;
    let welcomedAt = 0;
    let problem = "";

    ws.on("open", () => {
      const { siteId, version, cores, tools } = this.options;
      const hello: Hello = { type: "hello", protocol: EDGE_PROTOCOL_VERSION, siteId, version, cores, tools };
      ws.send(JSON.stringify(hello));
    });
    ws.on("error", (err) => (problem = err.message));
    ws.on("message", (data) => {
      const message = parse(data);
      if (!welcomedAt) {
        const welcome = WelcomeSchema.safeParse(message);
        if (!welcome.success || welcome.data.protocol !== EDGE_PROTOCOL_VERSION) return ws.close(4400, "expected welcome");
        welcomedAt = Date.now();
        this.clockOffsetMs = Date.parse(welcome.data.gatewayTime) - welcomedAt;
        beat = setInterval(() => {
          this.send(ws, { type: "event", event: "heartbeat" });
          // A dead network gives no error for minutes, so also check that the gateway answers.
          if (!answered) return ws.terminate();
          answered = false;
          ws.ping();
        }, welcome.data.heartbeatSeconds * 1000);
        this.options.onState?.("connected", this.url);
        return;
      }
      const request = RequestSchema.safeParse(message);
      if (request.success) void this.handle(ws, request.data);
    });
    let answered = true;
    ws.on("pong", () => (answered = true));
    ws.on("close", (code, reason) => {
      clearInterval(beat);
      if (this.stopped) return;
      this.options.onState?.("disconnected", problem || `${code} ${reason.toString("utf8")}`.trim());
      // Only a link that lasted resets the delay, so a refused edge doesn't hammer the gateway.
      if (welcomedAt && Date.now() - welcomedAt > STABLE_MS) this.attempts = 0;
      const ceiling = Math.min(MAX_RETRY_MS, (this.options.retryMs ?? 1000) * 2 ** this.attempts++);
      this.retry = setTimeout(() => this.start(), ceiling * (0.5 + Math.random() / 2));
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.ws?.close(1000);
  }

  reportCore(coreId: string, state: CoreState): void {
    if (this.ws) this.send(this.ws, { type: "event", event: "core_state", coreId, state });
  }

  private async handle(ws: WebSocket, request: GatewayRequest): Promise<void> {
    const fail = (code: EdgeErrorCode, message: string) =>
      this.send(ws, { type: "response", id: request.id, ok: false, error: { code, message: message.slice(0, 500) } });

    const now = Date.now() + this.clockOffsetMs;
    const expiresAt = Date.parse(request.expiresAt);
    if (expiresAt <= now) return fail("expired", "the request arrived after it expired");
    for (const [id, expiry] of this.seen) if (expiry <= now) this.seen.delete(id);
    if (this.seen.has(request.id)) return fail("refused", "request ID already used");
    this.seen.set(request.id, expiresAt);
    if (!this.options.tools.includes(request.tool)) return fail("refused", `${request.tool} is not allowed at this site`);
    if (!this.options.cores.includes(request.coreId)) return fail("refused", "this edge does not serve that Core");

    try {
      const result = await this.options.run(request.tool, { ...request.args, coreId: request.coreId });
      this.send(ws, { type: "response", id: request.id, ok: true, result: result ?? null });
    } catch (err) {
      fail(err instanceof EdgeToolError ? err.code : "failed", (err as Error).message);
    }
  }

  private send(ws: WebSocket, message: EdgeMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  }
}

function parse(data: RawData): unknown {
  try {
    return JSON.parse(data.toString());
  } catch {
    return undefined;
  }
}
