export * from "./contract.js";
export { CredentialStore, type Caller, type EdgeCredential, type AuthResult, type AuthFailure } from "./security/credentials.js";
export { TenantMap, type TicketContext, type TicketScope, type CoreInScope, type ScopeFailure } from "./tenancy/tenantMap.js";
export { checkHostAndOrigin } from "./security/hostCheck.js";
export { loadConfig, ConfigError, type GatewayConfig } from "./config.js";
export { createGatewayServer, type GatewayServerOptions, type AuthEvent } from "./server.js";
export { AuditLog, redact, type AuditRecord, type AuditLogOptions } from "./audit/auditLog.js";
export { ActionCatalog, DEFAULT_ACTIONS, type CatalogAction } from "./actions/catalog.js";
export {
  ActionGateway,
  EdgeNotConnectedError,
  noTicketProvider,
  notConnectedExecutor,
  type CoreLinkStatus,
  type EdgeExecutor,
  type EdgeRequest,
  type InvokeResult,
  type TicketContextProvider,
} from "./actions/actionGateway.js";
export { EdgeLink, type EdgeLinkEvent, type EdgeLinkOptions } from "./edge/edgeLink.js";
export { EdgeClient, EdgeToolError, type EdgeClientOptions } from "./edge/edgeClient.js";
export * from "./edge/protocol.js";
export { SupportToolError, type SupportConnector, type Ticket, type TicketMessage } from "./support/connector.js";
export { FreshserviceConnector, type FreshserviceOptions } from "./support/freshservice.js";
export { SupportDesk, loadConnectors, type SupportDeskOptions } from "./support/supportDesk.js";
export { GATEWAY_VERSION } from "./version.js";
