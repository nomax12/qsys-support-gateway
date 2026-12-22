# Helpdesk connections

The gateway works with several helpdesks through one foundation. Each has its own page for the parts that differ:

| Helpdesk | Page | Sign-in | How a ticket names a Core | Internal note |
|---|---|---|---|---|
| Freshservice | [`freshservice.md`](freshservice.md) | API key | Linked asset | Private note |
| Zoho Desk | [`zoho-desk.md`](zoho-desk.md) | OAuth refresh token | A custom field, or the ticket's product | Private comment |
| ServiceNow | [`servicenow.md`](servicenow.md) | OAuth client credentials | Configuration item | Work note |

**None of them has run against a real instance yet.** They follow the public API docs and pass the same tests against stand-ins.

## What is shared and what isn't

`SupportDesk` (`src/support/supportDesk.ts`) does everything that must be the same everywhere: it checks that the caller serves the ticket's client, caches a ticket for 30 seconds, limits notes to 10 per ticket per hour, strips addresses and secrets from notes, and writes the audit log. `http.ts` handles sign-in, timeouts, rate limits and error messages.

A connector only translates. It knows one tool's URLs and field names, and it can't loosen a rule.

## Setup

1. Copy `support.example.json` to `support.json` and keep the connections you use. Several can run side by side. Secrets go in environment variables; the file only names them.
2. In `tenants.json`, give the client the same `system` and `instance`, and list each Core's asset ID under `assets`.
3. Start the gateway with `GATEWAY_SUPPORT_PATH=./support.json`.

Asset IDs are looked up only within the client that owns the ticket, so editing a ticket can't point the gateway at another client's Core. A ticket that names no Core falls back to its department, then to every Core of the client.

### One helpdesk, several clients

An integrator often runs one helpdesk for many clients. Give each client its own `accounts`:

```json
{ "id": "client-a", "support": [{ "system": "zohodesk", "instance": "desk.zoho.com/2389290", "accounts": ["1892000000975382"] }] }
```

| Helpdesk | What `accounts` holds |
|---|---|
| Freshservice | Workspace IDs |
| Zoho Desk | The IDs of the accounts that tickets' contacts belong to |
| ServiceNow | The `sys_id`s of companies |

A ticket from an account nobody listed, or with no account, is refused. Without `accounts`, every ticket in the helpdesk belongs to that one client.

## Rehearse without a helpdesk

```bash
npm run fake-helpdesk -- zohodesk
```

It takes `freshservice`, `zohodesk` or `servicenow`, listens on port 3190 (`FAKE_HELPDESK_PORT` changes it), and prints its ticket number and sign-in details. Add `"testUrl": "http://127.0.0.1:3190"` to the connection. `testUrl` only accepts this machine, so it can't send a real secret elsewhere.

With the mock Core and `npm run dev-edge` from [`edge-protocol.md`](edge-protocol.md#try-it-with-the-mock-core), an agent can go from the ticket to the Core and back to a note.

## Data handling

- An agent gets the subject, description, category, asset names and latest 30 messages. Requester names, emails and phone numbers are left out.
- Ticket text and messages are passed on as written, so they can still contain names and numbers that people typed.
- Notes are always internal. No connector can write a public reply.

## Add another helpdesk

1. Add its name to `SupportSystem` in `src/tenancy/tenantMap.ts`.
2. Write one file in `src/support/` with a `SupportConnector` and a `defineProvider` entry. The instance pattern must match only the vendor's own addresses, because the secret is sent there.
3. List the provider in `src/support/providers.ts`.
4. Add a stand-in to `src/cli/fakeHelpdesk.ts` and a line to `SYSTEMS` in `tests/support.test.ts`. The shared tests then run against it.
