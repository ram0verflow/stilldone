// Still Done as an MCP server, so any coding agent (Claude Code, Codex, Gemini CLI, Cursor, VS Code, ...) can
// repair what broke: it asks what is broken, reads the evidence, works in the
// site's practice sandbox, and asks for a re-check. Still Done never takes the
// coding agent's word for it: only its own checks close the work item again.
//
// No keys. A coding agent connects without credentials and gets a short
// pairing code; a person signed in to Jira enters the code in the Still Done
// panel of any work item, which ties that one MCP session to their site. The
// session id lives only in the coding agent's memory and expires, so there
// is nothing to copy into a config file and nothing to leak from one.
import { randomBytes, randomUUID } from 'node:crypto';
import { agentName } from '../agent/roles.js';
import { when } from '../agent/agent.js';
import type { SandboxFacts } from '../agent/drafter.js';
import type { ContractStore } from '../contract/store.js';
import type { Contract } from '../contract/types.js';

export interface McpSandbox {
  actions: Record<string, string>;
  act(siteId: string, action: string): Promise<string>;
  consoleEnabled: boolean;
  console(siteId: string, kind: 'sql' | 'shell', input: string, service: 'db' | 'app'): Promise<{ ok: boolean; output: string }>;
}

export interface McpOptions {
  contracts: ContractStore;
  checkContract: (contractId: string) => Promise<unknown>;
  sandbox?: McpSandbox;
  facts: (siteId: string) => Promise<SandboxFacts>;
  now?: () => number;
  log?: (line: string) => void;
  /**
   * The audit trail: what a coding agent changed is posted as a comment on the
   * site's broken work items, so the change is on record where people look.
   */
  comment?: (siteId: string, issueKey: string, text: string) => void;
  /** How long to gather a burst of changes into one comment. */
  auditDelayMs?: number;
}

/** One change a coding agent made in the sandbox. */
export interface AuditEntry { at: number; tool: string; detail: string; ok: boolean }

interface Session {
  id: string;
  siteId?: string;
  pairedBy?: string;
  code?: string;
  codeExpires?: number;
  createdAt: number;
  lastUsed: number;
}

export interface McpReply { status: number; headers: Record<string, string>; body?: unknown }

type Json = Record<string, unknown>;
interface RpcMsg { jsonrpc?: string; id?: string | number | null; method?: string; params?: Json }

export const MCP_LIMITS = {
  sessions: 500,
  unpairedMs: 15 * 60_000,
  idleMs: 12 * 60 * 60_000,
  codeMs: 10 * 60_000,
  /** Wrong codes a site may enter per window before it has to wait. */
  failedPairs: 10,
  failedWindowMs: 10 * 60_000,
} as const;

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
// No 0/O, 1/I/L: the code is read off one screen and typed into another.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ISSUE = /^[A-Z][A-Z0-9_]*-\d+$/;

const STATE_WORDS: Record<string, string> = {
  holding: 'holds', broken: 'broken', suspect: 'failed once, being confirmed', repairing: 'being repaired',
  not_yet: 'not true yet', unverified: 'not checked yet',
};

export class McpBridge {
  private sessions = new Map<string, Session>();
  private codes = new Map<string, string>();
  private audit = new Map<string, { entries: AuditEntry[]; keys: Set<string>; timer?: ReturnType<typeof setTimeout> }>();
  private failures = new Map<string, number[]>();
  private now: () => number;

  constructor(private o: McpOptions) {
    this.now = o.now ?? (() => Date.now());
  }

