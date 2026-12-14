# Hand-off: Still Done, 14 Dec 2026 (10:28 to 12:15 UTC)

Written by a Claude session that carried the build while the "Kestra Hacktober" Claude Code session was at its usage limit. Everything here is reversible work: code, tests, notes. Nothing was deployed, installed, published or submitted.

## What I read

- The Kestra Hacktober session's events from this morning's Codegeist research through its last action (writing `service/src/contract/reconciler.ts`, ~10:16 UTC): the Codegeist rules, the "ticket is a controller for its outcome" design, the per-judge sandbox idea, Bitbucket-based repairs, epics, and "the limit becomes how well you can define done".
- Not read: the earlier two months of that session (Kestra, locomo-research, blueprints work), and subagent chatter. If something from that history matters, check it there.

## What I rebuilt

The original session's files were never pushed, so I rebuilt them byte-for-byte from its Write calls: `service/package.json`, `service/tsconfig.json`, and `service/src/contract/{types,expect,runners,evaluate,store,reconciler}.ts`. Commit `14f0507`. Typecheck passes.

## What I added

- **Tests for the contract engine** (`c13f996`): expectations, runners against a local HTTP server, reconciler with a fake clock, and an integration test against real Postgres 16 in Docker.
- **The remote service** (`3ed2ddd`):
  - `src/auth/fit.ts` verifies Forge Invocation Tokens (RS256 via Atlassian's JWKS, node:crypto only; issuer, audience, expiry, app id, installation id).
  - `src/a2a/` handles Jira's A2A JSON-RPC: SendMessage, GetTask, CancelTask; streaming methods answer -32004.
  - `src/agent/` runs the flow: assignment → drafted contract (INPUT_REQUIRED) → "approve" → verify (COMPLETED with receipts, or "not true yet") → background re-checks; broke → reopen with evidence; restored → close with evidence. Other replies redraft; "no" rejects.
  - `src/agent/drafter.ts` is a template drafter (no AI): Postgres version, backup restores, "table X" has rows, app endpoint (+latency), password rotation, else an attested sign-off.
  - `src/jira/` is an outbox plus a Jira REST client. The outbox is drained by `/atlassian/tick`, which a Forge scheduled trigger calls with a fresh system token, so the service never holds long-lived tokens.
  - `src/tenants.ts` stores installations; a valid FIT also registers a site if the install event was missed.
  - `src/sandbox/manager.ts` gives every Jira site its own Postgres + app on an `--internal` Docker network, with resource limits, a 6 h TTL, reaping and a named "break it" menu. See `docs/SANDBOX.md`.
- **Demo, panel, Forge sketch, docs** (`0dde253`): `npm run demo` runs the whole loop locally with no Jira; `/panel/issue` and `/panel/act` serve an issue panel; `forge/manifest.yml` and `forge/src/frontend/index.jsx` sketch the Forge app.
- **Attested contracts** (`ce37a13`): approving is the sign-off; when it expires the work item reopens and asks for re-confirmation or an automatic check.
- **"Not true yet" and a real upgrade** (last commit): a contract that never held doesn't reopen anything; when it first holds, the work item closes with receipts. Sandboxes now start on Postgres 14, and the `upgrade-db` action does a real dump-and-restore to 16, so "Upgrade Postgres to 16" goes from not true to done in the demo.

## What I tested

- `cd service && npm install && npm test`: 35 tests pass (unit + integration; integration needs Docker).
  - FIT: 9 kinds of bad token are refused with 401 (wrong key, unknown kid, HS256, alg none, wrong audience/app id/issuer, expired, not yet valid).
  - Sites can't see each other's tasks or contracts; the panel runs only listed actions.
  - Sandboxes: start healthy, break and recover on each action, can't reach each other or the internet, and are reaped.
- `npm run demo`: two work items verified and one not true yet; the upgrade closes OPS-14; then a deleted backup reopens OPS-12 and a revoked DB login reopens OPS-13, each closing again on repair.
- `npm start` with a test app id serves `/healthz` and refuses unsigned A2A calls.

Not tested: anything against real Jira/Forge. `forge lint` was not run (installing the Forge CLI here was blocked), so lines marked VERIFY in `forge/manifest.yml` are unconfirmed, and the UI Kit panel has never been built.

## What's left (in the order I'd do it)

1. Abhiram: `forge register` (fills `app.id`), `forge lint`, fix VERIFY lines, host the service on public HTTPS next to a Docker daemon, `forge deploy`, `forge install` on his dev site. These are his steps; they need his Atlassian login.
2. Try a real assignment end to end; adjust the A2A message shape if Jira's differs from the docs (`src/a2a/types.ts`).
3. Repairs: replace `reportOnlyFixer` with the Bitbucket PR + Pipelines fixer on a per-judge branch.
4. An AI drafter behind the `Drafter` interface (the template one stays as fallback).
5. Sandbox: a web terminal; custom services.
6. Epic roll-up, JUDGES.md, the <5 min video, Devpost submission (Abhiram's).

## Open questions for Abhiram

- Which model runs the drafter and fixer, and who pays (Forge LLMs bill the developer)?
- Where the service is hosted (it needs Docker on the same host).
- Which public repo holds the per-judge fix branches.
- Isolated Cloud (`icLabel` in the FIT) is not handled; fine for the hackathon?

## Where the code is

- `/mnt/project-files/stilldone/` in this project: `stilldone.bundle` (full git history: `git clone stilldone.bundle stilldone`) and `stilldone-source.tar.gz`.
- GitHub: branch `still-done` on private `ram0verflow/locomo-research` (pushed with Abhiram's yes). It has its own history, not based on `main`, so check it out on its own: `git fetch origin still-done && git switch still-done` (or clone with `-b still-done`). `main` was not touched.
