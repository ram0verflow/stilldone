# The site sandbox

Every Jira site that installs Still Done gets its own small system to look after. Judges break it on purpose; Still Done notices, reopens the work item with evidence, and closes it again when the outcome holds.

## What's in it

| Name in checks | Container | What runs |
| --- | --- | --- |
| `db` | `sd-<hash>-db` | Postgres 14 (alpine), so "upgrade to 16" is real work. Database `shop`, role `app` (password `app`), table `orders` with 500 rows. A first backup is taken at start into `/backups/latest.dump`. |
| `app` | `sd-<hash>-app` | A tiny HTTP service on port 8080 (busybox `nc` + `sandbox/bin/http-handler`). `/health` answers 200 only if it can log in to `db` as `app`; `/orders/count` returns the row count. |

`<hash>` is the first 12 hex characters of SHA-256 of the Jira cloud id, so names never reveal the site.

Helper scripts in `/sandbox/bin` (mounted read-only into both containers):

- `backup`: `pg_dump -Fc shop` to `/backups/latest.dump`
- `verify-restore`: restores the latest dump into a scratch database and prints its order count (exit 2 if there is no backup)
- `check-old-password-rejected`: exit 0 only if the old `app` password no longer works
- `seed.sql`: the starting data

## Isolation

- Each site has its own Docker network created with `--internal`: no route to the internet and none to other sites. The integration tests check both.
- Containers run with `--memory 512m --cpus 0.5 --pids-limit 256 --security-opt no-new-privileges`; the app container is also `--read-only`.
- The service reaches sandboxes by container IP, so it must run on the same Docker host.
- Sandboxes expire 6 hours after the site last used Still Done and are wiped; contracts on a wiped sandbox stop being checked so tickets don't "break" when a demo ends. A restart of the service picks running sandboxes back up.

## The break-it menu

Run from the issue panel (`/panel/act`) or `SandboxManager.act()`:

| Action | Breaks / repairs |
| --- | --- |
| `stop-db` / `start-db` | the database |
| `stop-app` / `start-app` | the app |
| `drop-orders` | drops the `orders` table |
| `delete-backup` / `take-backup` | the latest backup |
| `revoke-app-login` / `restore-app-login` | the app's database login (app `/health` goes 503) |
| `upgrade-db` | dump-and-restore upgrade to Postgres 16 under the same name; takes a fresh backup (~4 s) |

Only these named actions exist; there is no free-form command path from Jira into a sandbox.

## Not built yet

- A web terminal into the sandbox ("judge gets sysadmin access").
- Custom sandboxes (judge brings their own service).
- Repair: the fixer is report-only. The plan is a Bitbucket PR + Pipelines on a per-judge branch.
