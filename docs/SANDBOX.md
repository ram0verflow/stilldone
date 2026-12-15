# The site sandbox

Every Jira site that uses Still Done gets its own small system to look after. Judges break it on purpose; Still Done notices, reopens the work item with evidence, and closes it again when the outcome holds.

## What's in it

| Name in checks | Container | What runs |
| --- | --- | --- |
| `db` | `sd-<hash>-db` | Postgres 14 (alpine), so "upgrade to 16" is real work. Database `shop`, role `app` (password `app`), table `orders` with 500 rows, and a first backup. Data and backups live on a named volume (`sd-<hash>-pg14`), so stopping, starting or restarting Docker keeps them. |
| `app` | `sd-<hash>-app` | A tiny HTTP service on port 8080 (busybox `nc` + `sandbox/bin/http-handler`). `/health` answers 200 only if it can log in to `db` as `app`; `/orders/count` returns the row count. |

`<hash>` is the first 12 hex characters of SHA-256 of the Jira cloud id. Names and labels never contain the cloud id itself.

Checks connect to the database as `stilldone_reader`, which has `pg_read_all_data` and nothing else. They also run inside a `READ ONLY` transaction, one statement at a time (extended protocol), so `select 1; commit; drop table orders` is an error.

Helper scripts in `/sandbox/bin` (mounted read-only):

- `backup`: `pg_dump -Fc shop` to the volume's `backups/latest.dump`
- `verify-restore`: restores the latest dump into a uniquely named scratch database and prints its order count (exit 2 if there is no backup)
- `seed.sql`: the starting data and the reader role

## Isolation

- **Network:** each site has its own Docker network created with `--internal`: no route to the internet and none to other sites. Its bridge is named `sdb<hash>`, and `scripts/sandbox-firewall.sh` (installed as a boot-time service by `setup-server.sh`) drops everything a sandbox sends to the host itself. Replies to connections the host opened, which are our checks, still pass. The service listens on 127.0.0.1 only, behind Caddy.
- **Containers:** every container runs as uid 70 (not root) with `--cap-drop ALL`, `--security-opt no-new-privileges`, a read-only root file system, `--memory 512m` (no swap), `--cpus 1` and `--pids-limit 256`.
- **gVisor:** on the public host, `SANDBOX_RUNTIME=runsc` runs sandboxes under gVisor. The free-form console is **off** unless it does.
- **Restarts:** containers use `--restart unless-stopped`. After a Docker or host restart, Docker brings back what was running, but not what a judge stopped.
- **Capacity:** at most `MAX_SANDBOXES` (default 20; the server sets 24) exist at once and two are created at a time. A site that hasn't used Still Done for `SANDBOX_TTL_HOURS` (72 by default, so a judge's sandbox survives a weekend) has its sandbox wiped (last use is stored in the database, so restarts don't reset it).

## When a check can't tell

If a site's sandbox doesn't exist (wiped, still being created) or Docker doesn't answer, checks are **inconclusive**. Nothing breaks, nothing reopens, and the contract is checked again soon. A container a judge stopped is different: that is a real failure, with "db is stopped" as the reason.

## The break-it menu

Run from the issue panel (`/panel/act`) or `SandboxManager.act()`. Actions on one site run one at a time.

| Action | Breaks / repairs |
| --- | --- |
| `stop-db` / `start-db` | the database (data is kept) |
| `stop-app` / `start-app` | the app |
| `pause-db` / `unpause-db` | freezes the database process |
| `drop-orders` | drops the `orders` table |
| `delete-orders` | deletes the 100 newest orders |
| `delete-backup` / `take-backup` | the latest backup |
| `revoke-app-login` / `restore-app-login` | the app's database login (`/health` goes 503) |
| `read-only-db` / `writable-db` | `default_transaction_read_only` on or off |
| `upgrade-db` | dump-and-restore to Postgres 16 on a fresh volume under the same name; puts the old database back if anything fails |

## The console

Judges can act as the sandbox's admin through `/panel/console`. It runs their own SQL (as the database owner) or a shell command in `db` or `app`. Rules:

- It is only available under gVisor.
- The site always comes from the signed Forge token, never from the request.
- Input is capped at 4000 characters and output at 8000.
- Each run gets 30 s, enforced inside the container too.

## Not built yet

- An interactive terminal (the console runs one command or SQL batch at a time).
- Custom sandboxes (judge brings their own service).
- Repair: the fixer is report-only. The plan is a Bitbucket PR + Pipelines on a per-judge branch.
