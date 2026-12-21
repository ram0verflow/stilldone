// Project page: the whole quick test on one page (make a sample release, make
// it true, break it, fix it, watch it update live), then every outcome Still
// Done watches in this project, broken first. Reads Jira as the viewer.
import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, { Box, Button, DynamicTable, Heading, Inline, Link, LoadingButton, Lozenge, SectionMessage, Spinner, Stack, Strong, Text } from '@forge/react';
import { invokeRemote, view } from '@forge/bridge';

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
const LIVE_MS = 5000;
/** Stop refreshing by itself after this long without a click, so an open tab doesn't poll forever. */
const LIVE_FOR_MS = 20 * 60 * 1000;

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

const Key = ({ k }) => (k ? <Link href={`/browse/${k}`} openNewTab>{k}</Link> : null);

/** One step of the quick test: done, next, or waiting for an earlier step. */
function Step({ n, title, done, next, children }) {
  return (
    <Box padding="space.100" backgroundColor={next ? 'color.background.selected' : undefined}>
      <Stack space="space.050">
        <Inline space="space.100" alignBlock="center">
          <Lozenge appearance={done ? 'success' : next ? 'inprogress' : 'default'} isBold={done || next}>{done ? 'done' : next ? 'next' : `step ${n}`}</Lozenge>
          <Strong>{n}. {title}</Strong>
        </Inline>
        {children}
      </Stack>
    </Box>
  );
}

function QuickTest({ data, projectKey, onSeed, seeding, seedError, onAct, acting, actError }) {
  const q = data.quickTest ?? { keys: {}, steps: {}, states: {} };
  const { keys, steps } = q;
  const running = data.running;
  const runningName = running ? data.actions?.[running.action] ?? running.action : '';
  const order = ['created', 'madeTrue', 'broke', 'fixed', 'agentDrafted'];
  const nextStep = order.find((s) => !steps[s]);
  const button = (action, label) => (
    <Inline>
      <LoadingButton appearance={nextStep && action === { 'upgrade-db': 'madeTrue', 'delete-orders': 'broke', 'restore-orders': 'fixed' }[nextStep] ? 'primary' : 'default'}
        isLoading={acting === action || running?.action === action}
        isDisabled={!steps.created || (!!running && running.action !== action) || (!!acting && acting !== action) || !data.actions?.[action]}
        onClick={() => onAct(action)}>{label}</LoadingButton>
    </Inline>
  );
  const state = (k) => (k && q.states[k] ? <Lozenge appearance={tone[q.states[k]] ?? 'default'}>{(data.rows.find((r) => r.issueKey === k)?.stateText) ?? q.states[k]}</Lozenge> : null);

  return (
    <Stack space="space.100">
      <Heading size="small">Try the whole loop here (about 4 minutes)</Heading>
      <Text>Each step ticks itself off when Still Done sees it happen. This page refreshes every few seconds, and every change also shows on the work items and in their comments.</Text>
      {running && <SectionMessage appearance="information"><Text>{runningName} is running (started {ago(running.startedAt)}).{running.action === 'upgrade-db' ? ' While the database restarts, checks that need it wait instead of failing.' : ''}</Text></SectionMessage>}
      {data.lastAction && !running && !data.lastAction.ok && <SectionMessage appearance="warning"><Text>{data.actions?.[data.lastAction.action] ?? data.lastAction.action} didn’t finish: {data.lastAction.message}</Text></SectionMessage>}
      {actError && <SectionMessage appearance="error"><Text>{actError}</Text></SectionMessage>}
      {data.pendingJiraUpdates > 0 && <Text>Sending {data.pendingJiraUpdates} update{data.pendingJiraUpdates === 1 ? '' : 's'} to Jira (status changes and comments land within about a minute).</Text>}

      <Step n={1} title="Make a sample release" done={steps.created} next={nextStep === 'created'}>
        <Text>Creates an Epic and three tasks in {projectKey}, each with the checks its agent would draft, so you can break things straight away.</Text>
        {steps.created
          ? (
            <Stack space="space.050">
              {[['Epic', keys.epic], ['Postgres task', keys.db], ['Orders task', keys.orders], ['Storefront task', keys.web]].filter(([, k]) => k).map(([name, k]) => (
                <Inline key={k} space="space.100" alignBlock="center"><Text>{name}</Text><Key k={k} />{state(k)}</Inline>
              ))}
            </Stack>
          )
          : <Inline><LoadingButton appearance="primary" isLoading={seeding} onClick={onSeed}>Create sample release tree</LoadingButton></Inline>}
        {seedError && <SectionMessage appearance="error"><Text>{seedError}</Text></SectionMessage>}
      </Step>

      <Step n={2} title="Make it true" done={steps.madeTrue} next={nextStep === 'madeTrue'}>
        {steps.madeTrue
          ? <Text>The Postgres task <Key k={keys.db} /> holds, so Still Done moved it to Done with receipts{steps.epicClosed ? <>, and the Epic <Key k={keys.epic} /> closed once all three tasks held</> : <>. The Epic <Key k={keys.epic} /> closes once all three tasks hold</>}.</Text>
          : <Text>The Postgres task is not true yet: the practice database starts on Postgres 14. Upgrade it (about a minute). Still Done then moves <Key k={keys.db} /> to Done with receipts, and the Epic <Key k={keys.epic} /> closes once all three tasks hold.</Text>}
        {button('upgrade-db', 'Upgrade the database to Postgres 16')}
      </Step>

      <Step n={3} title="Break it" done={steps.broke} next={nextStep === 'broke'}>
        <Text>Delete orders behind Still Done’s back. Within a minute QA reopens the orders task <Key k={keys.orders} /> (“saw 400, expected at least 500”) and the Epic reopens behind it, both with a comment saying what stopped being true.</Text>
        {button('delete-orders', 'Delete the 100 newest orders')}
      </Step>

      <Step n={4} title="Fix it" done={steps.fixed} next={nextStep === 'fixed'}>
        <Text>Restore from the latest backup. Still Done closes the orders task and the Epic again, with a comment saying how long the outcome was broken.</Text>
        {button('restore-orders', 'Restore missing orders from the latest backup')}
      </Step>

      <Step n={5} title="Watch an agent draft its own checks (needs Rovo)" done={steps.agentDrafted} next={nextStep === 'agentDrafted'}>
        <Text>Open the storefront task <Key k={keys.web} /> and set its Assignee to Still Done · SRE (the agents can take about 5 minutes to appear after install; don’t pick Ask Still Done, it’s the chat agent). In its agent session, reply “approve”. If Open chat is greyed out or it still says Working after a minute, reload the page. Its checks replace the sample’s and it confirms they hold.</Text>
      </Step>
    </Stack>
  );
}

