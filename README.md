# qsys-support-gateway

A multi-tenant gateway that lets any helpdesk or support portal give clients **agentic support on Q-SYS systems**. An agent reads a ticket, inspects the client's Core through this gateway, and resolves or escalates the issue. The agent never holds Core credentials.

It is the support layer of the Q-SYS agentic suite: tools to build, manage and maintain a Q-SYS environment.

| Repo | Role | Answers |
|---|---|---|
| [`Q-SYS-MCP`](https://github.com/nomax12/Q-SYS-MCP) | Engine: Q-SYS Cores | "What is the Core doing, and how do I fix it?" |
| [`av-network-mcp`](https://github.com/nomax12/av-network-mcp) | Engine: AV network | "Is the network healthy enough for Q-SYS, Dante and AES67?" |
| [`Q-SYS-Plugins`](https://github.com/nomax12/Q-SYS-Plugins) | Device and connector plugins | "How does the Core talk to this device, or dial out to the gateway?" |
| **qsys-support-gateway** (this repo) | Support broker | "Which client, which Core, which actions, and who approved them?" |

The two MCP servers are built for one technician who owns the connection. This gateway sits between a support agent and **many clients' Cores**. It signs every caller in, resolves the Core from the ticket's organization, applies tiers and allowlists, holds writes for approval, and logs every call.

![Reference architecture](docs/images/reference-architecture.png)

## Status

Bootstrap only. The repo holds the plan, the shared contract types and the CI and review setup. There is no gateway code yet.

- [`docs/SUPPORT_ROADMAP.md`](docs/SUPPORT_ROADMAP.md) is the source design: architecture, integration contract, permission tiers, security and metrics.
- [`ROADMAP.md`](ROADMAP.md) turns it into work items (G0–G4) and maps each one onto existing work in the other repos.

## Principles

1. **Tiers are enforced in the gateway, never in a prompt.** Ticket text, attachments and forwarded email are untrusted input.
2. **The Core comes from the ticket's organization, resolved on the server.** The agent never names a Core it was not given.
3. **Read-only first.** The first write happens in Phase G3, after four phases of read-only work.
4. **Every call is audited** with caller, Core, control, old value and new value, and copied to the ticket.
5. **Sites dial out.** Clients open no inbound ports.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

All changes after the bootstrap go through pull requests reviewed by a different agent. See [`AGENTS.md`](AGENTS.md).
