import { describe, expect, it } from "vitest";
import { checkHostAndOrigin } from "../src/security/hostCheck.js";

const hosts = ["gateway.example.com", "127.0.0.1:3180", "[::1]"];

describe("checkHostAndOrigin", () => {
  it("matches hosts with and without ports", () => {
    expect(checkHostAndOrigin({ host: "gateway.example.com" }, hosts, [])).toEqual({ ok: true });
    expect(checkHostAndOrigin({ host: "Gateway.Example.com:8443" }, hosts, [])).toEqual({ ok: true });
    expect(checkHostAndOrigin({ host: "127.0.0.1:3180" }, hosts, [])).toEqual({ ok: true });
    expect(checkHostAndOrigin({ host: "[::1]:9000" }, hosts, [])).toEqual({ ok: true });
  });

  it("refuses foreign, missing and wrong-port hosts", () => {
    expect(checkHostAndOrigin({ host: "evil.example.net" }, hosts, [])).toEqual({ ok: false, reason: "host_not_allowed" });
    expect(checkHostAndOrigin({}, hosts, [])).toEqual({ ok: false, reason: "host_not_allowed" });
    expect(checkHostAndOrigin({ host: "127.0.0.1:9999" }, hosts, [])).toEqual({ ok: false, reason: "host_not_allowed" });
    expect(checkHostAndOrigin({ host: "gateway.example.com.evil.net" }, hosts, [])).toEqual({
      ok: false,
      reason: "host_not_allowed",
    });
  });

  it("refuses any Origin unless it is allowed", () => {
    const h = { host: "gateway.example.com" };
    expect(checkHostAndOrigin({ ...h, origin: "https://evil.example.net" }, hosts, [])).toEqual({
      ok: false,
      reason: "origin_not_allowed",
    });
    expect(checkHostAndOrigin({ ...h, origin: "https://portal.example.com" }, hosts, ["https://portal.example.com/"])).toEqual({
      ok: true,
    });
  });
});
