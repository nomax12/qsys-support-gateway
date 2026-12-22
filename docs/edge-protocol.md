# Edge protocol v1

How a site's edge (an on-site box or the connector plugin) talks to the gateway. [ADR 0001](adr/0001-edge-link.md) explains why it works this way.

- **Schemas:** [`src/edge/protocol.ts`](../src/edge/protocol.ts)
- **Gateway end:** [`src/edge/edgeLink.ts`](../src/edge/edgeLink.ts)
- **Reference site end:** [`src/edge/edgeClient.ts`](../src/edge/edgeClient.ts). Q-SYS-MCP 5.16 should behave the same way.

## Connecting

The edge opens one outbound WebSocket to `wss://<gateway>/edge/link`. It signs in during the HTTP upgrade:

- **Plugin:** `Authorization: Bearer <token>`
- **Box:** a client certificate signed by the CA in `GATEWAY_TLS_CLIENT_CA`

A bad credential gets HTTP `401`, and a disallowed `Host` or `Origin` gets `403`. After the upgrade, the edge has 10 seconds to send `hello`. Every message is one JSON text frame, and unknown fields are ignored.

```json
{ "type": "hello", "protocol": 1, "siteId": "example-main-campus", "version": "q-sys-mcp/0.2.0",
  "cores": ["chapel-core"], "tools": ["qsys_status", "qsys_get_system_health"] }
```

`cores` uses the Core IDs from the gateway's tenant map. `tools` lists the Q-SYS-MCP tools this site is willing to run.

| Field | Limit |
|---|---|
| `cores` | 1 to 200 IDs. An empty list is refused. |
| `tools` | Up to 200 names |
| Every ID and tool name | 1 to 128 characters |
| `version` | Up to 64 characters |

A message outside these limits closes the socket with `4400`. The gateway answers a good `hello` with:

```json
{ "type": "welcome", "protocol": 1, "gatewayTime": "2026-12-22T13:00:00.000Z", "heartbeatSeconds": 30 }
```

## Requests

```json
{ "type": "request", "id": "8f0c…", "coreId": "chapel-core", "tool": "qsys_get_system_health",
  "args": { "nameFilter": "amp" }, "expiresAt": "2026-12-22T13:00:20.000Z" }
```

The edge must check all of these before it runs anything:

1. **Not expired.** Compare `expiresAt` with the gateway's clock, worked out from `gatewayTime`, because site clocks are often wrong.
2. **ID not used before.** Remember each ID until it expires.
3. **Tool allowed** by the site's own list, whatever the gateway asks for.
4. **Core served** by this edge. The Core is named only in `coreId`, never in `args`.

```json
{ "type": "response", "id": "8f0c…", "ok": true, "result": { } }
{ "type": "response", "id": "8f0c…", "ok": false, "error": { "code": "core_offline", "message": "…" } }
```

Error codes are `expired`, `refused`, `core_offline` and `failed`. Messages are at most 500 characters. For writes (G3), `result` will also have to carry the previous value.

## Events

```json
{ "type": "event", "event": "heartbeat" }
{ "type": "event", "event": "core_state", "coreId": "chapel-core", "state": "offline" }
```

- Send a heartbeat every `heartbeatSeconds`. The gateway drops an edge after three intervals without any message.
- Send `core_state` (`online`, `fault` or `offline`) after connecting and whenever it changes. Agents see it in `gateway_ticket_scope`. Only name Cores listed in `hello.cores`; any other closes the socket with `4400`.

## Reconnecting

Retry with exponential backoff and jitter, from 1 second up to 1 minute. Reset the delay only after a connection has lasted a minute.

| Close code | Meaning |
|---|---|
| `1001` | The gateway is stopping |
| `4400` | Invalid message |
| `4403` | The credential belongs to another site |
| `4406` | Unsupported protocol version |
| `4408` | No `hello` in time |
| `4409` | A newer connection used the same credential |
| `4410` | Heartbeats stopped |

Give each edge its own credential. Two edges sharing one will keep disconnecting each other.

## Limits

- Frames to the gateway: 4 MiB. Compression is off.
- 20 seconds per request, and 32 requests at a time per edge.
- When a box and a plugin both serve a Core, the gateway uses the box.

## Rotating a site's credential

1. Add a second credential for the same site, with a new ID, and restart the gateway.
2. Switch the edge to the new credential, and check the audit log for `edge_connected` with the new ID.
3. Remove the old credential and restart the gateway.

## Try it with the mock Core

In Q-SYS-MCP, with `QSYS_CORES_CONFIG` pointing at a file that maps `chapel-core` to `127.0.0.1:1710`:

```bash
npm run mock-core
npm run start:http
```

Here, with the gateway running and a plugin credential for the site:

```bash
npm run build
DEV_EDGE_SITE_ID=example-main-campus DEV_EDGE_CORES=chapel-core DEV_EDGE_TOKEN=<token> npm run dev-edge
```

`dev-edge` offers Tier 1 reads only and is for development. Agents need a ticket to reach the Core: [`freshservice.md`](freshservice.md#rehearse-without-freshservice) shows how to use a fake one.
