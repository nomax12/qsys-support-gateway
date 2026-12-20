import { appendFileSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog, REDACTED, redact, type AuditRecord } from "../src/audit/auditLog.js";
import { ActionTier } from "../src/contract.js";

const dir = () => mkdtempSync(join(tmpdir(), "gw-audit-"));
const auth = (n: number): AuditRecord => ({
  type: "auth",
  timestamp: `2026-12-20T00:00:${String(n).padStart(2, "0")}Z`,
  endpoint: "/mcp",
  ok: true,
  principalId: `caller-${n}`,
});

describe("AuditLog", () => {
  it("appends JSONL, creates the directory, and is owner-only", () => {
    const path = join(dir(), "nested", "audit.jsonl");
    const log = new AuditLog({ path });
    log.append(auth(1));
    log.append({
      type: "action",
      timestamp: "2026-12-20T00:00:02Z",
      caller: "agent-helpdesk",
      ticketId: "77",
      organizationId: "uni",
      coreId: "chapel-core",
      action: "control.set",
      tier: ActionTier.AllowlistedWrite,
      control: "Mixer.gain",
      oldValue: -12,
      newValue: -6,
      result: "pending",
    });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toMatchObject({ type: "action", oldValue: -12, newValue: -6 });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps records across a restart", () => {
    const path = join(dir(), "audit.jsonl");
    new AuditLog({ path }).append(auth(1));
    const reopened = new AuditLog({ path });
    reopened.append(auth(2));
    expect(reopened.readRecent(10).map((r) => (r as { principalId?: string }).principalId)).toEqual(["caller-1", "caller-2"]);
  });

  it("rotates by size, keeps the configured number of files, and reads across them", () => {
    const d = dir();
    const path = join(d, "audit.jsonl");
    const log = new AuditLog({ path, maxBytes: 300, keep: 2 });
    for (let i = 0; i < 20; i++) log.append(auth(i));
    expect(readdirSync(d).sort()).toEqual(["audit.jsonl", "audit.jsonl.1", "audit.jsonl.2"]);
    const recent = log.readRecent(4).map((r) => (r as { principalId?: string }).principalId);
    expect(recent).toEqual(["caller-16", "caller-17", "caller-18", "caller-19"]);
  });

  it("recovers from a line cut short by a crash", () => {
    const path = join(dir(), "audit.jsonl");
    new AuditLog({ path }).append(auth(1));
    appendFileSync(path, '{"type":"auth","timestamp":"2026-12-20T00:00:0'); // crash mid-write
    const reopened = new AuditLog({ path });
    reopened.append(auth(3));
    expect(reopened.readRecent(10).map((r) => (r as { principalId?: string }).principalId)).toEqual(["caller-1", "caller-3"]);
  });

  it("redacts secret-looking fields at any depth", () => {
    const path = join(dir(), "audit.jsonl");
    const log = new AuditLog({ path });
    log.append({ ...auth(1), detail: { headers: { Authorization: "Bearer abc", "x-api-key": "k" }, note: "fine" } } as unknown as AuditRecord);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("Bearer abc");
    expect(text).not.toContain('"k"');
    expect(text).toContain("fine");
  });
});

describe("redact", () => {
  it("leaves ordinary values alone", () => {
    expect(redact({ a: 1, list: [{ password: "p", b: 2 }] })).toEqual({ a: 1, list: [{ password: REDACTED, b: 2 }] });
  });
});
