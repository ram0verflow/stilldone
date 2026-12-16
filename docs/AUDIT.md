# Audit, 14 Dec 2026

An independent review read every file. It reproduced most findings with probes against real Docker; the probes are not in the repo. Below is every finding, what changed, and the test that now covers it. Findings marked *unverified* depend on how live Jira behaves.

## Critical

| # | Finding | Fix | Test |
| --- | --- | --- | --- |
| C1 | Follow-up chat messages carry no user, so "approve" fell through and minted a new context | Contexts are looked up by (id, site); the user is recorded when the conversation starts; a message naming a context never gets a new one | `agent.test.ts`: approving works when Jira sends no user |
| C2 | The issue panel could call any route (uninstall, tick, A2A) | Every route checks the token's module: the panel module may only call `/panel/*`, and nothing else may call it. Its work item comes from the token | `remote.test.ts`: the issue panel can only reach panel routes |
| C3 | SSRF: a ticket's `//169.254.169.254/...` became a request from the service | Paths must match `^/(?!/)[A-Za-z0-9._~/-]*$`, URLs are built from the target's origin and checked, bodies are read to 64 KB. The drafter only offers routes the app has | `runners.test.ts`: checks never leave their target; `drafter.test.ts`: nothing the ticket says becomes a URL |

## High

| # | Finding | Fix | Test |
| --- | --- | --- | --- |
| H1 | Sandboxes could reach the host through the bridge gateway | Sandbox bridges are named `sdb<hash>`; `sandbox-firewall.sh` (a boot-time service) drops what they send the host; the service binds 127.0.0.1 | `sandbox.test.ts`: sandboxes cannot reach each other, the internet, or the host |
| H2 | stop/start wiped the database (in-memory disks) | Named volume per Postgres major version | `sandbox.test.ts`: data survives stop/start |
| H3 | Infra failures counted as broken outcomes; a missing sandbox fell back to 0.0.0.0 | `TargetUnavailable` → inconclusive verdicts that never change state; no fallback address; `unless-stopped` restart policy | `reconciler.test.ts`: no sandbox or no Docker is inconclusive; `runners.test.ts` |
| H4 | Concurrent checks of one contract sent duplicate events | Per-contract lock for every caller; confirmation needs real time to pass | `reconciler.test.ts`: concurrent checks produce one event |
| H5 | `verify-restore` used a fixed scratch database | Unique name per run | `sandbox.test.ts`: concurrent restore checks |
| H6 | Outbox: duplicates, no ordering, silent drops, 5 s trigger limit | Leases, one item per work item in order, superseding, step tracking, backoff for 2 days; tick answers 202 and drains in the background; any request with a system token drains | `outbox.test.ts` (7 tests) |
| H7 | No caps or fairness | Sandbox cap and creation limit; per-site lock on act/console; contract cap per site; `due()` takes at most 5 per site per round | `sandbox.test.ts` (cap), `agent.test.ts` (contract cap), `reconciler.test.ts` (fairness) |
| H8 | Sandbox creation blocked install and A2A requests | Agent answers WORKING at once and drafts in the background; `onActivity` never blocks | `agent.test.ts`, `remote.test.ts` |
| H9 | "ok but also…" approved; negations added checks | Only a bare approval approves; edits are operations (`remove 2`, `every 5 min`, add/remove by description) | `agent.test.ts`: only a bare approval approves |
| H10 | Console could run on plain runc | Console refuses unless the runtime is `runsc` | `sandbox.test.ts`, `remote.test.ts` |

## Medium

| # | Finding | Fix |
| --- | --- | --- |
| M1 | `select 1; commit; drop …` escaped read-only | Extended protocol (one statement) + read-only role + READ ONLY transaction (`postgres.test.ts`) |
| M2 | Duplicate contracts per work item; cancel didn't stop tracking | One active contract per work item (supersede); cancel deactivates; verification won't overwrite a cancel (`agent.test.ts`) |
| M3 | Retry lost the summary | Context stores the work item (`agent.test.ts`) |
| M4 | WORKING tasks stuck after restart | `agent.recover()` at startup (`agent.test.ts`) |
| M5 | State change and outbox in different databases | One database; event and state in one transaction |
| M6 | Close picked "Won't Do"; reopen moved non-done items back; verified-at-approval never closed | Reads status first; prefers Done/Resolve, never Won't/Cancel; `became_true` closes (`outbox.test.ts`, `agent.test.ts`) |
| M7 | TTL reset on restart; reaped sites' contracts stuck | Last use stored in the database |
| M8 | Panel trusted the body's issue key; GetTask ignored the user | Issue key from the token; when the token names a user, other users' tasks are invisible (`remote.test.ts`, `agent.test.ts`) |
| M9 | Password-rotation template could never pass | Removed |
| M10 | `ensure()`/`upgrade-db` not idempotent | Creates only missing parts; upgrade rolls back |
| M11 | Timeouts left processes running in containers | `timeout -s KILL` inside the container for checks and the console |
| M12 | JWKS refresh failure = outage; malformed token = 500 | Keeps known keys on refresh failure; malformed tokens are 401 |
| M13 | Unbounded history | Consecutive identical results merge into one row with a count (`reconciler.test.ts`) |

