# Work in progress: Jira checks and Epic/Initiative roll-up

This branch is unfinished. It typechecks and the existing tests pass, but
nothing new is wired into the agent or `main.ts` yet, and the new code has no
tests. Don't deploy it yet.

## Done on this branch

- `contract/types.ts`:
  - a new check kind `children` (`issueKey`, `require: 'done' | 'holding'`);
  - `Contract.autoClose` (roll-ups only, off by default).
- `contract/runners.ts`:
  - `TargetResolver.children?()`;
  - the `children` runner. Its evidence is counts only, never child keys, so a
    comment can't name items its reader may not see.
- `jira/tokens.ts`: `SystemTokens`, which keeps the latest system token per site.
  - It is held in memory only, never on disk or in logs.
  - A token is used until its JWT `exp` (if it has one) minus 30 s, for at most 1 h, or until Jira refuses it.
  - The first time a site sends a token, its lifetime is logged; when Jira refuses one, how long it lasted is logged.
- `jira/client.ts`:
  - `JiraError` (carries the HTTP status);
  - `ISSUE_KEY`;
  - `level()`, which reads the issue type's `hierarchyLevel`;
  - `children()`, which runs `parent = KEY` through `/rest/api/3/search/jql`, pages through results, caps at 500, and validates the key before it goes into JQL.
- `jira/access.ts`: `JiraAccess`, which reads Jira with the cached token.
  - Any failure is a `TargetUnavailable`, so the check is inconclusive. A 401 drops the token.
  - It joins each child with the state of its Still Done contract.
- `jira/outbox.ts`: `add(..., notBefore)` and `addCoalesced(..., windowMs)`.
  - The first change goes out at once. Later changes inside the window wait until the window ends and replace each other, so only the latest is sent.
  - The new table `outbox_bursts` holds when each window started.
- `contract/store.ts`: `recheckRollups(siteId, exceptId)` makes roll-up contracts due now.
  - It never recurses, so a loop in the hierarchy can't cause a storm of checks.
- `agent/drafter.ts`:
  - `probes.tableRows(table, min)` is the "no rows lost" baseline;
  - `probes.children(key, require, count)`;
  - `SandboxFacts.rowCounts`.
- `agent/facts.ts`: reads the Postgres version first, then exact row counts for up to 20 tables.

## Still to do

1. **`server.ts`**: in `authed()`, call `tokens.remember(cloudId, system)` when the system token header is present. On uninstall, call `tokens.forget(cloudId)`.
2. **`main.ts`**:
   - Create `SystemTokens` and `JiraAccess`.
   - `targetsFor` must not fail roll-ups when the site has no sandbox. Resolve the sandbox lazily, so only http/sql/exec checks throw its `TargetUnavailable`, and add `children: (k) => jira.children(siteId, k)`.
   - `reap()` should deactivate only contracts that have sandbox checks.
3. **`agent.ts`**:
   - **Options:** add `jira?: Pick<JiraAccess, 'level' | 'children'>`.
   - **Drafting:** look up the level and the children. Lookup failures are ignored.
     - If the item has children: prepend `probes.children(key, 'done', n)` and `probes.children(key, 'holding')`.
     - If its level is 1 or more and it has no children: add a note that the checks cover only part of it, and ask the person to add child items and assign it again.
   - **`Pending.autoClose`:** the edits "auto-close" and "no auto-close" toggle it. `renderDraft` needs a footer line that says which is on.
   - **`approve()`:** make it async. Re-read the facts and rebuild the `rows-*` probes with the count at approval. Copy `autoClose` onto the contract.
   - **`onContractEvent`:**
     - On every event, call `contracts.recheckRollups(c.siteId, c.id)`.
     - For roll-up contracts, write with `outbox.addCoalesced(..., 30 min)`.
     - When `autoClose` is off, became_true and restored send a `comment`, not a `close`.
     - Every comment ends with "Full history: the Still Done panel on this work item."
   - **"Paused" fix:** a decline ends the task as `TASK_STATE_COMPLETED`, not REJECTED. Update the agent test that asserts REJECTED.
4. **Panel route:** `/panel/issue` should accept `childKeys` (at most 100, each matching `ISSUE_KEY`) and return the Still Done state for each one. The panel fetches the child list itself, with `requestJira` as the viewing user, so it only ever shows children that user can see.
5. **Tests:**
   - the children runner;
   - `SystemTokens`: expiry, refusal, the 1 h cap, and that the token never appears in a log line;
   - `JiraClient.children` paging and the key check;
   - `addCoalesced`;
   - `recheckRollups`;
   - agent tests for a roll-up draft, auto-close on and off, the baseline, and decline completing.
6. **Afterwards:** the warm sandbox pool and pre-creating a sandbox on install, then update `docs/AUDIT.md` and the README.