  /** One POST to /mcp. Never throws. */
  async handle(raw: string, sessionHeader: string | undefined): Promise<McpReply> {
    this.expire();
    let msg: RpcMsg;
    try { msg = JSON.parse(raw) as RpcMsg; } catch { return this.rpcError(null, -32700, 'Parse error', 400); }
    // Batches (allowed by the 2025-03-26 revision): each message on its own, answers in one array.
    if (Array.isArray(msg)) {
      const list = msg as unknown[];
      if (!list.length || list.length > 20) return this.rpcError(null, -32600, 'Invalid batch', 400);
      if (list.some((m) => (m as RpcMsg)?.method === 'initialize')) return this.rpcError(null, -32600, 'initialize cannot be batched', 400);
      const replies = await Promise.all(list.map((m) => this.handle(JSON.stringify(m), sessionHeader)));
      if (replies.some((r) => r.status === 404)) return replies.find((r) => r.status === 404)!;
      const bodies = replies.map((r) => r.body).filter((b) => b !== undefined);
      return bodies.length ? { status: 200, headers: {}, body: bodies } : { status: 202, headers: {} };
    }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return this.rpcError(msg?.id ?? null, -32600, 'Invalid request', 400);
    const isNotification = msg.id === undefined || msg.id === null;

    if (msg.method === 'initialize') {
      if (this.sessions.size >= MCP_LIMITS.sessions) return this.rpcError(msg.id ?? null, -32000, 'Too many sessions, try again later', 503);
      const s: Session = { id: randomUUID(), createdAt: this.now(), lastUsed: this.now() };
      this.sessions.set(s.id, s);
      const asked = String(msg.params?.protocolVersion ?? '');
      return {
        status: 200, headers: { 'mcp-session-id': s.id },
        body: { jsonrpc: '2.0', id: msg.id, result: {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'still-done', version: '1.0.0' },
          instructions: 'Still Done keeps Jira work items honest: each has an outcome contract of checks, re-run after Done; the work item reopens itself when the outcome stops being true. Start with pair, then list_broken. Read the evidence, fix the problem in the practice sandbox, then call recheck. Only Still Done\'s own checks close a work item again.',
        } },
      };
    }

    const s = sessionHeader ? this.sessions.get(sessionHeader) : undefined;
    if (!s) return this.rpcError(msg.id ?? null, -32001, 'Unknown or expired session: connect again', 404);
    s.lastUsed = this.now();

    if (isNotification) return { status: 202, headers: {} };
    if (msg.method === 'ping') return this.ok(msg.id!, {});
    // Some clients ask for these whatever the server's capabilities say; empty answers keep them happy.
    if (msg.method === 'resources/list') return this.ok(msg.id!, { resources: [] });
    if (msg.method === 'resources/templates/list') return this.ok(msg.id!, { resourceTemplates: [] });
    if (msg.method === 'prompts/list') return this.ok(msg.id!, { prompts: [] });
    if (msg.method === 'logging/setLevel') return this.ok(msg.id!, {});
    if (msg.method === 'tools/list') return this.ok(msg.id!, { tools: this.tools(s) });
    if (msg.method === 'tools/call') {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Json;
      try {
        const out = await this.call(s, name, args);
        return this.ok(msg.id!, { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return this.ok(msg.id!, { isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] });
      }
    }
    return this.rpcError(msg.id!, -32601, `Method not found: ${msg.method}`, 200);
  }

  /** DELETE /mcp: the client ends its session. */
  end(sessionHeader: string | undefined): boolean {
    const s = sessionHeader ? this.sessions.get(sessionHeader) : undefined;
    if (!s) return false;
    if (s.code) this.codes.delete(s.code);
    this.sessions.delete(s.id);
    return true;
  }

  /** A person in Jira entered a pairing code in the panel. */
  approve(code: string, siteId: string, accountId?: string): { ok: true } | { ok: false; error: string } {
    this.expire();
    // Codes are 6 characters from 31 (about 887 million), live 10 minutes and work once;
    // a site that keeps entering wrong ones is also made to wait.
    const recent = (this.failures.get(siteId) ?? []).filter((t) => this.now() - t < MCP_LIMITS.failedWindowMs);
    if (recent.length >= MCP_LIMITS.failedPairs) {
      this.failures.set(siteId, recent);
      return { ok: false, error: 'Too many wrong codes. Wait a few minutes, then ask the coding agent for a new one.' };
    }
    const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const id = this.codes.get(norm);
    const s = id ? this.sessions.get(id) : undefined;
    if (!s || !s.codeExpires || s.codeExpires < this.now()) {
      this.failures.set(siteId, [...recent, this.now()]);
      return { ok: false, error: 'That code is unknown or expired. Ask the coding agent for a new one.' };
    }
    s.siteId = siteId;
    if (accountId) s.pairedBy = accountId;
    this.codes.delete(norm);
    delete s.code; delete s.codeExpires;
    this.o.log?.(`mcp session paired for ${siteId}`);
    return { ok: true };
  }

