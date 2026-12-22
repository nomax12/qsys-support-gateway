import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { GatewayAuditEntry } from "../contract.js";
import type { EdgeLinkEvent } from "../edge/edgeLink.js";
import type { AuthEvent } from "../server.js";

/**
 * Append-only JSONL audit log (ROADMAP G0.4).
 *
 * One line per record, written synchronously so records are in order and survive a crash.
 * Files rotate by size (`audit.jsonl` → `audit.jsonl.1` … `audit.jsonl.<keep>`), and the file
 * is created readable by its owner only. Any field whose name looks like a secret is redacted
 * before writing, as a last line of defence: callers should never pass secrets at all.
 */
export type AuditRecord =
  | ({ type: "auth" } & AuthEvent)
  | ({ type: "action" } & GatewayAuditEntry)
  | { type: "system"; timestamp: string; event: "gateway_started" | "gateway_stopped"; version: string }
  | ({ type: "system"; timestamp: string } & EdgeLinkEvent);

export interface AuditLogOptions {
  path: string;
  /** Rotate when the current file would grow past this size. Default 10 MiB. */
  maxBytes?: number;
  /** Rotated files to keep. Default 5. */
  keep?: number;
}

const SECRET_KEY = /(authorization|password|passwd|secret|token|api[-_]?key|cookie)/i;
export const REDACTED = "[redacted]";

export class AuditLog {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly keep: number;

  constructor(options: AuditLogOptions) {
    this.path = options.path;
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.keep = Math.max(1, options.keep ?? 5);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.terminatePartialLine();
  }

  append(record: AuditRecord): void {
    const line = JSON.stringify(redact(record)) + "\n";
    if (this.currentSize() + Buffer.byteLength(line) > this.maxBytes && this.currentSize() > 0) this.rotate();
    appendFileSync(this.path, line, { encoding: "utf8", mode: 0o600 });
  }

  /** The newest records, oldest first, across the current and rotated files. */
  readRecent(limit: number): AuditRecord[] {
    const records: AuditRecord[] = [];
    for (let i = 0; i <= this.keep && records.length < limit; i++) {
      const file = i === 0 ? this.path : `${this.path}.${i}`;
      if (!existsSync(file)) break;
      const parsed: AuditRecord[] = [];
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line) continue;
        try {
          parsed.push(JSON.parse(line) as AuditRecord);
        } catch {
          // A line cut short by a crash; skip it rather than fail to read the log.
        }
      }
      records.unshift(...parsed.slice(-(limit - records.length)));
    }
    return records;
  }

  /**
   * After a crash mid-write the file can end without a newline. Close that line off so the next
   * record starts on its own line instead of being joined to the fragment and lost with it.
   */
  private terminatePartialLine(): void {
    const size = this.currentSize();
    if (size === 0) return;
    const fd = openSync(this.path, "r");
    try {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) appendFileSync(this.path, "\n");
    } finally {
      closeSync(fd);
    }
  }

  private currentSize(): number {
    try {
      return statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  private rotate(): void {
    rmSync(`${this.path}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      const from = `${this.path}.${i}`;
      if (existsSync(from)) renameSync(from, `${this.path}.${i + 1}`);
    }
    renameSync(this.path, `${this.path}.1`);
  }
}

/** Replace the value of any field whose name looks like a secret, at any depth. */
export function redact<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redact(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = SECRET_KEY.test(key) ? REDACTED : redact(v);
    return out as T;
  }
  return value;
}
