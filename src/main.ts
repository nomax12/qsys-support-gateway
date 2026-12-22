#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { loadConfig, ConfigError } from "./config.js";
import { CredentialStore } from "./security/credentials.js";
import { TenantMap } from "./tenancy/tenantMap.js";
import { AuditLog } from "./audit/auditLog.js";
import { ActionGateway, noTicketProvider } from "./actions/actionGateway.js";
import { ActionCatalog, DEFAULT_ACTIONS } from "./actions/catalog.js";
import { EdgeLink } from "./edge/edgeLink.js";
import { loadConnectors } from "./support/providers.js";
import { SupportDesk } from "./support/supportDesk.js";
import { createGatewayServer, GATEWAY_NAME } from "./server.js";
import { GATEWAY_VERSION } from "./version.js";

function fail(message: string): never {
  console.error(`[${GATEWAY_NAME}] not starting: ${message}`);
  process.exit(1);
}

function main(): void {
  let config;
  let store;
  let audit: AuditLog;
  let tenants: TenantMap;
  let supportDesk: SupportDesk | undefined;
  try {
    config = loadConfig(process.env);
    store = CredentialStore.fromFile(config.credentialsPath);
    tenants = TenantMap.fromFile(config.tenantsPath);
    tenants.assertEdgeSitesKnown(store.edgeSiteIds());
    tenants.assertCallersKnown(store.callerIds());
    const connectors = config.supportPath ? loadConnectors(config.supportPath, process.env, tenants) : undefined;
    audit = new AuditLog({ path: config.auditLogPath });
    if (connectors) supportDesk = new SupportDesk({ connectors, tenants, audit: (record) => audit.append(record) });
    else console.error(`[${GATEWAY_NAME}] GATEWAY_SUPPORT_PATH is not set, so no ticket can be looked up`);
  } catch (err) {
    fail(err instanceof ConfigError || err instanceof Error ? err.message : String(err));
  }

  const edgeLink = new EdgeLink({
    onEvent: (event) => {
      console.error(`[${GATEWAY_NAME}] ${event.event}: ${JSON.stringify(event)}`);
      try {
        audit.append({ type: "system", timestamp: new Date().toISOString(), ...event });
      } catch (err) {
        console.error(`[${GATEWAY_NAME}] could not audit ${event.event}: ${(err as Error).message}`);
      }
    },
  });

  let server;
  try {
    server = createGatewayServer({
      store,
      allowedHosts: config.allowedHosts,
      allowedOrigins: config.allowedOrigins,
      tls: config.tls && {
        cert: readFileSync(config.tls.certPath),
        key: readFileSync(config.tls.keyPath),
        ca: config.tls.clientCaPath ? readFileSync(config.tls.clientCaPath) : undefined,
      },
      edgeLink,
      supportDesk,
      actions: new ActionGateway({
        catalog: new ActionCatalog(DEFAULT_ACTIONS),
        tenants,
        tickets: supportDesk ?? noTicketProvider,
        executor: edgeLink,
        audit: (record) => audit.append(record),
      }),
      onAuthEvent: (event) => {
        audit.append({ type: "auth", ...event });
        if (!event.ok) console.error(`[${GATEWAY_NAME}] sign-in refused: ${JSON.stringify(event)}`);
      },
    });
  } catch (err) {
    fail((err as Error).message);
  }

  server.on("error", (err) => fail(`cannot listen on ${config.host}:${config.port}: ${err.message}`));
  server.listen(config.port, config.host, () => {
    audit.append({ type: "system", timestamp: new Date().toISOString(), event: "gateway_started", version: GATEWAY_VERSION });
    const scheme = config.tls ? "https" : "http";
    console.error(`[${GATEWAY_NAME}] v${GATEWAY_VERSION} listening on ${scheme}://${config.host}:${config.port}/mcp`);
  });

  const stop = () => {
    audit.append({ type: "system", timestamp: new Date().toISOString(), event: "gateway_stopped", version: GATEWAY_VERSION });
    edgeLink.close();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main();
