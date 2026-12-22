# qsys-support-gateway — Roadmap

Work items for [`docs/SUPPORT_ROADMAP.md`](docs/SUPPORT_ROADMAP.md). Phases G0–G4 match its Phases 0–4. Each phase has a gate: pass it before the next phase starts. Ship **one PR per item**, following [`AGENTS.md`](AGENTS.md).

![Phased roadmap](docs/images/phased-roadmap.png)

Repo shorthand used below:

- **QM** = [`Q-SYS-MCP`](https://github.com/nomax12/Q-SYS-MCP); item numbers like QM 5.2 refer to its `ROADMAP.md`.
- **AN** = [`av-network-mcp`](https://github.com/nomax12/av-network-mcp); item numbers like AN N0.3 refer to its `ROADMAP.md`.
- **QP** = [`Q-SYS-Plugins`](https://github.com/nomax12/Q-SYS-Plugins).

---

## How the gateway uses the other repos

The support agent talks **only** to this gateway. It never connects to QM or AN directly, because they assume the caller owns the Core connection and they expose about 60 tools, many of which write.

```
Support tool ──webhook──▶ Agent ──MCP (token)──▶ Gateway ──edge link (site dials out)──▶ Site
                                                   │                                     ├─ QM (edge mode) ─QRC─▶ Core
                                                   │                                     ├─ AN (read-only) ─▶ Dante / switches
                                                   │                                     └─ or QP connector plugin on the Core
                                                   └─ tenant map · tiers · allowlist · approvals · audit
```

- The gateway owns **policy**: tiers, allowlists, value limits and approvals.
- The engines (QM, AN) run on site in `read_only` or `safe_remediation` as a **second line of defence**, never as the only one.
- The gateway exposes a **curated action catalog**, not the engines' raw tool lists.

### What already exists, by phase

| Phase | Already built or planned elsewhere | New here |
|---|---|---|
| G0 Foundation | QM 5.1 persistent audit, QM 5.2 HTTP bearer auth, QM 5.3 security module, QM 5.4 policy profiles, QM mock Core (+ 5.11 fault scenarios), AN N0.1–N0.3 | Tenant map, action catalog and tiers, gateway audit, kill switches, edge link |
| G1 Read-only on demand | QM `qsys_diagnose_system`, `qsys_get_system_health`, `qsys_room_readiness_check`, `qsys_trace_signal_path`, room aliases; QM 5.6 read-only toolset; AN `dante_diagnose` | Support-tool connector, findings as internal notes |
| G2 Automatic triage | QM alert webhooks (`webhookMonitor.ts`), QM 5.7 drift detection, QM 5.8 health history | Ticket intake, draft replies, faults that open tickets |
| G3 Approved writes | QM write audit with old/new values, `qsys_rollback`, QM 5.5 elicitation (in-session only) | Per-site allowlist, pending-action queue held on the ticket, rate limits |
| G4 Client-facing | — | Client replies on Tiers 1–2, self-service panel |

---

## Phase G0 — Foundation

- [x] **G0.1 MCP endpoint with mandatory sign-in**
  - Streamable HTTP MCP server. Every call needs a per-caller bearer token, compared in constant time. Validate `Host` and `Origin` against an allowlist.
  - The server refuses to start without a token store. No anonymous mode once any client Core is attached.
  - Share the implementation with QM 5.2 / QM 5.3 and AN N0.3 rather than writing it three times.
  - **Done:** `src/security/` (credentials, host/origin check), `src/server.ts` (`/mcp`, `/edge/hello`, `/health`), `src/config.ts`. Edge credentials follow ADR 0001: plugin token or box client certificate, each bound to one site. QM 5.2 and AN N0.3 can reuse `src/security/` once it is published as a package.
- [x] **G0.2 Tenant map**
  - `tenants.json` (later the CRM or directory): organization ID → Core ID(s) → edge link. Admin-only.
  - The gateway resolves the Core from the ticket's organization on the server. An agent-supplied Core name that does not match is rejected and audited.
  - **Done:** `src/tenancy/tenantMap.ts`, `tenants.example.json`. A ticket's helpdesk instance picks the tenant; linked assets, then department, narrow it to Cores. Read-only switches (global, tenant, site, Core) are carried into the scope for G0.5. Startup refuses edges for unknown sites and tenant callers missing from the credentials file.
- [x] **G0.3 Action catalog and tiers**
  - Declare every action with its tier (`ActionTier` in `src/index.ts`). Undeclared actions are Tier 3.
  - Only list the actions a caller may use. Tier 3 actions are never auto-applied.
  - `qsys_self_heal` is not exposed as one action. Its individual fixes may become Tier 2 actions after G3.
  - **Done:** `src/actions/catalog.ts` (7 Tier 1 reads, `control.set` at Tier 2, `control.trigger` and `snapshot.load` at Tier 3) and `src/actions/actionGateway.ts`. The checks run in a fixed order: the action exists, the caller's `maxTier` allows it (default 1), the arguments are exactly the declared ones, the ticket is known, and the Core is in scope. Then reads run, writes are held as pending, and writes to a read-only Core are refused. Every request is audited. `fixedArgs` pin options such as `autoHeal: false`. The ticket provider and edge executor are interfaces that G1.2 and G0.6 fill in.
- [x] **G0.4 Gateway audit log**
  - Append-only JSONL of `GatewayAuditEntry`: caller, ticket, organization, Core, action, control, old value, new value, approver, result.
  - Keep field names compatible with QM's `WriteAuditEntry` so the two logs can be joined. Export for SIEM.
  - **Done:** `src/audit/auditLog.ts`. Synchronous JSONL (`GATEWAY_AUDIT_LOG_PATH`), owner-only file mode, size rotation, secret-looking fields redacted. Records sign-ins (`auth`), gateway start and stop (`system`), and the `action` shape for G1/G3. Copying entries to the ticket comes with the Freshservice connector (G1.2).
- [ ] **G0.5 Read-only and kill switches**
  - A global read-only switch, one per site, and a way to disable one site, one client or the whole gateway within minutes (the incident plan).
- [x] **G0.6 Edge link (decide, then build)**
  - **Decision:** [`docs/adr/0001-edge-link.md`](docs/adr/0001-edge-link.md). The edge box is primary, the connector plugin is a fallback, and both use one edge protocol.
  - Write `docs/adr/0001-edge-link.md` comparing:
    - **A. QM edge mode:** a QM instance on site (for example the NETGEAR GB406 from QM Phase 4) dials out to the gateway over WebSocket.
    - **B. QP connector plugin:** a Q-SYS plugin on the Core opens the WebSocket itself, for sites with no on-site host.
  - Either way: outbound only, a per-site secret, scheduled rotation, reconnects.
  - For development, allow a direct connection to the QM mock Core.
  - **Done (gateway end):** `src/edge/edgeLink.ts` serves the WebSocket on `/edge/link`, and [`docs/edge-protocol.md`](docs/edge-protocol.md) specifies it. `src/edge/edgeClient.ts` is the reference site end, and `npm run dev-edge` uses it to reach the QM mock Core.
  - **Left:** the production site end (QM 5.16). Changing credentials still needs a gateway restart; G0.5 should remove that.
- [ ] **G0.7 Emulated Core test target**
  - CI runs the gateway against the QM mock Core. Uses QM 5.11 fault scenarios once they land; Q-SYS Designer emulation for manual checks.

**Gate:** calls without a token fail; cross-tenant calls are rejected (both covered by tests).

## Phase G1 — On-demand read-only

- [ ] **G1.1 Tier 1 read actions**
  - Status, inventory, component and control reads, plus diagnosis, readiness and signal-path trace, backed by QM.
  - Read-only Dante and network checks backed by AN.
- [ ] **G1.2 Support-tool connector interface**
  - One interface: fetch ticket, history and attachments; post an internal note; draft a reply; hold an action for approval.
  - **Freshservice** (first adopter), **Zoho Desk** and **ServiceNow**, on one shared foundation. See [`docs/support-tools.md`](docs/support-tools.md). A generic webhook connector follows.
  - **Done:** `src/support/`: the `SupportConnector` interface, three connectors that pass one shared test suite, and `SupportDesk`, which checks that the caller serves the ticket's tenant before it reads or writes anything. Tools: `gateway_ticket_read` and `gateway_ticket_note`. Several clients can share one helpdesk, split by account. Attachments are listed by name in Freshservice only.
  - **Left:** a check against a real instance of each, reading attachments, draft replies (G2), holding actions for approval (G3.2) and the generic connector.
- [ ] **G1.3 Findings as internal notes**
  - Plain-language findings with the evidence behind them. Never include tokens, passwords or network addresses. QM read results contain the Core's `host`. `src/support/scrub.ts` already strips addresses and secrets from every note; the structured findings format is still to do.
- [ ] **G1.4 Prompt-injection tests**
  - Tests showing ticket text, attachments and forwarded email cannot change a tier, an allowlist or the resolved Core.

**Gate:** findings match what a technician sees on the Core.

## Phase G2 — Automatic triage and drafts

- [ ] **G2.1 Ticket intake:** a webhook on new or updated tickets runs Tier 1 checks on every ticket identified as Q-SYS.
- [ ] **G2.2 "What changed" context:** add QM 5.7 design drift and QM 5.8 health history to each triage note.
- [ ] **G2.3 Draft replies:** the agent drafts a reply; a person reviews and sends it.
- [ ] **G2.4 Faults open tickets:** QM alert webhooks create or update a ticket for the right organization.
- [ ] **G2.5 Metrics:** time to first diagnosis and the share of findings a technician confirms, against the adopter's ticket history.

**Gate:** notes stay accurate and drafts need few edits.

## Phase G3 — Approved writes

- [ ] **G3.1 Per-site allowlist and value limits:** named controls and value ranges, editable only by an administrator. Use the same schema as QM 5.4's per-Core policy so policy is defined once.
- [ ] **G3.2 Pending-action queue:** a proposed write is held on the ticket and applied only after a person approves it. Record the previous value and offer a one-step reversal. (This is separate from QM 5.5, which confirms inside a chat session.)
- [ ] **G3.3 Rate limits:** writes per ticket and per hour.
- [ ] **G3.4 Test before allowlisting:** a new action can join an allowlist only after it passes against the emulated Core.
- [ ] **G3.5 Earned auto-apply:** per site, Tier 2 writes may move from "person first" to automatic.

**Gate:** writes apply cleanly and reverse cleanly when needed.

## Phase G4 — Client-facing

- [ ] **G4.1 Client replies:** per-channel settings for what the agent may send to clients on Tiers 1 and 2.
- [ ] **G4.2 Self-service panel (optional):** with its own sign-in.

**Gate:** client feedback and ticket data support a wider rollout.

---

## Cross-cutting before the first client Core

- [ ] Client consent: remote access, allowed actions and the audit trail written into the support agreement.
- [ ] Hosting decision: where the gateway runs, who operates it and who is on call; region or subprocessor limits from client contracts.
- [ ] Commissioning check that the site's outbound link is allowed through the client firewall.

## Requests to the other repos

These items unblock this repo. They are tracked in the other repos' roadmaps, not here.

| Need | Repo item |
|---|---|
| Shared auth and SSRF/path guards | QM 5.2, QM 5.3, AN N0.3 |
| Persistent audit with a joinable entry shape | QM 5.1, AN N0.2 |
| One policy schema for gateway and engine | QM 5.4 |
| Read-only tool profile for the edge | QM 5.6 |
| Fault scenarios for gateway CI | QM 5.11 |
| Edge mode (dial-out) or connector plugin | New QM item or new QP plugin, after ADR G0.6 |

## Open questions (per adopter)

- Where does the Core ID live in the support tool or the CRM?
- Who operates the gateway, and who is on call for it?
- Which actions go on the first allowlist for each client?
- Does the support tool let an agent post internal notes and hold actions for approval?
