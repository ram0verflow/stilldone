# Still Done: a guide for judges

**Done should stay done.** You assign a Jira work item to Still Done. It turns the work item's text into checks of the real outcome, closes the item only when they pass, and then keeps checking. If the outcome stops being true, it reopens the item with evidence. When it holds again, it closes it with receipts. Epics and other parent items roll up their children.

Still Done is a small team of agents, each its own assignee in Jira: **Still Done · SRE** (database versions, response times, backups), **Still Done · QA** (data that must not be lost, routes, page text), **Still Done · PM** (Epics and other parents: done only while everything under them stays done), and the generalist **Still Done**. **Ask Still Done** answers questions in Rovo chat.

Every site gets its own small practice system, a Postgres database and a web app, so you can break things and watch Jira react. Nothing needs to be installed on your computer.

## Before you start (read this first)

- **Steps 1 to 4 work on any Jira Cloud site where you are an admin, with or without Rovo.** Only step 5, assigning work to an agent, needs Rovo (there's an **Ask Rovo** button at the top when it's on).
- **The agents take about 5 minutes to appear** in the Assignee field after you install. Steps 1 to 4 take about that long, so do them first and the agents are ready when you get to step 5.
- **Rovo's agent session sometimes needs a reload:** if **Open chat** is greyed out, or a session still says Working after a minute, reload the page. That's Jira, not Still Done.
- Demo sites may show a "How we use Jira" welcome dialog, and a fresh site may ask "What kind of work do you do?" the first time you open a work item. Close or answer these and carry on.

## Quick test (about 4 minutes on one page, plus about 3 to watch an agent draft)

Everything in steps 1 to 4 happens on Still Done's project page, which refreshes by itself and ticks off each step when Still Done sees it happen. Every change also lands on the work items, with a comment.

1. **Open the page and make a sample release.** In any software project, open the **Still Done** tab. If the project's tabs don't show it, look under **More**; in a new project, click **+** at the end of the tabs, choose **Still Done** under **Apps** and click **Add to navigation**. Click **Create sample release tree**. It creates an Epic and three tasks, each with the checks its agent would draft (labelled as set up by the sample). Within about 20 seconds the orders and storefront tasks hold, so Still Done closes them with receipts; the Postgres task and the Epic are **not true yet**.
2. **Make it true.** Click **Upgrade the database to Postgres 16** (about a minute). While the database restarts, checks that need it wait instead of failing. Then the Postgres task moves to **Done** with a comment listing what each check saw, and with all three tasks holding, the Epic closes.
3. **Break it.** Click **Delete the 100 newest orders**. Within a minute QA reopens the orders task ("saw 400, expected ≥ 500") and the Epic reopens behind it, both with a comment saying what stopped being true.
4. **Fix it.** Click **Restore missing orders from the latest backup**. Within a minute Still Done closes the orders task and the Epic again, with a comment saying how long the outcome was broken.
5. **Watch an agent draft its own checks.** Open the storefront task (the page links it) and set its **Assignee** to **Still Done · SRE**. Don't pick **Ask Still Done**; it's the chat agent. In its agent session it drafts the checks (the storefront within 1500 ms, the health endpoint within 500 ms). Reply **`approve`**: its checks replace the sample's, it confirms they hold, and step 5 ticks off on the project page.

The same break and fix buttons, and a dozen more (stop the app, freeze the database, delete the latest backup), are in each work item's **Still Done** panel (apps icon next to the title) under **Practice sandbox**. Optional: in Rovo chat, ask **Ask Still Done** "What is broken right now?" after step 3, or connect a coding agent (below) and let it do step 4. The numbered sections below walk through everything from scratch, with your own work items.

## What you need

