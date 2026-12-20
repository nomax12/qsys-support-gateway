# Test-only TLS fixtures

Generated for `tests/tls.test.ts`. **Never use these in a deployment**: the private keys are public.

- `ca.pem`: client CA the test server trusts (its key was deleted after signing).
- `server.pem` / `server.key`: self-signed server certificate for `localhost` and `127.0.0.1`.
- `box.pem` / `box.key`: box client certificate signed by `ca.pem`.
- `rogue.pem` / `rogue.key`: self-signed client certificate with the same name, not signed by `ca.pem`.
