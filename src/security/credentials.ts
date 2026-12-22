import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ActionTier } from "../contract.js";

/**
 * Credential store for the two kinds of principal that reach the gateway:
 *
 * - **Callers** (agents, support-tool connectors) sign in on `/mcp` with a bearer token.
 * - **Edges** (the on-site box or the connector plugin, see docs/adr/0001-edge-link.md)
 *   sign in on the edge endpoints. A plugin presents a bearer token; a box presents a
 *   client certificate. Every edge credential is bound to exactly one site.
 *
 * Tokens are never stored: the file holds their SHA-256, and presented tokens are hashed
 * and compared in constant time against every stored hash.
 */

const SHA256_HEX = /^[0-9a-f]{64}$/;
const FINGERPRINT_256 = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
/** RFC 6750 b64token, at least 32 characters. */
const BEARER = /^Bearer ([A-Za-z0-9._~+/-]{32,}=*)$/;

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/, "letters, digits, '.', '_' and '-' only");

const CallerSchema = z
  .object({
    id: Id,
    tokenSha256: z.string().regex(SHA256_HEX, "64 lowercase hex characters"),
    /** Highest action tier this caller may request. Read-only (1) unless raised. */
    maxTier: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
  })
  .strict();

const PluginEdgeSchema = z
  .object({
    id: Id,
    siteId: Id,
    kind: z.literal("plugin"),
    tokenSha256: z.string().regex(SHA256_HEX, "64 lowercase hex characters"),
  })
  .strict();

const BoxEdgeSchema = z
  .object({
    id: Id,
    siteId: Id,
    kind: z.literal("box"),
    certFingerprint256: z
      .string()
      .transform((s) => s.toUpperCase())
      .pipe(z.string().regex(FINGERPRINT_256, "SHA-256 fingerprint as AB:CD:… (32 bytes)")),
  })
  .strict();

const CredentialFileSchema = z
  .object({
    callers: z.array(CallerSchema).min(1, "at least one caller is required"),
    edges: z.array(z.discriminatedUnion("kind", [PluginEdgeSchema, BoxEdgeSchema])).default([]),
  })
  .strict();

export interface Caller {
  id: string;
  maxTier: ActionTier;
}

export type EdgeCredential =
  | { id: string; siteId: string; kind: "plugin" }
  | { id: string; siteId: string; kind: "box" };

export type AuthFailure =
  | "missing_credentials"
  | "malformed_credentials"
  | "unknown_credentials"
  | "untrusted_certificate"
  | "site_mismatch";

export type AuthResult<T> = { ok: true; principal: T } | { ok: false; reason: AuthFailure };

/** What the TLS layer saw of the peer's client certificate, if anything. */
export interface PeerCertificate {
  /** True only when the certificate chains to the configured client CA. */
  authorized: boolean;
  fingerprint256?: string;
}

export interface EdgeAuthInput {
  authorization?: string;
  peerCertificate?: PeerCertificate;
  /** The site the edge says it serves. It must match the credential's bound site. */
  claimedSiteId: string;
}

interface HashedEntry<T> {
  hash: Buffer;
  principal: T;
}

export class CredentialStore {
  private readonly callers: HashedEntry<Caller>[];
  private readonly pluginEdges: HashedEntry<EdgeCredential>[];
  private readonly boxEdges: Map<string, EdgeCredential>;

  private constructor(file: z.infer<typeof CredentialFileSchema>) {
    const ids = new Set<string>();
    const hashes = new Set<string>();
    const claimId = (id: string) => {
      if (ids.has(id)) throw new Error(`duplicate credential id "${id}"`);
      ids.add(id);
    };
    const claimHash = (hash: string, id: string) => {
      if (hashes.has(hash)) throw new Error(`credential "${id}" reuses a token hash; every token must be unique`);
      hashes.add(hash);
    };

    this.callers = file.callers.map((c) => {
      claimId(c.id);
      claimHash(c.tokenSha256, c.id);
      return { hash: Buffer.from(c.tokenSha256, "hex"), principal: { id: c.id, maxTier: c.maxTier as ActionTier } };
    });

    this.pluginEdges = [];
    this.boxEdges = new Map();
    for (const e of file.edges) {
      claimId(e.id);
      if (e.kind === "plugin") {
        claimHash(e.tokenSha256, e.id);
        this.pluginEdges.push({
          hash: Buffer.from(e.tokenSha256, "hex"),
          principal: { id: e.id, siteId: e.siteId, kind: "plugin" },
        });
      } else {
        if (this.boxEdges.has(e.certFingerprint256)) {
          throw new Error(`credential "${e.id}" reuses a certificate fingerprint`);
        }
        this.boxEdges.set(e.certFingerprint256, { id: e.id, siteId: e.siteId, kind: "box" });
      }
    }
  }

