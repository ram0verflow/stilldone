# Still Done

A remote agent for Jira (Atlassian Codegeist 2026). **The ticket is a controller for its outcome**: when a work item is assigned to Still Done it drafts an *outcome contract* (checks that prove the work is done), the person approves it, Still Done verifies it, and then keeps re-checking after Done. If the outcome stops being true, the work item reopens itself with evidence; when it holds again, it closes with evidence. Checks are deterministic; no AI runs in the loop.

```
Jira ──A2A JSON-RPC (FIT-signed)──▶ service ──▶ agent ──▶ contracts (SQLite)
                                        │                   ▲
       any request with a system token ─┴─▶ outbox ─Jira REST┘ reconciler ──▶ per-site sandbox (Docker)
```

## Layout

- `service/` the remote service (Node 22, TypeScript, no framework, one SQLite database)
  - `src/contract/` contracts, check runners (http / sql / exec / attestation), reconciler (per-contract lock, suspect → broken confirmation, inconclusive when the sandbox is gone)
  - `src/agent/` draft → approve → verify; the check catalogue drafter (`drafter.ts`, `facts.ts`); evidence text
  - `src/a2a/` A2A JSON-RPC: SendMessage, GetTask, CancelTask; tasks and contexts
  - `src/auth/fit.ts` Forge Invocation Token verification (RS256 via JWKS, node:crypto only)
  - `src/jira/` outbox (leases, per-work-item order, retries) + Jira REST client
  - `src/sandbox/` per-site sandbox manager; `sandbox/bin/` scripts inside it
  - `scripts/demo.ts` the whole loop on one machine, no Jira needed
- `forge/` the Forge app manifest and issue panel
- `scripts/` server setup, deploy, and the sandbox host firewall
- `docs/` [SANDBOX.md](docs/SANDBOX.md), [AUDIT.md](docs/AUDIT.md) (every audit finding and its fix), and the Atlassian reference pages used

## Run it

```
cd service
npm install
npm test            # 77 tests: unit + integration (integration needs Docker on Linux; the container-IP tests skip on macOS)
npm run demo        # sandbox, three work items, breaks, the reopen/close comments
FORGE_APP_ID=ari:cloud:ecosystem::app/<id> npm start   # 127.0.0.1:8080; Forge needs it behind public HTTPS
```

## Deploy

From a laptop with the repo: `SSH_KEY=~/.ssh/stilldone.pem bash scripts/deploy.sh ubuntu@<server-ip>` copies the committed code and runs `scripts/setup-server.sh` there (Docker, gVisor, Node 22, Caddy with an sslip.io HTTPS name, the sandbox firewall, and the systemd service). Then, in `forge/`: `forge deploy` and `forge install --demo-site`.
