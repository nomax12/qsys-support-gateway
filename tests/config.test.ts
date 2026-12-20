import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

const base = { GATEWAY_CREDENTIALS_PATH: "/etc/gateway/credentials.json", GATEWAY_TENANTS_PATH: "/etc/gateway/tenants.json" };

describe("loadConfig", () => {
  it("refuses to start without a credentials file", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow(/never runs without sign-in/);
  });

  it("refuses to start without a tenant map", () => {
    expect(() => loadConfig({ GATEWAY_CREDENTIALS_PATH: "/c.json" })).toThrow(/GATEWAY_TENANTS_PATH is required/);
  });

  it("defaults to loopback with loopback host names", () => {
    const c = loadConfig(base);
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(3180);
    expect(c.allowedHosts).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(c.allowedOrigins).toEqual([]);
    expect(c.tls).toBeUndefined();
    expect(c.auditLogPath).toBe("./data/audit.jsonl");
  });

  it("requires allowed hosts and TLS off loopback", () => {
    expect(() => loadConfig({ ...base, GATEWAY_HOST: "0.0.0.0" })).toThrow(/GATEWAY_ALLOWED_HOSTS is required/);
    expect(() => loadConfig({ ...base, GATEWAY_HOST: "0.0.0.0", GATEWAY_ALLOWED_HOSTS: "gw.example.com" })).toThrow(
      /Refusing to serve plain HTTP/,
    );
    const proxied = loadConfig({
      ...base,
      GATEWAY_HOST: "0.0.0.0",
      GATEWAY_ALLOWED_HOSTS: "gw.example.com, gw2.example.com",
      GATEWAY_BEHIND_TLS_PROXY: "true",
    });
    expect(proxied.allowedHosts).toEqual(["gw.example.com", "gw2.example.com"]);
    const tls = loadConfig({
      ...base,
      GATEWAY_HOST: "0.0.0.0",
      GATEWAY_ALLOWED_HOSTS: "gw.example.com",
      GATEWAY_TLS_CERT: "/c.pem",
      GATEWAY_TLS_KEY: "/k.pem",
      GATEWAY_TLS_CLIENT_CA: "/ca.pem",
    });
    expect(tls.tls).toEqual({ certPath: "/c.pem", keyPath: "/k.pem", clientCaPath: "/ca.pem" });
  });

  it("rejects incomplete TLS settings and bad ports", () => {
    expect(() => loadConfig({ ...base, GATEWAY_TLS_CERT: "/c.pem" })).toThrow(/must be set together/);
    expect(() => loadConfig({ ...base, GATEWAY_TLS_CLIENT_CA: "/ca.pem" })).toThrow(/needs GATEWAY_TLS_CERT/);
    expect(() => loadConfig({ ...base, GATEWAY_PORT: "70000" })).toThrow(/GATEWAY_PORT/);
  });
});
