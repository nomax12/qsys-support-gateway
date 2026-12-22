# Zoho Desk

Shared setup, several clients on one helpdesk, and rehearsals are in [`support-tools.md`](support-tools.md). This page covers what is specific to Zoho Desk. It follows the [API docs](https://desk.zoho.com/DeskAPIDocument) and hasn't run against a real organization.

## Connect

1. Create a "Q-SYS Gateway" agent in Zoho Desk that can only see the departments it needs. The gateway acts as whoever creates the token.
2. Signed in as that agent, create a **Self Client** in the [Zoho API console](https://api-console.zoho.com) and generate a code with these scopes: `Desk.tickets.READ,Desk.tickets.UPDATE,Desk.search.READ`. Add `Desk.contacts.READ` if you use `accounts` to separate clients: the account comes from the ticket's contact, and a ticket without one is refused.
3. Exchange the code for a refresh token. Do this on the machine that runs the gateway, and keep the token out of tickets and chat.
4. Fill in the connection:

```json
{
  "system": "zohodesk",
  "instance": "desk.zoho.com/2389290",
  "clientId": "1000.EXAMPLE",
  "clientSecretEnv": "ZOHO_CLIENT_SECRET",
  "refreshTokenEnv": "ZOHO_REFRESH_TOKEN",
  "assetField": "cf_core_asset"
}
```

`instance` is the data center and the organization ID (`orgId`). Use the address the organization signs in at, such as `desk.zoho.eu`.

`Desk.tickets.UPDATE` is the scope Zoho asks for to add a comment, and it allows other ticket edits too. The gateway only ever adds private comments, but the agent's role is what limits a leaked token.

## Where the Core ID lives

Zoho Desk tickets have no linked assets. Pick one:

- **A custom ticket field** (recommended): a pick list of Core IDs. Put the field's API name in `assetField` and the same IDs in `tenants.json`.
- **The ticket's product:** leave `assetField` out, create a product per Core and list the product IDs.

## What differs

- Agents use the ticket number people see (`101` or `#101`). Zoho's API needs an internal ID, so the gateway searches for it first. A brand new ticket may take a moment to appear in search.
- Email messages arrive as Zoho's summary, not the full text.
- Text that Zoho would turn into a mention is broken up, so a note never notifies anyone.
- Attachments aren't listed.

## To verify on a real organization

- [ ] The narrowest role and scopes that work.
- [ ] That `contact.account` comes back with `include=contacts`. Separating clients by `accounts` depends on it; if it's missing, tickets are refused.
- [ ] The message order, and how soon a new ticket is searchable.
- [ ] API credits used per ticket on the organization's plan.
