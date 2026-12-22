import { z } from "zod";

/**
 * Edge protocol, version 1 (docs/edge-protocol.md). JSON text frames over one outbound
 * WebSocket from the site to `/edge/link`. Unknown fields are ignored, so either side can
 * add optional ones without breaking the other.
 */
export const EDGE_PROTOCOL_VERSION = 1;
export const EDGE_LINK_PATH = "/edge/link";
/** Largest frame the gateway accepts. Component lists on big designs run to hundreds of kB. */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

const Id = z.string().min(1).max(128);

export const EdgeErrorCode = z.enum(["expired", "refused", "core_offline", "failed"]);
export type EdgeErrorCode = z.infer<typeof EdgeErrorCode>;

export const HelloSchema = z.object({
  type: z.literal("hello"),
  protocol: z.number().int(),
  siteId: Id,
  version: z.string().max(64),
  /** Core IDs this edge serves, as named in the gateway's tenant map. */
  cores: z.array(Id).min(1).max(200),
  /** Q-SYS-MCP tools this edge is willing to run. */
  tools: z.array(Id).max(200),
});
export type Hello = z.infer<typeof HelloSchema>;

export const CoreState = z.enum(["online", "fault", "offline"]);
export type CoreState = z.infer<typeof CoreState>;

export const EdgeMessageSchema = z.union([
  z.object({ type: z.literal("response"), id: Id, ok: z.literal(true), result: z.unknown() }),
  z.object({
    type: z.literal("response"),
    id: Id,
    ok: z.literal(false),
    error: z.object({ code: EdgeErrorCode, message: z.string().max(500) }),
  }),
  z.object({ type: z.literal("event"), event: z.literal("heartbeat") }),
  z.object({ type: z.literal("event"), event: z.literal("core_state"), coreId: Id, state: CoreState }),
]);
export type EdgeMessage = z.infer<typeof EdgeMessageSchema>;

export const WelcomeSchema = z.object({
  type: z.literal("welcome"),
  protocol: z.number().int(),
  /** The gateway's clock. Site clocks are often wrong, so edges judge `expiresAt` against this. */
  gatewayTime: z.string().datetime(),
  heartbeatSeconds: z.number().positive(),
});
export type Welcome = z.infer<typeof WelcomeSchema>;

export const RequestSchema = z.object({
  type: z.literal("request"),
  /** Single use: an edge refuses an ID it has already seen. */
  id: Id,
  coreId: Id,
  tool: Id,
  args: z.record(z.unknown()),
  expiresAt: z.string().datetime(),
});
export type GatewayRequest = z.infer<typeof RequestSchema>;

/** WebSocket close codes the gateway uses, besides the standard ones. */
export const CloseCode = {
  badMessage: 4400,
  siteMismatch: 4403,
  unsupportedProtocol: 4406,
  helloTimeout: 4408,
  replaced: 4409,
  heartbeatTimeout: 4410,
} as const;
