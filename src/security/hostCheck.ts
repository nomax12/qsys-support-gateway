import type { IncomingHttpHeaders } from "node:http";

export type HostCheckResult = { ok: true } | { ok: false; reason: "host_not_allowed" | "origin_not_allowed" };

/**
 * DNS-rebinding protection.
 *
 * - `Host` must match an allowed host. An entry without a port (`gateway.example.com`)
 *   matches any port; an entry with a port (`gateway.example.com:8443`) matches only that port.
 * - `Origin`, when present, must exactly match an allowed origin (`https://portal.example.com`).
 *   Agents and connectors normally send no `Origin`; browsers always do, so with no allowed
 *   origins every browser request is refused.
 */
export function checkHostAndOrigin(
  headers: IncomingHttpHeaders,
  allowedHosts: readonly string[],
  allowedOrigins: readonly string[],
): HostCheckResult {
  const host = headers.host?.toLowerCase();
  if (!host || !allowedHosts.some((entry) => hostMatches(host, entry.toLowerCase()))) {
    return { ok: false, reason: "host_not_allowed" };
  }

  const origin = headers.origin;
  if (origin !== undefined) {
    const normalized = origin.toLowerCase().replace(/\/$/, "");
    if (!allowedOrigins.some((o) => o.toLowerCase().replace(/\/$/, "") === normalized)) {
      return { ok: false, reason: "origin_not_allowed" };
    }
  }
  return { ok: true };
}

function hostMatches(host: string, entry: string): boolean {
  if (host === entry) return true;
  if (hasPort(entry)) return false;
  return stripPort(host) === entry;
}

function hasPort(value: string): boolean {
  return value.startsWith("[") ? /\]:\d+$/.test(value) : /:\d+$/.test(value);
}

function stripPort(value: string): string {
  return hasPort(value) ? value.slice(0, value.lastIndexOf(":")) : value;
}
