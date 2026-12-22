export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface GatewayConfig {
  host: string;
  port: number;
  credentialsPath: string;
  tenantsPath: string;
  auditLogPath: string;
  supportPath?: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  tls?: { certPath: string; keyPath: string; clientCaPath?: string };
  /** TLS is terminated by a trusted reverse proxy in front of the gateway. */
  behindTlsProxy: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host) || /^127\./.test(host);
}

/**
 * Build the configuration from environment variables. Throws `ConfigError` with a message an
 * operator can act on; the gateway does not start on any error.
 *
 * | Variable | Default |
 * |---|---|
 * | `GATEWAY_HOST` | `127.0.0.1` |
 * | `GATEWAY_PORT` | `3180` |
 * | `GATEWAY_CREDENTIALS_PATH` | required |
 * | `GATEWAY_TENANTS_PATH` | required |
 * | `GATEWAY_SUPPORT_PATH` | none; without it, no ticket can be looked up |
 * | `GATEWAY_AUDIT_LOG_PATH` | `./data/audit.jsonl` |
 * | `GATEWAY_ALLOWED_HOSTS` | loopback names when bound to loopback; required otherwise |
 * | `GATEWAY_ALLOWED_ORIGINS` | none (every browser `Origin` is refused) |
 * | `GATEWAY_TLS_CERT`, `GATEWAY_TLS_KEY` | none |
 * | `GATEWAY_TLS_CLIENT_CA` | none; required when any box edge is configured |
 * | `GATEWAY_BEHIND_TLS_PROXY` | `false` |
 */
export function loadConfig(env: NodeJS.ProcessEnv): GatewayConfig {
  const host = env.GATEWAY_HOST?.trim() || "127.0.0.1";

  const portText = env.GATEWAY_PORT?.trim() || "3180";
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`GATEWAY_PORT must be an integer from 0 to 65535, got "${portText}"`);
  }

  const credentialsPath = env.GATEWAY_CREDENTIALS_PATH?.trim();
  if (!credentialsPath) {
    throw new ConfigError(
      "GATEWAY_CREDENTIALS_PATH is required: the gateway never runs without sign-in. " +
        "Create one with `npm run new-credential -- caller <id>` (see credentials.example.json).",
    );
  }

  const tenantsPath = env.GATEWAY_TENANTS_PATH?.trim();
  if (!tenantsPath) {
    throw new ConfigError(
      "GATEWAY_TENANTS_PATH is required: the gateway resolves every ticket to a tenant and its Cores (see tenants.example.json).",
    );
  }
  const auditLogPath = env.GATEWAY_AUDIT_LOG_PATH?.trim() || "./data/audit.jsonl";

  const supportPath = env.GATEWAY_SUPPORT_PATH?.trim() || undefined;

  const loopback = isLoopback(host);
  const allowedHosts = list(env.GATEWAY_ALLOWED_HOSTS);
  if (allowedHosts.length === 0) {
    if (!loopback) {
      throw new ConfigError(
        `GATEWAY_ALLOWED_HOSTS is required when binding to ${host}: list the host names clients use to reach the gateway.`,
      );
    }
    allowedHosts.push("localhost", "127.0.0.1", "[::1]");
  }

  const certPath = env.GATEWAY_TLS_CERT?.trim();
  const keyPath = env.GATEWAY_TLS_KEY?.trim();
  const clientCaPath = env.GATEWAY_TLS_CLIENT_CA?.trim() || undefined;
  if (Boolean(certPath) !== Boolean(keyPath)) {
    throw new ConfigError("GATEWAY_TLS_CERT and GATEWAY_TLS_KEY must be set together.");
  }
  if (clientCaPath && !certPath) {
    throw new ConfigError("GATEWAY_TLS_CLIENT_CA needs GATEWAY_TLS_CERT and GATEWAY_TLS_KEY.");
  }
  const tls = certPath && keyPath ? { certPath, keyPath, clientCaPath } : undefined;

  const behindTlsProxy = env.GATEWAY_BEHIND_TLS_PROXY?.trim().toLowerCase() === "true";
  if (!loopback && !tls && !behindTlsProxy) {
    throw new ConfigError(
      `Refusing to serve plain HTTP on ${host}. Set GATEWAY_TLS_CERT and GATEWAY_TLS_KEY, ` +
        "or set GATEWAY_BEHIND_TLS_PROXY=true when a trusted proxy terminates TLS.",
    );
  }

  return { host, port, credentialsPath, tenantsPath, auditLogPath, supportPath, allowedHosts, allowedOrigins: list(env.GATEWAY_ALLOWED_ORIGINS), tls, behindTlsProxy };
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
