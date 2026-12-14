# Still Done

A remote agent for Jira (Atlassian Codegeist 2026). **The ticket is a controller for its outcome**: when a work item is assigned to Still Done it drafts an *outcome contract* (checks that prove the work is done), the person approves it, Still Done verifies it, and then keeps re-checking after Done. If the outcome stops being true, the work item reopens itself with evidence; when it holds again, it closes with evidence. Checks are deterministic; no AI runs in the loop.

```
Jira ──A2A JSON-RPC (FIT-signed)──▶ service ──▶ agent ──▶ contract store
                                        │                    ▲
       Forge scheduled trigger ──tick──▶ outbox ──Jira REST──┘ reconciler ──▶ per-site sandbox (Docker)
```

## Layout

- `service/` the remote service (Node 22, TypeScript, no framework)
  - `src/contract/` contracts, check runners (http / sql / exec / attestation), reconciler
  - `src/auth/fit.ts` Forge Invocation Token verification (RS256 via JWKS, node:crypto only)
  - `src/a2a/` A2A JSON-RPC: SendMessage, GetTask, CancelTask
  - `src/agent/` draft → approve → verify flow; template drafter; evidence text
  - `src/jira/` outbox + Jira REST client (comment, reopen, close)
  - `src/sandbox/` per-site sandbox manager; `sandbox/bin/` scripts inside it
  - `scripts/demo.ts` the whole loop on one machine, no Jira needed
- `forge/` the Forge app manifest and issue panel (not deployed)
- `docs/` sandbox notes and the Atlassian reference pages used

## Run it

```
cd service
npm install
npm test            # unit + integration (integration needs Docker)
npm run demo        # sandbox, three work items, a break, the reopen/close comments
FORGE_APP_ID=ari:cloud:ecosystem::app/<id> npm start   # serves :8080; Forge needs it on public HTTPS
```
