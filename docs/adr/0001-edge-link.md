# ADR 0001: Edge link between client sites and the gateway

- **Status:** Accepted (built in G0.6)
- **Date:** proposed 2026-12-18, accepted 2026-12-22
- **Roadmap item:** G0.6
- **Related:** Q-SYS-MCP 5.16 (edge mode), av-network-mcp N3.1 (on-site container), Q-SYS-Plugins "Planned: support gateway connector plugin"

## Context

The gateway has to reach Cores at many client sites. [`docs/SUPPORT_ROADMAP.md`](../SUPPORT_ROADMAP.md) sets three requirements:

1. **Sites dial out.** The client opens no inbound ports.
2. **Each site has its own secret**, rotated on a schedule.
3. **The agent never holds Core credentials.** Only the gateway and the site's edge do.

Something on site therefore makes an outbound connection to the gateway and carries its requests to the Core. This record decides **where that something runs**:

- **Edge box:** a small host on the site's AV VLAN (an integrator-owned PC, a VM on the client's hypervisor, or the NETGEAR GB406) running Q-SYS-MCP and av-network-mcp in edge mode.
- **Connector plugin:** a Q-SYS plugin on the Core that opens the connection itself, with no extra hardware.

## Decision

1. **The edge box is the primary edge.** Use it for any site with more than one room, more than one Core, a Dante or network-heavy design, or any Tier 2 or Tier 3 writes.
2. **The connector plugin is a supported fallback** for small sites where a box isn't worth it. It is limited to Tier 1 reads plus a short Tier 2 allowlist. It can also run beside a box as an independent heartbeat.
3. **Both speak the same edge protocol** (below). The gateway treats them alike, so a site can start on the plugin and move to a box without changing the gateway, the tenant map or the allowlist.

## Options compared

