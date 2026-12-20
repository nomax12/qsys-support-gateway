# Freshservice integration plan

Freshservice is the first support tool the gateway connects to (ROADMAP G1.2). The first adopter is a university that runs Q-SYS across campus and uses Freshservice for its helpdesk. This page maps the [integration contract](SUPPORT_ROADMAP.md#integration-contract) onto Freshservice and lists what to confirm against a real instance.

## How the contract maps

| Contract area | Freshservice | Gateway side |
|---|---|---|
| **Trigger** | A Workflow Automator rule calls a webhook when a ticket is tagged (for example `qsys-check`) or, in Phase G2, on every new ticket in a Q-SYS category | `POST /support/freshservice/webhook`, with a per-instance shared secret in a custom header. The body carries only the ticket ID; the gateway fetches the rest. |
| **Identity** | The Freshservice instance (`<name>.freshservice.com`) identifies the tenant. Assets linked to the ticket, then its department, narrow it to Cores. | `tenants.json`: `support: [{ "system": "freshservice", "instance": "…" }]`, plus `assets` and `departments` on each Core |
| **Read** | `GET /api/v2/tickets/{id}`, with the ticket's conversations and linked assets | Connector builds a `TicketContext` from the API response, never from webhook body text |
| **Write-back** | `POST /api/v2/tickets/{id}/notes` with `private: true` (private notes don't email the requester) | Findings and audit entries go in as private notes |
| **Approval** | A pending write is posted as a private note, and a technician approves it by adding a tag or changing a custom field, which fires a second webhook | Pending-action queue (G3.2) keyed by ticket ID |
| **Controls** | A dedicated Freshservice agent account ("Q-SYS Gateway") whose role can only view tickets and add notes | Per-tenant allowlists in the gateway, never in Freshservice |
| **Visibility** | Private notes for findings; public replies only from Phase G4 | Audit log exports to the ticket as a private note |

## Where the Core ID lives

**Model each Core as a Freshservice asset** (an asset type such as "Q-SYS Core"). A technician links the Core's asset to the ticket, which narrows the scope to that one Core. The tenant map lists which asset IDs stand for which Core.

The tenant map stays the authority. If a Freshservice admin edits or relinks an asset, it can't send the gateway to a Core outside that tenant: asset IDs are looked up only within the tenant that owns the instance.

When a ticket has no linked asset, the department is used next, then every Core of the tenant. Reads are safe at tenant scope. Writes still need approval, and the approval note names the Core.

## First test setup

1. **A separate Freshservice instance for development:** a trial or sandbox, never the production helpdesk. Create the "Q-SYS Gateway" agent account, a "Q-SYS Core" asset type, and one tag-triggered Workflow Automator rule.
2. **Q-SYS-MCP's mock Core** behind a local edge (Q-SYS-MCP 5.16), so the full path runs without hardware.
3. **Then Q-SYS Designer emulation or a bench Core**, still against the test instance.
4. **Only after the G1 gate** (findings match what a technician sees): connect the production instance, read-only.

## Data handling

University tickets can contain student information, so FERPA applies to anything the agent reads or writes.

- The connector passes the agent only the fields a Q-SYS diagnosis needs: subject, description, category, linked assets and room. It leaves out requester contact details unless a later phase needs them.
- Findings notes hold device state, never tokens, passwords or network addresses (SUPPORT_ROADMAP "Data handling").
- The client's consent, the allowed actions and where the gateway and the model provider process data go into the agreement before the production instance is connected (ROADMAP "Cross-cutting").

## To verify on a Freshservice instance

- [ ] The API call (and `include` option) that returns a ticket's linked assets, and whether it uses asset display IDs or internal IDs.
- [ ] Whether the notes endpoint takes JSON with `"private": true` or needs form data. Community reports differ.
- [ ] Workflow Automator: that a "Trigger webhook" action can send a custom header (for the shared secret) and a JSON body with the ticket ID.
- [ ] The narrowest agent role that can read tickets, read assets and add private notes, and API rate limits for the plan the instance is on.
- [ ] Whether the instance uses workspaces. If so, whether the tenant key should include the workspace.
