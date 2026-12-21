// Issue panel: the outcome contract, its evidence, the judge's "break it"
// menu and (under gVisor) a console for their own sandbox. The server takes
// the work item from the signed Forge token, not from what we send.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Box, Button, CodeBlock, Heading, Inline, LoadingButton, Lozenge, SectionMessage, Spinner, Stack, Strong, Text, TextArea, Textfield } from '@forge/react';
import { invokeRemote } from '@forge/bridge';

/** What to say when the service itself didn't answer, instead of a bare HTTP code. */
const DOWN = 'Still Done’s service didn’t answer just now. It restarts by itself within seconds, so try again in a moment.';

const call = async (path, body = {}) => {
  let res;
  try { res = await invokeRemote({ path, method: 'POST', body }); } catch { throw new Error(DOWN); }
  if (res.status >= 500) throw new Error(DOWN);
  if (res.status >= 400) throw new Error(res.body?.error ?? `HTTP ${res.status}`);
  return res.body;
};

const tone = { holding: 'success', broken: 'removed', suspect: 'moved', repairing: 'inprogress', not_yet: 'new', unverified: 'default' };
const label = { holding: 'holds', broken: 'broken', suspect: 'checking again', repairing: 'repairing', not_yet: 'not true yet', unverified: 'not checked yet' };
const kind = { verified: 'verified', measured: 'measured', attested: 'attested (sign-off)' };
const watcher = { pm: 'Still Done · PM', sre: 'Still Done · SRE', qa: 'Still Done · QA' };

/** The sandbox actions, grouped so each "break" sits next to its "fix". */
const GROUPS = [
  ['Database', ['stop-db', 'start-db', 'pause-db', 'unpause-db', 'read-only-db', 'writable-db', 'upgrade-db']],
  ['App', ['stop-app', 'start-app', 'revoke-app-login', 'restore-app-login']],
  ['Data and backups', ['drop-orders', 'delete-orders', 'restore-orders', 'delete-backup', 'take-backup']],
];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleString();
}

function every(sec) {
  return sec >= 3600 ? `${sec / 3600} h` : sec >= 60 ? `${sec / 60} min` : `${sec} s`;
}

const when = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
function lasted(from, to) {
  const s = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  if (s < 60) return '';
  if (s < 3600) return ` for ${Math.round(s / 60)} min`;
  if (s < 86400) return ` for ${Math.round(s / 3600)} h`;
  return ` for ${Math.round(s / 86400)} d`;
}
const TL = { held: ['🟢', 'Held'], failed: ['🔴', 'Failed'], unknown: ['⚪', "Couldn't check"] };

/** Held, broke, came back: each stretch of the same result, newest first. */
function Timeline({ entries }) {
  if (!entries?.length) return null;
  return (
    <Stack space="space.050">
      <Heading size="xsmall">History</Heading>
      {entries.map((t, i) => (
        <Stack key={`${t.from}-${i}`} space="space.0">
          <Text size="small">{TL[t.state][0]} <Strong>{TL[t.state][1]}</Strong> from {when(t.from)}{i === 0 ? ' until now' : lasted(t.from, t.to)} · {plural(t.checks, 'check')}</Text>
          {t.failing.map((f) => <Text key={f.title} size="small" color="color.text.subtle">{f.title}: saw {f.observed}{f.expected ? `, expected ${f.expected}` : ''}</Text>)}
        </Stack>
      ))}
    </Stack>
  );
}

function Contract({ contract, status, history, timeline }) {
  const latest = history[0];
  const state = status?.state ?? 'unverified';
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Heading size="small">{contract.outcome}</Heading>
        <Lozenge appearance={tone[state] ?? 'default'} isBold>{label[state] ?? state}</Lozenge>
        <Lozenge>{kind[contract.type] ?? contract.type}</Lozenge>
      </Inline>
      {contract.role && <Text size="small" color="color.text.subtle">Watched by {watcher[contract.role] ?? 'Still Done'}{contract.sample ? ', with the checks it would draft, set up by the sample release tree' : ''}</Text>}
      {status?.inconclusive && (
        <SectionMessage appearance="warning"><Text>The sandbox couldn't be checked just now, so nothing changes until it can.</Text></SectionMessage>
      )}
      {contract.checks.map((c, i) => {
        const e = latest?.evidence.find((x) => x.checkId === c.id);
        // A mark inside the text: a Lozenge beside long text gets squeezed to "f…" in Jira's narrow column.
        const mark = !e ? '⚪ not run' : e.ok ? '✅ PASS' : '❌ FAIL';
        const detail = !e ? '' : e.error && !e.ok ? `${e.observed && e.observed !== 'no answer' ? `saw ${e.observed}; ` : ''}${e.error}` : `saw ${e.observed}${e.expected ? `, expected ${e.expected}` : ''}`;
        return (
          <Stack key={c.id} space="space.025">
            <Text><Strong>{mark}</Strong>  {i + 1}. {c.title}</Text>
            {detail && <Text size="small" color="color.text.subtle">{detail}</Text>}
          </Stack>
        );
      })}
      <Text>Checked {plural(status?.checks ?? 0, 'time')}, last {ago(status?.lastCheckedAt)}. Re-checked every {every(contract.intervalSec)}.</Text>
      <Timeline entries={timeline} />
    </Stack>
  );
}

