import { describe, expect, it } from "vitest";
import { CredentialStore, hashToken } from "../src/security/credentials.js";
import { CALLER_TOKEN, PLUGIN_TOKEN, credentialData } from "./helpers.js";

const FP = "AA:".repeat(31) + "AA";
const OTHER_FP = "BB:".repeat(31) + "BB";
const store = CredentialStore.fromJson(
  credentialData([{ id: "box-acme-hq", siteId: "acme-hq", kind: "box", certFingerprint256: FP.toLowerCase() }]),
);

describe("CredentialStore validation", () => {
  it("requires at least one caller", () => {
    expect(() => CredentialStore.fromJson({ callers: [] })).toThrow(/at least one caller/);
  });

  it("rejects unknown fields and bad hashes", () => {
    expect(() => CredentialStore.fromJson({ callers: [{ id: "a", tokenSha256: "abc" }] })).toThrow(/tokenSha256/);
    expect(() =>
      CredentialStore.fromJson({ callers: [{ id: "a", tokenSha256: hashToken("x"), token: "plain" }] }),
    ).toThrow(/invalid credentials/);
  });

  it("rejects duplicate ids, reused tokens and reused fingerprints", () => {
    const h = hashToken("x");
    expect(() =>
      CredentialStore.fromJson({ callers: [{ id: "a", tokenSha256: h }, { id: "a", tokenSha256: hashToken("y") }] }),
    ).toThrow(/duplicate credential id/);
    expect(() =>
      CredentialStore.fromJson({
        callers: [{ id: "a", tokenSha256: h }],
        edges: [{ id: "p", siteId: "s", kind: "plugin", tokenSha256: h }],
      }),
    ).toThrow(/reuses a token hash/);
    expect(() =>
      CredentialStore.fromJson({
        callers: [{ id: "a", tokenSha256: h }],
        edges: [
          { id: "b1", siteId: "s1", kind: "box", certFingerprint256: FP },
          { id: "b2", siteId: "s2", kind: "box", certFingerprint256: FP },
        ],
      }),
    ).toThrow(/reuses a certificate fingerprint/);
  });

  it("reports whether box edges exist", () => {
    expect(store.hasBoxEdges).toBe(true);
    expect(CredentialStore.fromJson(credentialData()).hasBoxEdges).toBe(false);
  });
});

describe("authenticateCaller", () => {
  it("accepts a known caller token", () => {
    expect(store.authenticateCaller(`Bearer ${CALLER_TOKEN}`)).toEqual({ ok: true, principal: { id: "agent-helpdesk", maxTier: 1 } });
  });

  it("refuses missing, malformed and unknown tokens", () => {
    expect(store.authenticateCaller(undefined)).toEqual({ ok: false, reason: "missing_credentials" });
    expect(store.authenticateCaller("Basic dXNlcjpwYXNz")).toEqual({ ok: false, reason: "malformed_credentials" });
    expect(store.authenticateCaller("Bearer short")).toEqual({ ok: false, reason: "malformed_credentials" });
    expect(store.authenticateCaller(`Bearer ${"z".repeat(43)}`)).toEqual({ ok: false, reason: "unknown_credentials" });
  });

  it("does not accept an edge token as a caller", () => {
    expect(store.authenticateCaller(`Bearer ${PLUGIN_TOKEN}`)).toEqual({ ok: false, reason: "unknown_credentials" });
  });
});

describe("caller tiers", () => {
  it("defaults to Tier 1 and accepts an explicit maxTier", () => {
    const s = CredentialStore.fromJson({ callers: [{ id: "tech", tokenSha256: hashToken(CALLER_TOKEN), maxTier: 2 }] });
    expect(s.authenticateCaller(`Bearer ${CALLER_TOKEN}`)).toEqual({ ok: true, principal: { id: "tech", maxTier: 2 } });
    expect(() => CredentialStore.fromJson({ callers: [{ id: "x", tokenSha256: hashToken("y"), maxTier: 4 }] })).toThrow(/maxTier/);
  });
});

describe("authenticateEdge", () => {
  it("accepts a plugin token for its own site", () => {
    const r = store.authenticateEdge({ authorization: `Bearer ${PLUGIN_TOKEN}`, claimedSiteId: "acme-hq" });
    expect(r).toEqual({ ok: true, principal: { id: "plugin-acme-hq", siteId: "acme-hq", kind: "plugin" } });
  });

  it("refuses a plugin token claiming another site", () => {
    const r = store.authenticateEdge({ authorization: `Bearer ${PLUGIN_TOKEN}`, claimedSiteId: "globex-1" });
    expect(r).toEqual({ ok: false, reason: "site_mismatch" });
  });

  it("does not accept a caller token as an edge", () => {
    const r = store.authenticateEdge({ authorization: `Bearer ${CALLER_TOKEN}`, claimedSiteId: "acme-hq" });
    expect(r).toEqual({ ok: false, reason: "unknown_credentials" });
  });

  it("accepts a trusted box certificate for its own site", () => {
    const r = store.authenticateEdge({ peerCertificate: { authorized: true, fingerprint256: FP }, claimedSiteId: "acme-hq" });
    expect(r).toEqual({ ok: true, principal: { id: "box-acme-hq", siteId: "acme-hq", kind: "box" } });
  });

  it("refuses untrusted, unknown and mismatched box certificates", () => {
    expect(
      store.authenticateEdge({ peerCertificate: { authorized: false, fingerprint256: FP }, claimedSiteId: "acme-hq" }),
    ).toEqual({ ok: false, reason: "untrusted_certificate" });
    expect(
      store.authenticateEdge({ peerCertificate: { authorized: true, fingerprint256: OTHER_FP }, claimedSiteId: "acme-hq" }),
    ).toEqual({ ok: false, reason: "unknown_credentials" });
    expect(
      store.authenticateEdge({ peerCertificate: { authorized: true, fingerprint256: FP }, claimedSiteId: "globex-1" }),
    ).toEqual({ ok: false, reason: "site_mismatch" });
  });

  it("refuses an edge with no credentials", () => {
    expect(store.authenticateEdge({ claimedSiteId: "acme-hq" })).toEqual({ ok: false, reason: "missing_credentials" });
  });
});