  /** Paired sessions on a site, for the panel. */
  pairedOn(siteId: string): number {
    this.expire();
    return [...this.sessions.values()].filter((s) => s.siteId === siteId).length;
  }

  /** Ends every coding agent session on a site (the panel's "Disconnect", or an uninstall). */
  unpairSite(siteId: string): number {
    let n = 0;
    for (const s of [...this.sessions.values()]) if (s.siteId === siteId) { this.sessions.delete(s.id); n++; }
    return n;
  }

  // ---- tools ----

  private tools(_s: Session): Json[] {
    const issue = { issueKey: { type: 'string', description: 'Jira work item key, e.g. MOBL-76' } };
    // Every tool is listed from the start: clients read the list once, before
    // pairing, so a list that grew after pairing would never be seen. Until a
    // person pairs the session, every tool but pair refuses.
    const tools: Json[] = [
      { name: 'pair', description: 'Get a pairing code. A person enters it in the Still Done panel of any Jira work item to connect this session to their site. Call this first; the other tools work once the session is paired.', inputSchema: { type: 'object', properties: {} } },
      { name: 'list_broken', description: 'Work items on the paired Jira site whose outcome does not hold right now, with the failing checks and what they saw.', inputSchema: { type: 'object', properties: {} } },
      { name: 'get_evidence', description: 'A work item\'s outcome contract: every check, its latest result with observed and expected values, and recent history.', inputSchema: { type: 'object', properties: issue, required: ['issueKey'] } },
      { name: 'sandbox_status', description: 'What the practice sandbox has right now: Postgres version, tables, routes, backups.', inputSchema: { type: 'object', properties: {} } },
      { name: 'recheck', description: 'Ask Still Done to run a work item\'s checks now. If the outcome holds, Still Done closes the work item again with evidence.', inputSchema: { type: 'object', properties: issue, required: ['issueKey'] } },
    ];
    if (this.o.sandbox) {
      tools.push({ name: 'sandbox_action', description: 'Run one of the practice sandbox\'s named operations.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: Object.keys(this.o.sandbox.actions), description: Object.entries(this.o.sandbox.actions).map(([k, v]) => `${k}: ${v}`).join('; ') } }, required: ['action'] } });
      if (this.o.sandbox.consoleEnabled) {
        tools.push({ name: 'run_sql', description: 'Run SQL as the admin user on the practice sandbox\'s Postgres (database shop). Isolated per site under gVisor.', inputSchema: { type: 'object', properties: { sql: { type: 'string' } }, required: ['sql'] } });
        tools.push({ name: 'run_shell', description: 'Run a shell command inside the practice sandbox\'s database or app container.', inputSchema: { type: 'object', properties: { command: { type: 'string' }, service: { type: 'string', enum: ['db', 'app'] } }, required: ['command'] } });
      }
    }
    return tools;
  }

  private async call(s: Session, name: string, a: Json): Promise<unknown> {
    if (name === 'pair') return this.pair(s);
    const siteId = s.siteId;
    if (!siteId) throw new Error('Not paired yet. Call pair and have a person enter the code in Jira.');
    switch (name) {
      case 'list_broken': return this.broken(siteId);
      case 'get_evidence': return this.evidence(siteId, issueKeyOf(a));
      case 'sandbox_status': return this.o.facts(siteId);
      case 'recheck': return this.recheck(siteId, issueKeyOf(a));
      case 'sandbox_action': {
        const action = String(a.action ?? '');
        if (!this.o.sandbox || !Object.hasOwn(this.o.sandbox.actions, action)) throw new Error('Unknown action.');
        try {
          const done = await this.o.sandbox.act(siteId, action);
          this.record(siteId, { at: this.now(), tool: 'sandbox_action', detail: `${this.o.sandbox.actions[action]} (${action})`, ok: true });
          return done;
        } catch (e) {
          this.record(siteId, { at: this.now(), tool: 'sandbox_action', detail: `${this.o.sandbox.actions[action]} (${action})`, ok: false });
          throw e;
        }
      }
      case 'run_sql':
      case 'run_shell': {
        if (!this.o.sandbox?.consoleEnabled) throw new Error('The console is off on this host.');
        const input = String(name === 'run_sql' ? a.sql ?? '' : a.command ?? '');
        if (!input.trim()) throw new Error('Nothing to run.');
        const service = a.service === 'app' ? 'app' : 'db';
        const r = await this.o.sandbox.console(siteId, name === 'run_sql' ? 'sql' : 'shell', input, name === 'run_sql' ? 'db' : service);
        this.record(siteId, { at: this.now(), tool: name, detail: oneLine(input), ok: r.ok });
        return r.output || (r.ok ? '(no output)' : '(failed, no output)');
      }
      default: throw new Error(`Unknown tool ${name}.`);
    }
  }

  /** Notes a change and posts the burst as one comment once the agent goes quiet. */
  private record(siteId: string, e: AuditEntry): void {
    this.o.log?.(`mcp ${siteId} ${e.tool} ${e.ok ? 'ok' : 'failed'}: ${e.detail}`);
    const a = this.audit.get(siteId) ?? { entries: [], keys: new Set<string>() };
    a.entries.push(e);
    // The work items open at the time of the change: a fix that closes them still lands on them.
    for (const k of this.openKeys(siteId)) a.keys.add(k);
    if (a.entries.length > 50) a.entries.splice(0, a.entries.length - 50);
    if (a.timer) clearTimeout(a.timer);
    a.timer = setTimeout(() => this.flushAudit(siteId), this.o.auditDelayMs ?? 30_000);
    a.timer.unref?.();
    this.audit.set(siteId, a);
  }

  private openKeys(siteId: string): string[] {
    return this.o.contracts.bySite(siteId).filter((c) => this.o.contracts.isActive(c.id))
      .filter((c) => ['broken', 'suspect', 'repairing', 'not_yet'].includes(this.o.contracts.status(c.id)?.state ?? ''))
      .map((c) => c.issueKey);
  }

  /** Posts the gathered changes on the work items that were open while they were made. */
  flushAudit(siteId: string): number {
    const a = this.audit.get(siteId);
    this.audit.delete(siteId);
    if (!a?.entries.length || !this.o.comment) return 0;
    if (a.timer) clearTimeout(a.timer);
    const keys = a.keys;
    const lines = a.entries.map((e) => `- ${new Date(e.at).toISOString().slice(11, 19)} UTC · ${TOOL_WORDS[e.tool] ?? e.tool}: ${e.detail}${e.ok ? '' : ' (failed)'}`);
    const text = [`Still Done: While this was open, a coding agent connected over MCP changed this site's sandbox:`, ...lines,
      '', 'It was paired from the Still Done panel. Only Still Done\'s own checks decide whether this is done again.'].join('\n');
    for (const k of keys) this.o.comment(siteId, k, text);
    return keys.size;
  }

  private pair(s: Session): string {
    if (s.siteId) return 'This session is already paired with a Jira site. Call list_broken.';
    if (!s.code || !s.codeExpires || s.codeExpires < this.now()) {
      if (s.code) this.codes.delete(s.code);
      let code = '';
      do { code = [...randomBytes(6)].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join(''); } while (this.codes.has(code));
      s.code = code; s.codeExpires = this.now() + MCP_LIMITS.codeMs;
      this.codes.set(code, s.id);
    }
    const shown = `${s.code.slice(0, 3)}-${s.code.slice(3)}`;
    return `Pairing code: ${shown}\nAsk the person to open any work item in Jira, open the Still Done panel, choose "Connect a coding agent" and enter ${shown}. The code works once, for 10 minutes. Then call list_broken.`;
  }

  private broken(siteId: string) {
    const rows = this.o.contracts.bySite(siteId).filter((c) => this.o.contracts.isActive(c.id))
      .map((c) => ({ c, s: this.o.contracts.status(c.id) }))
      .filter(({ s }) => s && ['broken', 'suspect', 'not_yet', 'repairing'].includes(s.state));
    if (!rows.length) return { answer: 'Every outcome Still Done watches on this site holds right now.', items: [] };
    return {
      items: rows.map(({ c, s }) => ({
        issueKey: c.issueKey, outcome: c.outcome, watchedBy: agentName(c.role), state: STATE_WORDS[s!.state] ?? s!.state,
        ...(s!.brokeAt ? { since: when(s!.brokeAt) } : {}),
        failing: this.latest(c).filter((x) => !x.ok),
      })),
    };
  }

  private evidence(siteId: string, issueKey: string) {
    const c = this.active(siteId, issueKey);
    const s = this.o.contracts.status(c.id);
    return {
      issueKey, outcome: c.outcome, watchedBy: agentName(c.role), state: s ? STATE_WORDS[s.state] ?? s.state : 'unknown',
      ...(s?.brokeAt ? { brokeAt: when(s.brokeAt) } : {}),
      checks: this.latest(c),
      history: this.o.contracts.history(c.id, 5).map((h) => ({ at: when(h.at), holds: h.holds, timesSeen: h.seen, failing: h.evidence.filter((e) => !e.ok).map((e) => e.checkId) })),
    };
  }

  private async recheck(siteId: string, issueKey: string) {
    const c = this.active(siteId, issueKey);
    await this.o.checkContract(c.id);
    const s = this.o.contracts.status(c.id);
    const checks = this.latest(c);
    const holds = s?.state === 'holding';
    return {
      issueKey, holds, state: s ? STATE_WORDS[s.state] ?? s.state : 'unknown', checks,
      next: holds
        ? `It holds. ${agentName(c.role)} is closing ${issueKey} again with this evidence.`
        : s?.state === 'suspect' ? 'One check failed; Still Done confirms in a few seconds. Call recheck again shortly.' : `Still failing. ${issueKey} stays open.`,
    };
  }

  private latest(c: Contract) {
    const v = this.o.contracts.history(c.id, 1)[0];
    return c.checks.map((x) => {
      const e = v?.evidence.find((y) => y.checkId === x.id);
      return { check: x.title, ok: e?.ok ?? false, observed: e?.observed ?? 'not run yet', expected: e?.expected ?? '', ...(e?.error ? { error: e.error } : {}) };
    });
  }

  private active(siteId: string, issueKey: string): Contract {
    const c = this.o.contracts.forIssue(siteId, issueKey).find((x) => this.o.contracts.isActive(x.id));
    if (!c) throw new Error(`${issueKey} has no outcome contract on this site.`);
    return c;
  }

  // ---- plumbing ----

  private expire(): void {
    const t = this.now();
    for (const s of [...this.sessions.values()]) {
      const limit = s.siteId ? MCP_LIMITS.idleMs : MCP_LIMITS.unpairedMs;
      if (t - s.lastUsed > limit) { if (s.code) this.codes.delete(s.code); this.sessions.delete(s.id); }
    }
  }

  private ok(id: string | number, result: unknown): McpReply {
    return { status: 200, headers: {}, body: { jsonrpc: '2.0', id, result } };
  }

  private rpcError(id: RpcMsg['id'], code: number, message: string, status: number): McpReply {
    return { status, headers: {}, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } };
  }
}

function issueKeyOf(a: Json): string {
  const k = String(a.issueKey ?? '').trim().toUpperCase();
  if (!ISSUE.test(k)) throw new Error('issueKey must look like MOBL-76.');
  return k;
}

const TOOL_WORDS: Record<string, string> = { sandbox_action: 'ran the action', run_sql: 'ran SQL', run_shell: 'ran a command' };

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 160 ? `${t.slice(0, 157)}…` : t;
}
