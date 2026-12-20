#!/usr/bin/env node
import { randomBytes, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { hashToken } from "../security/credentials.js";

const USAGE = `Usage:
  npm run new-credential -- caller <id>
  npm run new-credential -- plugin <id> <siteId>
  npm run new-credential -- box <id> <siteId> <client-cert.pem>

Prints the JSON entry to add to the credentials file. For callers and plugins it also prints
the token once: give it to the caller or site and do not store it anywhere else.`;

function main(argv: string[]): number {
  const [kind, id, siteId, certPath] = argv;

  if (kind === "caller" && id) {
    const token = randomBytes(32).toString("base64url");
    print("callers", { id, tokenSha256: hashToken(token) }, token);
    return 0;
  }
  if (kind === "plugin" && id && siteId) {
    const token = randomBytes(32).toString("base64url");
    print("edges", { id, siteId, kind: "plugin", tokenSha256: hashToken(token) }, token);
    return 0;
  }
  if (kind === "box" && id && siteId && certPath) {
    const cert = new X509Certificate(readFileSync(certPath));
    print("edges", { id, siteId, kind: "box", certFingerprint256: cert.fingerprint256 });
    return 0;
  }

  console.error(USAGE);
  return 2;
}

function print(list: "callers" | "edges", entry: Record<string, string>, token?: string): void {
  console.log(`Add to "${list}" in the credentials file:\n${JSON.stringify(entry, null, 2)}`);
  if (token) console.log(`\nToken (shown once):\n${token}`);
}

process.exit(main(process.argv.slice(2)));
