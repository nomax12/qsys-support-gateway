# Agentic Q-SYS support roadmap: any support stack

Dec 17, 2026 · Noah Maxwell

> Source document for this repo, kept as written. [`ROADMAP.md`](../ROADMAP.md) turns it into work items and maps them onto Q-SYS-MCP, av-network-mcp and Q-SYS-Plugins.

## Goal and audience

This roadmap lets any helpdesk or support portal give clients agentic support on Q-SYS systems: an agent reads a ticket, inspects the client’s Core through a gateway, and resolves or escalates the issue. It is written for integrators and managed-service providers choosing how to connect a ticketing tool to Q-SYS.

The approach assumes three things, and nothing vendor-specific beyond them:

- **A support tool** with an API or webhooks, and a way to add internal notes and send replies.

- **An agent runtime** that can call tools over MCP or REST.

- **A gateway** that holds the Q-SYS connection, using a Q-SYS plugin or the Remote WebSocket Control API, and exposes a small set of controlled actions.

## Reference architecture

Four parts connect a support tool to a Core, and the gateway sits between the agent and every Core.

![Reference architecture · 6 components, 4 gateway checks](images/reference-architecture.png)

Reference architecture · 6 components, 4 gateway checks

The support tool triggers the agent. The agent never holds Core credentials: it calls the gateway, which signs the caller in, resolves the Core from the ticket’s organization, applies the allowlist, and logs the call. Writes outside Tier 1 wait for an approver.

## Integration contract

Any support stack fits if it meets the left column and the gateway meets the right; the agent is the only part that changes between stacks.

| Area       | The support tool must provide                                          | The gateway must provide                                        |
|------------|------------------------------------------------------------------------|-----------------------------------------------------------------|
| Trigger    | Webhook or workflow on new or updated tickets                          | An endpoint the agent can call, with a token per caller         |
| Identity   | A contact and organization on each ticket                              | A map from organization to one Core ID, enforced on every call  |
| Read       | A way to fetch ticket text, history and attachments                    | Status, device inventory, component and control reads           |
| Write-back | Internal notes and outbound replies through the API                    | A result and an audit entry for every call                      |
| Approval   | A way to hold a proposed action for a person (a task, status or macro) | A pending-action queue that applies a write only after approval |
| Controls   | Per-channel settings for what the agent may send to clients            | Per-Core allowlist, value limits, and a read-only switch        |
| Visibility | Notes marked internal or public                                        | A log that exports to the ticket or to a SIEM                   |

## Phased roadmap

Five phases, each gated; the first write happens in Phase 3, after four phases of read-only work.

![Generic roadmap · 5 phases, each with a gate](images/phased-roadmap.png)

Generic roadmap · 5 phases, each with a gate

Phase 0 is the same for every stack. Phases 1 to 4 change only in how the support tool triggers the agent and posts results.

## Permission model and safety guardrails

The gateway classifies every action into a tier and enforces it; a prompt never grants a permission.

| Tier                  | Allowed                                                         | Approval                               |
|-----------------------|-----------------------------------------------------------------|----------------------------------------|
| 1\. Read              | Status, inventory, component and control reads                  | None                                   |
| 2\. Allowlisted write | Named controls on the site’s allowlist, within set value ranges | Person first, automatic later per site |
| 3\. Everything else   | Any other write, trigger or interface change                    | Person, every time                     |

Guardrails:

- Treat ticket text, attachments and forwarded email as untrusted input that cannot change a tier or an allowlist.

- Keep allowlists and value limits in the gateway, editable only by an administrator.

- Write an audit entry for every call with caller, Core, control, old value and new value, and copy it to the ticket.

- Give each site a read-only switch, and a global one.

- Rate-limit writes per ticket and per hour, and make every write reversible where the control allows it by recording the previous value.

- Test every new action on an emulated Core before it is added to an allowlist.

## Security, multi-tenancy and compliance

Each client’s Core must be reachable only from that client’s tickets; the rest of this section is how to guarantee it.

- **Authentication:** OAuth or per-caller tokens on the gateway. An endpoint that needs no sign-in is not acceptable once a client Core is attached.

- **Tenant isolation:** the gateway resolves the Core from the ticket’s organization on the server side. The agent never supplies a Core name it was not given.

- **Network direction:** the Core or its plugin connects outbound to the gateway, so clients open no inbound ports. Each site holds its own secret, rotated on a schedule.

- **Data handling:** return only the controls a support task needs, and keep tokens, passwords and network addresses out of ticket notes.

- **Client consent:** write remote access, the allowed actions and the audit trail into the support agreement before the first Core joins.

- **Incident plan:** a documented way to disable one site, one client or the whole gateway within minutes, and to review the audit log afterward.

- **Hosting:** decide where the gateway runs and who operates it; client contracts may require a region or a named subprocessor list.

## Risks, open questions and metrics

The main risk is a write reaching the wrong room, so the roadmap puts every read-only phase before the first write.

| Risk                                     | Mitigation                                             |
|------------------------------------------|--------------------------------------------------------|
| Write reaches the wrong Core             | Server-side tenant mapping; gateway rejects mismatches |
| Agent misreads a fault and applies a fix | Approval on every write until a site earns auto-apply  |
| Prompt injection through ticket content  | Tiers and allowlists enforced outside the model        |
| Gateway outage                           | Manual support process stays documented and usable     |
| Client firewall blocks the outbound link | Check outbound access at commissioning                 |

Open questions for each adopter:

- [ ] Where does the Core ID live in the support tool or the CRM?

- [ ] Who operates the gateway, and who is on call for it?

- [ ] Which actions go on the first allowlist for each client?

- [ ] Does the support tool let an agent post internal notes and hold actions for approval?

Metrics, measured against the adopter’s own ticket history:

| Metric                                        | What it shows                |
|-----------------------------------------------|------------------------------|
| Time to first diagnosis on Q-SYS tickets      | Value of read-only checks    |
| Share of Q-SYS tickets needing a site visit   | Value of remote fixes        |
| Share of agent findings a technician confirms | Trust in the diagnosis       |
| Writes applied, approved and rolled back      | Safety of allowlisted writes |