  /** Parse and validate credential data. Throws with a readable message on any problem. */
  static fromJson(data: unknown): CredentialStore {
    const parsed = CredentialFileSchema.safeParse(data);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      throw new Error(`invalid credentials: ${detail}`);
    }
    return new CredentialStore(parsed.data);
  }

  static fromFile(path: string): CredentialStore {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      throw new Error(`cannot read credentials file ${path}: ${(err as Error).message}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      throw new Error(`credentials file ${path} is not valid JSON: ${(err as Error).message}`);
    }
    return CredentialStore.fromJson(data);
  }

  /** Caller IDs, so the tenant map can be checked for typos. */
  callerIds(): string[] {
    return this.callers.map((c) => c.principal.id);
  }

  /** Site IDs named by edge credentials. Each must exist in the tenant map. */
  edgeSiteIds(): string[] {
    return [...this.pluginEdges.map((e) => e.principal.siteId), ...[...this.boxEdges.values()].map((e) => e.siteId)];
  }

  /** True when any edge signs in with a client certificate, so TLS with a client CA is required. */
  get hasBoxEdges(): boolean {
    return this.boxEdges.size > 0;
  }

  /** Authenticate a caller from its `Authorization` header. Edge tokens are not accepted here. */
  authenticateCaller(authorization: string | undefined): AuthResult<Caller> {
    const token = parseBearer(authorization);
    if (!token.ok) return token;
    const caller = findByHash(this.callers, token.principal);
    return caller ? { ok: true, principal: caller } : { ok: false, reason: "unknown_credentials" };
  }

  /**
   * Authenticate an edge. A bearer token is checked against plugin credentials; otherwise a
   * client certificate is checked against box credentials. Either way the credential's bound
   * site must equal the claimed site, so one site can never act as another.
   */
  authenticateEdge(input: EdgeAuthInput): AuthResult<EdgeCredential> {
    const edge = this.identifyEdge(input);
    if (edge.ok && edge.principal.siteId !== input.claimedSiteId) return { ok: false, reason: "site_mismatch" };
    return edge;
  }

  /** Find whose edge credential this is. The caller must still check the site the edge claims. */
  identifyEdge(input: Omit<EdgeAuthInput, "claimedSiteId">): AuthResult<EdgeCredential> {
    let edge: EdgeCredential | undefined;

    if (input.authorization !== undefined) {
      const token = parseBearer(input.authorization);
      if (!token.ok) return token;
      edge = findByHash(this.pluginEdges, token.principal);
    } else if (input.peerCertificate?.fingerprint256) {
      if (!input.peerCertificate.authorized) return { ok: false, reason: "untrusted_certificate" };
      edge = this.boxEdges.get(input.peerCertificate.fingerprint256.toUpperCase());
    } else {
      return { ok: false, reason: "missing_credentials" };
    }

    return edge ? { ok: true, principal: edge } : { ok: false, reason: "unknown_credentials" };
  }
}

/** SHA-256 of a token, as stored in the credentials file. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function parseBearer(authorization: string | undefined): AuthResult<string> {
  if (authorization === undefined || authorization === "") return { ok: false, reason: "missing_credentials" };
  const match = BEARER.exec(authorization);
  return match ? { ok: true, principal: match[1]! } : { ok: false, reason: "malformed_credentials" };
}

/** Compare against every entry without stopping early, so timing doesn't reveal which matched. */
function findByHash<T>(entries: HashedEntry<T>[], token: string): T | undefined {
  const presented = createHash("sha256").update(token, "utf8").digest();
  let found: T | undefined;
  for (const entry of entries) {
    if (timingSafeEqual(entry.hash, presented) && found === undefined) found = entry.principal;
  }
  return found;
}