function Console() {
  const [input, setInput] = useState('');
  const [out, setOut] = useState('');
  const run = async (k) => {
    if (!input.trim()) { setOut('Type a query or command first.'); return; }
    setOut('…');
    try { const r = await call('/panel/console', { kind: k, input, service: 'db' }); setOut(r.output); } catch (e) { setOut(String(e.message ?? e)); }
  };
  return (
    <Stack space="space.100">
      <Heading size="xsmall">Console (your sandbox only)</Heading>
      {/* Uncontrolled: with value= the panel's round trip per keystroke dropped
          typed characters (typing a query left only ";"). */}
      <TextArea onChange={(e) => setInput(e.target.value)} placeholder="select count(*) from orders;" />
      <Inline space="space.100">
        <Button spacing="compact" onClick={() => run('sql')}>Run SQL</Button>
        <Button spacing="compact" onClick={() => run('shell')}>Run shell</Button>
      </Inline>
      {out && <CodeBlock text={out} language="text" />}
    </Stack>
  );
}

/** Pairs a coding agent (any MCP client) or a private runner with this site, using the code it shows. No keys. */
function CodingAgent({ paired, runner, onChange }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState();
  const [busy, setBusy] = useState(false);
  const pair = async () => {
    setBusy(true);
    try {
      const r = await call('/panel/pair', { code });
      setMsg({ appearance: 'success', text: r.runner
        ? `Paired the private runner "${r.runner.name}". New drafts on this site check your own database and app through it, read-only.`
        : 'Connected. The coding agent can now see what is broken on this site and work in its sandbox. Only Still Done\'s own checks close a work item.' });
      onChange();
    }
    catch (e) { setMsg({ appearance: 'error', text: String(e.message ?? e) }); }
    setBusy(false);
  };
  const unpair = async () => {
    setBusy(true);
    try { await call('/panel/unpair'); setMsg({ appearance: 'information', text: 'Disconnected every coding agent and runner from this site.' }); onChange(); }
    catch (e) { setMsg({ appearance: 'error', text: String(e.message ?? e) }); }
    setBusy(false);
  };
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center" spread="space-between">
        <Heading size="xsmall">Coding agent{paired ? ` (${paired} connected)` : ''}</Heading>
        <Button spacing="compact" appearance="subtle" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Connect a coding agent'}</Button>
      </Inline>
      {runner && <Text size="small">Private runner: {runner.name}, last seen {runner.lastSeenSec} s ago{runner.tables ? ` · ${runner.tables} tables` : ''}</Text>}
      {open && (
        <Stack space="space.100">
          <Text size="small">Add Still Done to your coding agent (Claude Code, Codex, Gemini CLI, Cursor, VS Code or any MCP client) at https://16-4-107-130.sslip.io/mcp, ask it to pair, and enter the code it shows here.</Text>
          <Inline space="space.100" alignBlock="center">
            <Textfield onChange={(e) => setCode(e.target.value)} placeholder="ABC-123" />
            <LoadingButton spacing="compact" appearance="primary" isLoading={busy} onClick={pair}>Pair</LoadingButton>
            {(paired > 0 || runner) && <Button spacing="compact" appearance="subtle" isDisabled={busy} onClick={unpair}>Disconnect all</Button>}
          </Inline>
          {msg && <SectionMessage appearance={msg.appearance}><Text>{msg.text}</Text></SectionMessage>}
        </Stack>
      )}
    </Stack>
  );
}