function App() {
  const [projectKey, setProjectKey] = useState();
  const [data, setData] = useState();
  const [error, setError] = useState();
  const [seeding, setSeeding] = useState(false);
  const [seedError, setSeedError] = useState();
  const [acting, setActing] = useState();
  const [actError, setActError] = useState();
  const lastClick = useRef(Date.now());
  const keyRef = useRef();

  const load = async (key = keyRef.current) => {
    try { setData(await call('/project/overview', { projectKey: key })); setError(undefined); } catch (e) { setError(String(e.message ?? e)); }
  };
  useEffect(() => {
    view.getContext().then((c) => { const k = c?.extension?.project?.key; keyRef.current = k; setProjectKey(k); load(k); });
  }, []);
  // Live: refresh every few seconds while someone is using the page.
  useEffect(() => {
    const t = setInterval(() => { if (Date.now() - lastClick.current < LIVE_FOR_MS) load(); }, LIVE_MS);
    return () => clearInterval(t);
  }, []);
  const touched = () => { lastClick.current = Date.now(); };

  const makeSample = async () => {
    touched(); setSeeding(true); setSeedError(undefined);
    try { await call('/project/seed', { projectKey }); await load(); } catch (e) { setSeedError(String(e.message ?? e)); }
    setSeeding(false);
  };
  const act = async (action) => {
    touched(); setActing(action); setActError(undefined);
    // A long action answers "started" and finishes in the background; the live refresh shows when it ends.
    try { await call('/project/act', { action }); await load(); } catch (e) { setActError(String(e.message ?? e)); }
    setActing(undefined);
  };

  if (error && !data) {
    return (
      <Stack space="space.100">
        <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>
        <Inline><Button onClick={() => { touched(); load(); }}>Try again</Button></Inline>
      </Stack>
    );
  }
  if (!data) return <Inline space="space.100" alignBlock="center"><Spinner size="small" label="Loading" /><Text>Reading what Still Done watches in this project…</Text></Inline>;

  const head = { cells: ['Work item', 'Outcome', 'Watched by', 'State', 'Last checked', 'What failed'].map((c) => ({ key: c, content: c })) };
  const rows = data.rows.map((r) => ({
    key: r.issueKey,
    cells: [
      { key: 'k', content: <Key k={r.issueKey} /> },
      { key: 'o', content: <Text>{r.outcome}{r.rollup ? ' (rolls up its children)' : ''}</Text> },
      { key: 'w', content: <Text>{r.watchedBy}</Text> },
      { key: 's', content: <Lozenge appearance={tone[r.state] ?? 'default'} isBold>{r.stateText}</Lozenge> },
      { key: 'l', content: <Text>{ago(r.lastChecked)}</Text> },
      { key: 'f', content: <Text>{r.failing.length ? r.failing.join('; ') : r.brokeAt ? `broke ${r.brokeAt}` : ''}</Text> },
    ],
  }));

  return (
    <Stack space="space.300">
      <QuickTest data={data} projectKey={data.projectKey} onSeed={makeSample} seeding={seeding} seedError={seedError} onAct={act} acting={acting} actError={actError} />
      <Stack space="space.100">
        <Heading size="small">Outcomes in {data.projectKey}</Heading>
        <Text>
          {data.summary.watched} watched · {data.summary.holding} holding · {data.summary.broken} broken · {data.summary.notYet} not true yet
          {data.codingAgents ? ` · ${data.codingAgents} coding agent connected` : ''}
        </Text>
        {error && <Text>{error}</Text>}
        {rows.length
          ? <DynamicTable head={head} rows={rows} />
          : <Text>Nothing in this project is watched yet. Make the sample release above, or assign a work item to Still Done, Still Done · SRE, · QA or · PM.</Text>}
        <Inline space="space.100">
          <Button spacing="compact" appearance="subtle" onClick={() => { touched(); load(); }}>Refresh</Button>
        </Inline>
      </Stack>
    </Stack>
  );
}

ForgeReconciler.render(<App />);
