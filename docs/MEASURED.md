# Measured: how often closed work comes back

Counted on 21 Dec 2026 against Apache's public Jira (issues.apache.org), with its search API. Anyone can rerun these.

## How often fixed issues were reopened

| What | JQL | Count |
|---|---|---|
| Resolved as Fixed in 2024 | `resolutiondate >= 2024-01-01 AND resolutiondate < 2025-01-01 AND resolution = Fixed` | 26,388 |
| ...of those, moved from Resolved or Closed back to Reopened, Open or In Progress at some point | the same, plus `AND (status changed from Resolved to Reopened OR status changed from Closed to Reopened OR status changed from Resolved to Open OR status changed from Closed to Open OR status changed from Resolved to "In Progress" OR status changed from Closed to "In Progress")` | 1,109 |

So about 1 in 24 (4.2%) of the issues fixed in 2024 had been closed once and then reopened. It is a lower bound: projects whose workflows use other status names aren't counted.

## How long after the close

Three samples of 100 issues that went from Resolved or Closed to Reopened (ordered by key, by resolution date and by creation date), read through `expand=changelog`. For each issue, the gap is from the first close to the first reopen after it.

| Sample | Issues with a usable history | Median gap | Reopened more than 7 days after the close |
|---|---|---|---|
| By key | 100 | 23 days | 72% |
| By resolution date (newest first) | 100 | 126 days | 84% |
| By creation date (oldest first) | 100 | 183 days | 79% |

Together: 285 different issues across 62 projects. The samples aren't random, so read the medians as a range, but in every sample most reopens came well over a week after the close. Jira only knew because someone went back and reopened the issue.

## How fast Still Done notices

- In the demo video, QA reopened the orders task 17 seconds after 100 orders were deleted.
- In the judge test on 21 Dec 2026, on a fresh project, the orders task and its Epic reopened within about 30 seconds of the break, and closed again within about 30 seconds of the restore.
- Still Done checks every minute by default and confirms a failure with a second check a few seconds later before it reopens anything.