## The drafter

Keyword matching was replaced by a catalogue of probes whose slots are filled only from what the site's sandbox has (`drafter.ts`, `facts.ts`). "Table of contents" can't become a SQL query, "site footer copy" can't become a health check, negated clauses remove checks, and when nothing matches the agent asks, listing what it can check. No LLM: the same ticket always gets the same draft. A model could later fill the same slots behind the `Drafter` interface; it would never write SQL or URLs.

## Live test on Jira, 15 Dec 2026

Cases A–G from the hand-off were run on one-atlas-zbtg.atlassian.net (Mobile Dev, a software project) against the live service. What broke, and the fix:

| Found live | Fix |
| --- | --- |
| Assigning failed: `docker run failed: Conflict. The container name "/sd-…-db" is already in use` (a leftover container without our label looked missing) | Snapshot finds containers by name; an unlabeled leftover is replaced; images are pulled first; a name conflict removes and retries once |
| "keep every order" didn't add the orders check | Plural table names also match their singular (not "in order to") |
| The panel's 15 buttons sat in one row; half, including the upgrade, were off-screen | Wrapping, grouped buttons; pass/fail lozenges; relative times |
| "Upgrade the database to Postgres 16": `Remote invocation timed out after 25 seconds` | `/panel/act` answers 202 after 15 s; the panel polls until the action ends |
| After a deploy, running containers had an empty `/sandbox/bin` (deploy.sh replaces the mounted directory) | Scripts are copied into `DATA_DIR/sandbox-bin`, which outlives deploys; `ensure()` heals containers without scripts |
| Under gVisor the app couldn't resolve `db` (no embedded DNS) | `--add-host db:<address>`, re-created when the address changes |
| A re-created database after the upgrade would have come back on 14 | Comes back on the newest volume; a failed upgrade removes its volume |
| /health took 600–900 ms under gVisor (a `tr` per header) | Built-ins only; ~150 ms |
| Latency checks flapped (175 ms ↔ 528 ms): a site's checks ran at once on half a CPU | One site's checks run one at a time; contract checks run in order; 1 CPU per container |
| Comments said "Moved MOBL-61 from 待办 to 已完成" | `Accept-Language: en-US` |
| Comments: raw ISO times, account ids, empty paragraphs, "Removed 1 check(s)" | Times in words, "signed today", bullet lists, the removed check's name |
| Console dropped typed characters | Uncontrolled TextArea |

`first call` shapes seen live (this confirms the open item below):

```
/a2a/json-rpc  rovo:agentConnector:still-done-agent  principal=yes systemToken=yes
/atlassian/tick  core:scheduledTrigger:outbox-tick  principal=no  systemToken=yes
/panel/issue  jira:issuePanel:still-done-panel  principal=yes systemToken=no
/panel/act  jira:issuePanel:still-done-panel  principal=yes systemToken=no
```

No `forbidden:` lines. `/atlassian/installed` and `/atlassian/uninstall` were not called during the test (no install or uninstall happened).

## Still open

- The service user is in the `docker` group, which is root-equivalent. A Docker socket proxy or rootless Docker would narrow that.
- The repair step (Bitbucket PR + Pipelines) isn't built; a person or a paired coding agent (over MCP) repairs the practice sandbox, and only Still Done's own checks close the work item again.

## Resolved since

- A team's private systems: the private-network runner (`service/src/runner/`, `a35896e`) runs inside the team's network, connects out only, is paired with a one-time code from the panel, and runs read-only HTTP and SQL checks, never commands (`runner.test.ts`).
- Coding-agent changes are on record: every sandbox action, SQL or shell command a paired agent runs is posted as a Still Done comment on the work items open at the time (`mcp.test.ts`).

- Install and uninstall triggers: verified live (`core:trigger:installed-trigger` brings a system token; `core:preUninstall:uninstall-trigger` purges the site's data and sandbox within about 30 s).
- Backend routes take calls only from the module that owns them (`ROUTE_OWNERS` in `server.ts`), and the panel takes the work item only from the signed token.
- A declined draft ends COMPLETED, so Jira no longer shows it as "paused".
- Jira updates go out as soon as they're queued, with the site's last system token while it is valid (about 3 h), instead of waiting for the 5-minute tick.
