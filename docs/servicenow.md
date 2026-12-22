# ServiceNow

Shared setup, several clients on one helpdesk, and rehearsals are in [`support-tools.md`](support-tools.md). This page covers what is specific to ServiceNow. It follows the Table API docs for the Australia release and hasn't run against a real instance. ServiceNow's free developer instances are a good first test.

## Connect

1. Create a "Q-SYS Gateway" user that can read incidents and write work notes on them.
2. An admin creates the system property `glide.oauth.inbound.client.credential.grant_type.enabled` and sets it to `true`. ServiceNow has client credentials off by default.
3. Create an OAuth client, and set its **OAuth Application User** to that user.
4. Fill in the connection:

```json
{
  "system": "servicenow",
  "instance": "example.service-now.com",
  "clientId": "example-client-id",
  "clientSecretEnv": "SERVICENOW_CLIENT_SECRET"
}
```

Tickets come from the `incident` table. Set `table` to use another one with the same fields.

## Where the Core ID lives

Each Core is a configuration item. List its `sys_id` under `assets` in `tenants.json`. Departments use the `sys_id` of the caller's department.

## What differs

- ServiceNow ignores a search condition it doesn't understand and returns other records. The gateway checks that each row belongs to the ticket it asked for.
- ServiceNow can drop a field the user may not write and still report success. The gateway checks that the note came back, and reports an error if it didn't.
- Notes go to `work_notes`, never `comments`, which the requester sees.
- Attachments aren't listed.

## To verify on a real instance

- [ ] Reading `sys_journal_field`, where messages are stored. Many instances limit it to admins. If it's blocked, ticket messages will be missing or reading the ticket will fail; ask the admin for a read rule.
- [ ] That a saved work note is returned in the reply, which the check above relies on.
- [ ] The narrowest roles that work.
- [ ] Custom domains: only `<name>.service-now.com` is accepted today.