- A Jira Cloud site where you are an admin. The project page, the sample release tree, the panel and the sandbox work without Rovo. **To assign work items to the agents you need Rovo turned on**, since each agent is a Rovo agent. (Free developer sites don't include Rovo.)
- A Jira project with at least one work item. Any software project template works.

## 1. Install (about 1 minute)

Open the install link, choose your site and click **Install**:

https://developer.atlassian.com/console/install/3982779a-ba41-4d4c-b629-a3c030625ce5?signature=AYABeAuMjPTFKeJOWMGtaHa4NyIAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBBL1kOqPNkaNyQ2CFZNDaVQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDOYdImsgATwiGkvirgIBEIA7Af0ISl%2FxTv9msY2bjp%2F9fpk7z3gs%2BMMJyEk9SNdgyZGFlmsfmK4wtCO5qpqWEXKHy4ASOnSEW%2FOhs9UAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgH042LtrJ00tEXsNVoG7Af8AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMpep4%2BKfmJEsdx9gkAgEQgDtugcGNXH7R9cPC0kxhNVASoRnATVnoS2x2xEhqsNTUjQO97QlQBPnBwRzB0YeMN61UACLIqhXVtLnVMwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAa0qiMmsRxZI0QhuL7Nwij4AAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxMZTUrPiBHdFIsHe4CARCAOwVgBkuHWgvy2go9Gr%2FUKB0JxaF7gDL%2BEJvUzz95Qt64dHmOG7N48bJCFD9xVbBV198YOKzO9RcznBiIAgAAAAAMAAAQAAAAAAAAAAAAAAAAAKE%2BAMG2RD99gjN5cE9lXhL%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADLwhDmOJgreRNHLRUSnGZcyQZjX29K7Br594hRbKw75lDBV7NHzcmgP9m447WfPkaPVWCvjBb7KD3hMD2nCCQXw9IE%3D&product=jira

Your site's practice system starts by itself within about a minute of installing.

## 2. Make a work item to try it on

Create a work item, for example a Task, with this summary and description:

> **Summary:** Upgrade the shop database to Postgres 16
>
> **Description:** Upgrade Postgres to 16 and keep every order. The shop API health endpoint answers within 300 ms. Nightly backups must restore.

## 3. Open the Still Done panel

On the work item, click the **apps icon** next to the title and choose **Still Done**. The first time, the panel takes about 7–10 seconds to appear. That's Forge loading the app; after that it opens in about 2 seconds.

The panel shows the work item's outcome contract, with each check's pass or fail and what it saw. Under **Practice sandbox** are buttons to break and fix your practice system (open by default once a contract checks it; **Show** opens it otherwise).

## 4. Assign the work item to Still Done

Set the **Assignee** to **Still Done** (it's listed with the agents). Still Done answers in the work item's agent session with a draft of what "done" means (if the session's **Open chat** button is greyed out, reload the page), for example:

1. Postgres runs version 16
2. Table orders keeps at least its 500 rows
3. App answers /health with 200 within 300 ms
4. Latest backup restores into a scratch database

You can reply to change the draft:

- `remove 4` drops a check.
- `every 5 min` sets how often to re-check.
- `don't check backups` leaves something out.
- `also check https://www.atlassian.com within 1000 ms` adds a public web address. Only public https addresses are checked.
- `sign off` means a person confirms instead of automatic checks.
- `no` cancels.

Reply **`approve`**. Still Done checks right away. Your practice system starts on Postgres 14, so the answer is **"Not true yet"**, with what it saw for each check, and the work item stays open.

## 5. Make it true: the work item closes itself

In the panel, click **Upgrade the database to Postgres 16**. This takes a minute or two. When it finishes, the checks pass and Still Done moves the work item to **Done**, with a comment listing each check and what it saw (receipts).

## 6. Break it: the work item reopens

In the panel, click **Stop the app**. Within about a minute, Still Done reopens the work item and comments what stopped being true, and when. Then click **Start the app**: the work item closes again, with a comment saying how long it was broken.

Other things to try: **Freeze the database**, **Make the database read-only**, **Delete the latest backup** (fix with **Take a backup now**), **Delete the 100 newest orders** or **Drop the orders table** (fix either with **Restore missing orders from the latest backup**, as long as a backup exists).

## 7. Epics roll up

Create an Epic with two child work items and assign the Epic to Still Done. Its draft starts with *"Every child of the Epic is done and still holds"*.

- **Both children Done:** the Epic closes within about a minute.
- **A child reopened:** the Epic reopens and names that child.
- **A child Done in Jira but whose own Still Done outcome broke:** this also counts as not done.

## 8. Ask Still Done in Rovo chat

Open Rovo chat, choose the **Ask Still Done** agent and try:

- *What should done mean for this work item?* It proposes checks.
- *Is this work item still done?* It shows the contract, the latest evidence and the last break.
- *What is broken right now?*

Ask Still Done reads Jira as you, so it only talks about work items you can see.

## 9. The team: who watches what

Assign a work item to a specialist and it drafts only the checks it owns. Give **Still Done · SRE** a task that only says "keep every order" and it answers that nothing in it is its job and names **Still Done · QA**. Each agent signs its own comments ("Still Done · QA: this outcome stopped being true…").

## 10. Connect a coding agent (optional, any MCP client)

Still Done is a standard MCP server (Streamable HTTP, no keys) at `https://16-4-107-130.sslip.io/mcp`, so it works with whichever coding agent you use:

| Agent | Add it with |
|---|---|
| Claude Code | `claude mcp add --transport http stilldone https://16-4-107-130.sslip.io/mcp` |
| Codex CLI | `codex mcp add stilldone --url https://16-4-107-130.sslip.io/mcp` |
| Gemini CLI | `gemini mcp add --transport http stilldone https://16-4-107-130.sslip.io/mcp` |
| Cursor | `~/.cursor/mcp.json`: `{"mcpServers": {"stilldone": {"url": "https://16-4-107-130.sslip.io/mcp"}}}` |
| VS Code (Copilot agent mode) | `.vscode/mcp.json`: `{"servers": {"stilldone": {"type": "http", "url": "https://16-4-107-130.sslip.io/mcp"}}}` |
| A client that only runs local (stdio) servers | `npx mcp-remote https://16-4-107-130.sslip.io/mcp` as the server command |

Ask it to pair with Still Done. It shows a code like `ABC-123`; in any work item's **Still Done** panel, open **Coding agent → Connect a coding agent** and enter the code. No keys are copied anywhere: the code works once, for 10 minutes, and ties only that session to your site. The agent can list what is broken, read the evidence, work in your practice sandbox (SQL, shell, the same actions as the panel) and ask for a re-check. It can't close a work item: only Still Done's own checks do. Everything it changes in the sandbox is posted as a Still Done comment on the work items that were open at the time, so the fix is on record. **Disconnect all** in the panel ends every session.

## 11. Still Done's tools on Atlassian's MCP server (optional)

Still Done also exposes its Rovo actions as tools on the Atlassian MCP server (`rovo:mcp`): **list-broken**, **explain-outcome**, **check-now** and **propose-checks**. Custom agents in Rovo Studio can use them, and so can MCP clients once a site admin turns it on: Atlassian Administration → your site → Site settings → **Connected apps** → **Still Done** → Details → **Enable tools** (confirm **Enable**). Then add `https://mcp.atlassian.com/forge/3982779a-ba41-4d4c-b629-a3c030625ce5` to the client, sign in with Atlassian, pick your site and **Accept**. Verified on 17 Dec 2026: an MCP client listed the four tools and `list-broken` answered from the live site. These tools run as you and see only the work items you can see. They read and re-check; any status change still comes only from Still Done's own checks.

## 12. Your own systems (optional)

The practice sandbox is for trying Still Done safely. To check a real internal database or service, run the private-network runner next to it; it only connects out, so nothing needs to be opened:

```
cd service && npm ci
STILLDONE_URL=https://16-4-107-130.sslip.io RUNNER_DB_URL=postgres://readonly@db.internal/shop RUNNER_APP_URL=http://app.internal:8080 npm run runner
```

It prints a code; enter it in the same **Connect a coding agent** box. From then on new drafts on your site check your own database and app, read-only, and only the evidence leaves your network.

## 13. Make Jira refuse Done while an outcome is failing (optional)

Still Done reopens work after the fact. You can also stop anyone moving a work item to Done while its checks are failing:

1. As a Jira admin, open the workflow of a project you're trying Still Done in (company-managed: **Settings → Issues → Workflows**; team-managed: **Project settings → Workflow**).
2. Edit the transition into **Done**, add a validator (a rule in the new editor) and choose **Still Done outcome holds**. Save or publish the workflow.
3. Break an outcome (step 3 of the quick test), then try to drag the reopened work item to **Done**. Jira refuses with "Still Done: this outcome doesn't hold right now". Fix it and Still Done closes the work item itself.

Work items Still Done doesn't watch, and ones it has stopped watching, are not affected. Remove the validator before you uninstall Still Done: Jira treats a validator from an uninstalled app as failing.

## Good to know

- **The agents don't show up in Assignee?** Rovo isn't on for that site (there is no **Ask Rovo** button at the top). Turn it on in Atlassian Administration → Rovo, wait a few minutes, and reload: Still Done, Still Done · SRE, · QA, · PM and Ask Still Done then appear. Even with Rovo on, they can take about 5 minutes to appear after install. If they still don't show, email us at the address under **Help**. Everything else (the project page, the sample tree, the panel, the sandbox) works without Rovo; assigning work to agents doesn't.

- **Timing:** checks run every minute by default, a few seconds after a failure to confirm it. Jira updates usually land within a minute.
- **Please don't uninstall and reinstall during the test.** Uninstalling deletes everything Still Done holds for your site, and reinstalling gives the agent a new identity, so earlier assignments show as "(Deactivated)".
- **Sandbox lifetime:** an unused practice system is removed after 72 hours. It starts again when you next use Still Done, with fresh data.
- **Privacy:** https://16-4-107-130.sslip.io/privacy · Terms: https://16-4-107-130.sslip.io/terms · Status: https://16-4-107-130.sslip.io/healthz
- **Help:** mabhirama06@hotmail.com
