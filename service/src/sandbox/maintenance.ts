// Planned work on a site's sandbox, like the Postgres upgrade. While it runs,
// the database and app restart and briefly answer nothing. Checking them then
// says nothing about the outcome, so their checks are inconclusive instead of
// failed: a holding work item doesn't reopen, and the panel says why it
// couldn't check rather than showing every check failing.
import { TargetUnavailable, type TargetResolver } from '../contract/runners.js';

/** The sandbox actions that restart services on purpose, and what to say meanwhile. */
export const MAINTENANCE: Record<string, string> = {
  'upgrade-db': 'the practice database is being upgraded to Postgres 16',
};

export class Maintenance {
  private readonly now = new Map<string, string>();

  /** Runs `work` as planned maintenance on a site when `action` is one. */
  async around<T>(siteId: string, action: string, work: () => Promise<T>): Promise<T> {
    const why = MAINTENANCE[action];
    if (!why) return work();
    this.now.set(siteId, why);
    try { return await work(); } finally { this.now.delete(siteId); }
  }

  /** Why the site's sandbox can't be checked right now, if it can't. */
  why(siteId: string): string | undefined {
    return this.now.get(siteId);
  }

  /** The site's targets, with sandbox targets unavailable while maintenance runs. */
  guard(siteId: string, targets: TargetResolver): TargetResolver {
    const busy = () => {
      const why = this.now.get(siteId);
      if (why) throw new TargetUnavailable(why);
    };
    return {
      ...targets,
      httpBase: (t) => { busy(); return targets.httpBase(t); },
      pgConfig: (t) => { busy(); return targets.pgConfig(t); },
      container: (t) => { busy(); return targets.container(t); },
    };
  }
}
