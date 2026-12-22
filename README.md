# qsys-support-gateway

A multi-tenant gateway that lets any helpdesk or support portal give clients **agentic support on Q-SYS systems**. An agent reads a ticket, inspects the client's Core through this gateway, and resolves or escalates the issue. The agent never holds Core credentials.

It is the support layer of the Q-SYS agentic suite (GitHub topic [`qsys-agentic-suite`](https://github.com/topics/qsys-agentic-suite)): tools to build, manage and maintain a Q-SYS environment.

| Repo | Role | Answers |
|---|---|---|
| [`Q-SYS-MCP`](https://github.com/nomax12/Q-SYS-MCP) | Engine: Q-SYS Cores | "What is the Core doing, and how do I fix it?" |
| [`av-network-mcp`](https://github.com/nomax12/av-network-mcp) | Engine: AV network | "Is the network healthy enough for Q-SYS, Dante and AES67?" |
| [`Q-SYS-Plugins`](https://github.com/nomax12/Q-SYS-Plugins) | Device and connector plugins | "How does the Core talk to this device, or dial out to the gateway?" |
| **qsys-support-gateway** (this repo) | Support broker | "Which client, which Core, which actions, and who approved them?" |

The two MCP servers are built for one technician who owns the connection. This gateway sits between a support agent and **many clients' Cores**. It signs every caller in, resolves the Core from the ticket's organization, applies tiers and allowlists, holds writes for approval, and logs every call.

![Reference architecture](docs/images/reference-architecture.png)

## Status

Early (`0.0.1`). Done: sign-in (G0.1), the tenant map (G0.2), the action catalog (G0.3), the audit log (G0.4), the edge link (G0.6) and the Freshservice, Zoho Desk and ServiceNow connectors (G1.2). The gateway serves MCP to signed-in callers, resolves each ticket to its tenant's Cores, runs reads through the site's edge, and adds findings to the ticket as internal notes. So far it has only run against a mock Core and stand-in helpdesks. See [`docs/support-tools.md`](docs/support-tools.md) for setup and a rehearsal.

- [`docs/SUPPORT_ROADMAP.md`](docs/SUPPORT_ROADMAP.md) is the source design: architecture, integration contract, permission tiers, security and metrics.
- [`ROADMAP.md`](ROADMAP.md) turns it into work items (G0–G4) and maps each one onto existing work in the other repos.

## Principles

1. **Tiers are enforced in the gateway, never in a prompt.** Ticket text, attachments and forwarded email are untrusted input.
2. **The Core comes from the ticket's organization, resolved on the server.** The agent never names a Core it was not given.
3. **Read-only first.** The first write happens in Phase G3, after four phases of read-only work.
4. **Every call is audited** with caller, Core, control, old value and new value, and copied to the ticket.
5. **Sites dial out.** Clients open no inbound ports.

## Running the gateway

```bash
npm install
npm run build
npm run new-credential -- caller agent-helpdesk   # prints a credentials entry and a one-time token
# put the entry in credentials.json (see credentials.example.json)
# write tenants.json (see tenants.example.json)
GATEWAY_CREDENTIALS_PATH=./credentials.json GATEWAY_TENANTS_PATH=./tenants.json npm start
# listening on http://127.0.0.1:3180/mcp
```

Point an MCP client at `/mcp` with `Authorization: Bearer <token>`. Tools:

| Tool | Tier | Q-SYS-MCP tool at the site |
|---|---|---|
| `gateway_whoami` | 1 | — |
| `gateway_ticket_scope` | 1 | — (lists the Cores a ticket may reach) |
| `gateway_ticket_read` | 1 | — (reads the ticket and its latest messages) |
| `gateway_ticket_note` | 1 | — (adds an internal note, at most 10 per ticket per hour) |
| `gateway_core_status`, `gateway_core_health`, `gateway_core_diagnose` | 1 | `qsys_status`, `qsys_get_system_health`, `qsys_diagnose_system` |
| `gateway_room_readiness` | 1 | `qsys_room_readiness_check`, always with `autoHeal: false` |
| `gateway_component_list`, `gateway_component_controls`, `gateway_control_get` | 1 | `qsys_list_components`, `qsys_get_component_controls`, `qsys_get_control` |
| `gateway_control_set` | 2 | `qsys_set_control` (held for approval) |
| `gateway_control_trigger`, `gateway_snapshot_load` | 3 | `qsys_trigger_control`, `qsys_load_snapshot` (held for approval) |

A caller sees only tools at or below its `maxTier` (set per caller in the credentials file; default 1). Every action takes a `ticketId` and a `coreId` from `gateway_ticket_scope`. A caller that serves several helpdesks names the ticket's, as in `example.freshservice.com/INC-123`. Without `GATEWAY_SUPPORT_PATH`, no ticket can be looked up. When a site has no edge connected, reads report `edge_not_connected`.

| Endpoint | Who | Sign-in |
|---|---|---|
| `GET /health` | Load balancers, monitoring | None; returns only `{"status":"ok"}` |
| `POST /mcp` | Agents and connectors (callers) | Bearer token |
| `POST /edge/hello` | Site edges (`{"siteId": "…"}`) | Plugin: bearer token. Box: client certificate. Each credential is bound to one site. |
| `GET /edge/link` | Site edges, as a WebSocket ([protocol](docs/edge-protocol.md)) | Same as `/edge/hello` |

### Configuration

| Variable | Default | Notes |
|---|---|---|
| `GATEWAY_CREDENTIALS_PATH` | required | The gateway never starts without sign-in. |
| `GATEWAY_TENANTS_PATH` | required | Tenants, their helpdesk instances, sites and Cores. |
| `GATEWAY_SUPPORT_PATH` | none | Helpdesk connections ([`support.example.json`](support.example.json)). Secrets stay in environment variables. See [`docs/support-tools.md`](docs/support-tools.md). |
| `GATEWAY_AUDIT_LOG_PATH` | `./data/audit.jsonl` | JSONL, owner-only, rotated at 10 MiB (5 files kept). |
| `GATEWAY_HOST` / `GATEWAY_PORT` | `127.0.0.1` / `3180` | |
| `GATEWAY_ALLOWED_HOSTS` | loopback names | Required off loopback. Entries without a port match any port. |
| `GATEWAY_ALLOWED_ORIGINS` | none | Any browser `Origin` not listed is refused. |
| `GATEWAY_TLS_CERT`, `GATEWAY_TLS_KEY` | none | Required off loopback unless `GATEWAY_BEHIND_TLS_PROXY=true`. |
| `GATEWAY_TLS_CLIENT_CA` | none | Required when any box edge is configured. |

### Credentials

- `npm run new-credential -- caller <id>`: a caller token. Add `"maxTier": 2` or `3` to the entry to let it request writes (still held for approval).
- `npm run new-credential -- plugin <id> <siteId>`: a connector-plugin token, bound to one site.
- `npm run new-credential -- box <id> <siteId> <client-cert.pem>`: a box's certificate fingerprint, bound to one site.

The file stores only SHA-256 hashes of tokens. Tokens are shown once, are compared in constant time, and never appear in logs. Caller tokens don't work on edge endpoints, and edge tokens don't work on `/mcp`.

## Development

```bash
npm run typecheck
npm run build
npm test
```

All changes after the bootstrap go through pull requests reviewed by a different agent. See [`AGENTS.md`](AGENTS.md).

## License

[MIT](./LICENSE) © 2026 Noah Maxwell