| | Edge box | Connector plugin |
|---|---|---|
| **When the Core is down** | Stays up and reports "Core offline" or "rebooting" to the ticket | Goes down with the Core; can't report the most common "system down" ticket |
| **Reach** | QRC, Core Manager API, QDP discovery, every Core on site; Dante, PTP, IGMP, switches and PoE through av-network-mcp | Only components whose Script Access is `Script` or `All`; no network or Dante checks |
| **Updates** | Update the container; the design isn't touched | Changing the plugin means pushing the design, and Save to Core & Run interrupts the room |
| **Secrets and TLS** | Mutual TLS or a pinned CA; secret in a file or vault with OS permissions; normal rotation and patching | See [Plugin constraints](#plugin-constraints): weaker storage, limited TLS control |
| **Effect on the room** | Separate process; a bug can't affect audio | Runs in the Core's script engine beside the room's own logic |
| **Second safety layer** | Q-SYS-MCP `read_only` / `safe_remediation` and av-network-mcp's write gate enforce limits again on site, with a local audit log | None beyond the gateway |
| **Cost** | Hardware or a VM, plus one more host to patch and harden | Free, works on any Core |

**Security:** the box is ahead, because the plugin's secret storage and TLS options are weaker. The box's own cost is one more host on the AV VLAN, so it carries the hardening list below.

**Flexibility:** the box wins clearly. One box covers every Core at a site and the network, and it is where drift detection and health history (Q-SYS-MCP 5.7, 5.8) run.

## Edge protocol

[`docs/edge-protocol.md`](../edge-protocol.md) has the details as built. This is the shape.

- **Transport:** one outbound WebSocket over TLS (`wss://`) from the edge to the gateway on port 443, which most client firewalls already allow.
- **Edge → gateway authentication:**
  - Box: mutual TLS with a per-site client certificate.
  - Plugin: a per-site bearer token in the WebSocket `Authorization` header (Q-SYS `ws:Connect` accepts a headers table).
  - The gateway maps the credential to **one** site in the tenant map; a site can never claim another site's ID.
- **Gateway → edge authentication:** the box pins the gateway's CA. For the plugin, see [To verify](#to-verify).
- **Messages (JSON, one per frame):**
  - `hello` (edge → gateway): site ID, version, the Cores it serves, the tools it will run. The edge kind comes from its credential.
  - `request` (gateway → edge): request ID, Q-SYS-MCP tool name, Core ID, arguments, expiry time. The tool name is sent rather than the catalog action, so the action-to-tool mapping lives only in the gateway and the site can check it against its own toolset.
  - `response` (edge → gateway): request ID, result, and for writes the **previous value**, so the gateway can audit and reverse.
  - `event` (edge → gateway): heartbeat, Core fault and recovery, Core offline.
- **Replay and staleness:** request IDs are single-use and expired requests are refused by the edge.
- **Liveness:** heartbeat every 30 s; the gateway marks the edge offline after three missed beats. The edge reconnects with exponential backoff and jitter.
- **Defence in depth:** the edge checks each request against its own local policy (Q-SYS-MCP 5.4) before acting. A gateway bug or compromise can't exceed what the site itself allows.

## Edge box requirements

- **Host choice, in order of preference:**
  1. An integrator-owned small PC on the AV VLAN: simplest to control and patch.
  2. A VM on the client's hypervisor, where client IT agrees to support it.
  3. The NETGEAR GB406, once its support for third-party containers is verified (Q-SYS-MCP Phase 4 note).
- **Hardening:** no inbound ports (outbound 443 only); SSH disabled or limited to the integrator's VPN; automatic OS security updates; containers run as non-root with a read-only root filesystem; QRC credentials and the site certificate readable only by the edge process; disk encryption where the hardware supports it.
- **Runs:** Q-SYS-MCP and av-network-mcp from one `docker-compose` (av-network-mcp N3.1), with writes off by default.

## Plugin constraints

From the Q-SYS documentation (links under [Sources](#sources)):

- **Script Access:** a plugin reaches other components through `Component.New()`, which needs Script Access `Script` or `All`. `External` is for QRC only and does **not** allow script access.
- **WebSocket:** Q-SYS Lua has a WebSocket client (`WebSocket.New()`, `ws:Connect("wss", host, path, port, …)`) with an optional headers table, so token authentication is possible.
- **Certificate checking:** the docs don't say how `ws:Connect` validates the server certificate, or whether it accepts a custom CA or client certificate.
- **Mutual TLS:** documented only for raw `TcpSocket:NewTls()`, with certificate files loaded from `media/TLS_Certificates/`. Using it would mean writing WebSocket framing in Lua.
- **Secret storage:** a token in plugin properties is saved in the design file, so anyone who can open the design can read it. A file under the Core's `media/` storage keeps it out of the design and is the preferred place.
- **Load:** keep heartbeats and polling light; the plugin shares the script engine with the room's own control logic.

## To verify

Before the plugin option is built:

- [ ] Whether `ws:Connect("wss", …)` validates the gateway's certificate, and against which CA store. If it doesn't, the plugin needs mutual TLS over `TcpSocket:NewTls()` or a different authentication approach.
- [ ] Whether a Lua script can read a token file from `media/`, and which users can read that location.
- [ ] Whether a plugin can detect its own Core's redundancy or standby state, so a backup Core doesn't open a second link.

Before the box option ships:

- [ ] GB406 support for third-party containers on the target firmware.
- [ ] QDP multicast and Dante mDNS reception from the container with `network_mode: host`.

## Consequences

- Gateway **G0.1** must accept both credential types (client certificate and bearer token) and bind each one to a single site.
- **Q-SYS-MCP 5.16** builds edge mode to this protocol, and **av-network-mcp N3.1** ships the combined container.
- **Q-SYS-Plugins** gets the connector plugin later, after the [To verify](#to-verify) items. Its README must say `Script` or `All` for Script Access.
- The tenant map (G0.2) records each site's edge kind, so the gateway can refuse Tier 3 actions for plugin-only sites.

## Sources

- [Q-SYS Help: Component (Lua), Script Access](https://help.qsys.com/Content/Control_Scripting/Using_Lua_in_Q-Sys/Component.htm)
- [Q-SYS Support: Script Access in 9.5 and higher](https://support.qsys.com/awareness%7C-script-access)
- [Q-SYS Help: Lua WebSocket](https://help.qsys.com/Content/Control_Scripting/Using_Lua_in_Q-Sys/lua_web_socket.htm)
- [Q-SYS Help: HttpClient](https://help.qsys.com/Content/Control_Scripting/Using_Lua_in_Q-Sys/HttpClient.htm)
- [Q-SYS Help: TcpSocket (TLS)](https://help.qsys.com/Content/Control_Scripting/Using_Lua_in_Q-Sys/TcpSocket.htm)