function App() {
  const [data, setData] = useState();
  const [loadError, setLoadError] = useState();
  const [notice, setNotice] = useState();
  const [busy, setBusy] = useState('');
  // null: follow the default (open when this work item's checks run in the sandbox).
  const [sandboxOpen, setSandboxOpen] = useState(null);

  const load = async () => {
    try { setData(await call('/panel/issue')); setLoadError(undefined); } catch (e) { setLoadError(String(e.message ?? e)); }
  };
  useEffect(() => { load(); }, []);

  const checkNow = async () => {
    setBusy('check');
    try { setData(await call('/panel/check')); setLoadError(undefined); } catch (e) { setLoadError(String(e.message ?? e)); }
    setBusy('');
  };

  const act = async (action) => {
    const name = data.actions[action];
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    setBusy(action);
    setNotice({ appearance: 'information', text: `${name}…` });
    try {
      const r = await call('/panel/act', { action });
      if (r.started) {
        // Slow actions (the Postgres upgrade takes about a minute) finish on
        // the server after the call returns; poll until they end.
        setNotice({ appearance: 'information', text: `${name} is running. This can take a minute or two…` });
        let last;
        for (let i = 0; i < 80; i++) {
          await sleep(3000);
          const d = await call('/panel/issue');
          setData(d);
          if (!d.running) { last = d.lastAction; break; }
        }
        if (!last) throw new Error('still running after 4 minutes; refresh later to see how it ended');
        if (!last.ok) throw new Error(last.message);
      }
      setNotice({ appearance: 'information', text: `${name}: done. Re-checking this work item…` });
      // The re-check runs on the server right after the action, and a failure
      // is confirmed a few seconds later; refresh a few times to show both.
      for (const wait of [1500, 4000, 8000]) { await sleep(wait); await load(); }
      setNotice({ appearance: 'success', text: `${name}: done. The contract above is up to date.` });
    } catch (e) {
      setNotice({ appearance: 'error', text: `${name} failed: ${String(e.message ?? e)}` });
    }
    setBusy('');
  };

  // An action started before this panel opened (another tab, a reload).
  useEffect(() => {
    if (!data?.running || busy) return undefined;
    const t = setTimeout(load, 3000);
    return () => clearTimeout(t);
  }, [data, busy]);

  if (!data && loadError) return <SectionMessage appearance="error"><Text>Still Done couldn't load: {loadError}</Text></SectionMessage>;
  // Drawn as soon as the panel's code runs, while Forge relays the first call
  // (about 2 s of the load; the server itself answers in about 25 ms).
  if (!data) {
    return (
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center">
          <Spinner size="small" label="Loading Still Done" />
          <Text>Reading this work item's outcome and its latest evidence…</Text>
        </Inline>
        <Text>Still Done keeps checking a work item after it is Done, and reopens it with evidence if the outcome stops being true.</Text>
      </Stack>
    );
  }

  const SANDBOX_KINDS = ['http', 'sql', 'exec'];
  const usesSandbox = data.contracts.some((x) => x.contract.checks.some((c) => SANDBOX_KINDS.includes(c.kind)));
  // "Check now" isn't a sandbox action, so it doesn't open the sandbox.
  const showSandbox = sandboxOpen ?? (usesSandbox || !!data.running || (!!busy && busy !== 'check'));
  const known = new Set(GROUPS.flatMap(([, keys]) => keys));
  const groups = [...GROUPS, ['Other', Object.keys(data.actions).filter((k) => !known.has(k))]]
    .map(([title, keys]) => [title, keys.filter((k) => data.actions[k])])
    .filter(([, keys]) => keys.length);

  return (
    <Stack space="space.200">
      {loadError && <SectionMessage appearance="warning"><Text>Couldn't refresh: {loadError}</Text></SectionMessage>}
      {data.contracts.length
        ? data.contracts.map((x) => <Contract key={x.contract.id} {...x} />)
        : <Text>No outcome contract yet. Assign this work item to Still Done to draft one.</Text>}
      {data.pendingJiraUpdates > 0 && <Text>{plural(data.pendingJiraUpdates, 'update')} to this work item on the way (usually within a minute).</Text>}
      <Inline space="space.100">
        {data.contracts.length > 0 && (
          <LoadingButton spacing="compact" isLoading={busy === 'check'} isDisabled={!!busy && busy !== 'check'} onClick={checkNow}>Check now</LoadingButton>
        )}
        <Button spacing="compact" appearance="subtle" isDisabled={!!busy} onClick={load}>Refresh</Button>
      </Inline>
      <Inline space="space.100" alignBlock="center" spread="space-between">
        <Heading size="xsmall">Practice sandbox</Heading>
        <Button spacing="compact" appearance="subtle" onClick={() => setSandboxOpen(!showSandbox)}>{showSandbox ? 'Hide' : 'Show'}</Button>
      </Inline>
      {!showSandbox && <Text size="small" color="color.text.subtle">A small database and app for trying Still Done: break and fix them, and watch work items react.</Text>}
      {showSandbox && (
        <Stack space="space.150">
          <Text>Break or fix the sandbox these checks run against, then watch the contract react.</Text>
          {notice && <SectionMessage appearance={notice.appearance}><Text>{notice.text}</Text></SectionMessage>}
          {!notice && data.running && (
            <SectionMessage appearance="information"><Text>{data.actions[data.running.action] ?? data.running.action} is running (started {ago(data.running.startedAt)}).</Text></SectionMessage>
          )}
          {groups.map(([title, keys]) => (
            <Stack key={title} space="space.050">
              <Text>{title}</Text>
              <Inline space="space.100" rowSpace="space.100" shouldWrap>
                {keys.map((key) => (
                  <LoadingButton key={key} spacing="compact" isDisabled={(!!busy && busy !== key) || (!busy && !!data.running)} isLoading={busy === key} onClick={() => act(key)}>{data.actions[key]}</LoadingButton>
                ))}
              </Inline>
            </Stack>
          ))}
          {data.console && <Console />}
        </Stack>
      )}
      {data.codingAgents !== undefined && <CodingAgent paired={data.codingAgents} runner={data.runner} onChange={load} />}
    </Stack>
  );
}

ForgeReconciler.render(<App />);
