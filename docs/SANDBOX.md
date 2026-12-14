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

- Each site has its own Docker network created with `--internal`: no route to the internet and none to other sites. The integration tests check both, including from the console.
- Every container runs as uid 70 (not root) with `--cap-drop ALL`, `--security-opt no-new-privileges`, a read-only root file system, `--memory 512m` (no swap), `--cpus 0.5` and `--pids-limit 256`. The database's writable places are capped in-memory disks (`/var/lib/postgresql`, `/backups`, `/tmp`).
- On the public host, set `SANDBOX_RUNTIME=runsc` to run sandboxes under gVisor, which puts a user-space kernel between judge commands and the host.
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
| `delete-orders` | deletes the 100 newest orders |
| `pause-db` / `unpause-db` | freezes the database process |
| `read-only-db` / `writable-db` | `default_transaction_read_only` on or off |
| `fill-db-disk` / `free-db-disk` | fills the database's 256 MB disk, so writes fail |

## The console

Judges can also act as the sandbox's admin: `/panel/console` runs their own SQL (as the database owner) or a shell command in `db` or `app`. The site always comes from the signed Forge token, never from the request. Input is capped at 4000 characters, output at 8000, and each run at 30 s; the isolation above is the real boundary.

## Not built yet

- An interactive terminal (the console runs one command or SQL batch at a time).
- Custom sandboxes (judge brings their own service).
- Repair: the fixer is report-only. The plan is a Bitbucket PR + Pipelines on a per-judge branch.
