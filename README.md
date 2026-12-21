# Still Done

A Rovo agent for Jira (Atlassian Codegeist 2026). **Done should stay done.** Assign a work item to Still Done and it drafts an *outcome contract*: checks, taken from the work item's own words, that prove the work is done. A person approves it, Still Done checks it, moves the work item to Done only when every check passes, and keeps checking afterwards. If the outcome stops being true, the work item reopens itself with evidence; when it holds again, it closes with evidence. Epics and other parents roll up: a parent is done only while every child is done and still holds. Checks are deterministic: the drafter matches the text against a fixed catalogue, and no AI decides whether something holds.

It is a team of agents, each its own assignee: **Still Done · SRE** (Postgres version, latency budgets, backups that restore), **Still Done · QA** (data that must not be lost, routes, page text) and **Still Done · PM** (parents: done only while every child holds), plus the generalist and **Ask Still Done** in Rovo chat. A **project page** lists every watched outcome in a project and can create a sample release to try it on. An optional **workflow validator**, *Still Done outcome holds*, makes Jira refuse Done while a work item's checks are failing (a Jira admin adds it to the Done transition; JUDGES.md section 13). Its Rovo actions are also tools on **Atlassian's MCP server** (`rovo:mcp`), for Rovo Studio agents and MCP clients. Still Done is also its own **MCP server**: a coding agent such as Claude Code pairs with a one-time code entered in Jira (no keys), reads the evidence, repairs the practice sandbox and asks for a re-check; only Still Done's own checks close the work item.

For judges: [JUDGES.md](JUDGES.md) has the install link, a quick test that runs on one page (about 4 minutes to make the sample release true, break it and fix it, plus about 3 to watch an agent draft its checks) and a full walkthrough.

```
Jira ──A2A JSON-RPC (FIT-signed)──▶ service ──▶ agent ──▶ contracts (SQLite)
Rovo chat ──actions (FIT, as the user)──▶ │                   ▲
       any request with a system token ─┴─▶ outbox ─Jira REST┘ reconciler ──▶ checks
```

## What it can check

| Where | Checks | Works on a real site today |
|---|---|---|
| Jira itself | every child of a parent is done and its own outcome holds; no open linked bugs | yes |
| Public web addresses | an https address answers a status, within a time, showing a text (SSRF-guarded: public addresses only, pinned DNS, no redirects) | yes |
| A person | a sign-off that expires after N days | yes |
| The site's practice sandbox | Postgres version, table row counts kept, an endpoint answers in time, the latest backup restores; break and restore actions in the panel | yes, for trying Still Done safely |
| A team's private systems | the same SQL and HTTP checks against an internal database or service | yes, through the private-network runner (`npm run runner` in `service/`): it runs inside the team's network, only connects out over HTTPS, is paired with a one-time code from the Jira panel, runs read-only SQL (role, `default_transaction_read_only`, `BEGIN READ ONLY`, one statement) and HTTP only, never commands, and sends back evidence. With it paired, new drafts point their database and app checks at it; if it goes away those checks are inconclusive, not failed |

## Layout

- `service/` the remote service (Node 22, TypeScript, no framework, one SQLite database)
  - `src/contract/` contracts, check runners (sandbox http / sql / exec, public https in `public.ts`, Jira roll-up, attestation), reconciler (per-contract and per-site locks, suspect → broken confirmation, inconclusive when a target is gone)
  - `src/agent/` draft → approve → verify; the check catalogue drafter (`drafter.ts`, `facts.ts`); evidence text
  - `src/a2a/` A2A JSON-RPC: SendMessage, GetTask, CancelTask; tasks and contexts
  - `src/auth/fit.ts` Forge Invocation Token verification (RS256 via JWKS, node:crypto only)
  - `src/jira/` outbox (leases, per-work-item order, retries, sent at once while a system token is valid) + Jira REST client
  - `src/rovo/` the Ask Still Done actions, reading Jira as the asking user
  - `src/agent/roles.ts` the SRE, QA and PM agents: which checks each owns
  - `src/mcp/bridge.ts` the MCP server for any coding agent (Streamable HTTP; tested with the official MCP SDK client; pairing codes, tools, limits, and the audit trail: every sandbox change an agent makes is posted as a comment on the work items it was fixing)
  - `src/runner/` the private-network runner (`cli.ts`) and the service side that pairs it and hands it checks (`hub.ts`)
  - `src/project.ts` the project page and the sample release tree
  - `src/legal.ts` the privacy, terms and support pages
  - `src/sandbox/` per-site sandbox manager; `sandbox/bin/` scripts inside it
  - `scripts/demo.ts` the whole loop on one machine, no Jira needed
- `forge/` the Forge app manifest, the issue panel and the project page
- `scripts/` server setup, deploy, and the sandbox host firewall
- `docs/` [SANDBOX.md](docs/SANDBOX.md), [AUDIT.md](docs/AUDIT.md) (every audit finding and its fix), and the Atlassian reference pages used

## Run it

```
cd service
npm install
npm test            # unit + integration tests (integration needs Docker on Linux; the container-IP tests skip on macOS)
npm run demo        # sandbox, three work items, breaks, the reopen/close comments
FORGE_APP_ID=ari:cloud:ecosystem::app/<id> npm start   # 127.0.0.1:8080; Forge needs it behind public HTTPS
```

## Deploy

From a laptop with the repo: `SSH_KEY=~/.ssh/stilldone.pem bash scripts/deploy.sh ubuntu@<server-ip>` copies the committed code and runs `scripts/setup-server.sh` there (Docker, gVisor, Node 22, Caddy with an sslip.io HTTPS name, the sandbox firewall, and the systemd service). Then, in `forge/`: `forge deploy -e production`, and share the app with an installation link from the developer console (Distribution).
