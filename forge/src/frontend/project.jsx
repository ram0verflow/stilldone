// Project page: every outcome Still Done watches in this project, broken first,
// and a one-click sample release tree to try it on. Reads Jira as the viewer.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Box, Button, DynamicTable, Heading, Inline, LoadingButton, Lozenge, SectionMessage, Spinner, Stack, Strong, Text } from '@forge/react';
import { invokeRemote, view } from '@forge/bridge';

const call = async (path, body = {}) => {
  const res = await invokeRemote({ path, method: 'POST', body });
  if (res.status >= 400) throw new Error(res.body?.error ?? `HTTP ${res.status}`);
  return res.body;
};

const tone = { holding: 'success', broken: 'removed', suspect: 'moved', repairing: 'inprogress', not_yet: 'new', unverified: 'default' };

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

function App() {
  const [projectKey, setProjectKey] = useState();
  const [data, setData] = useState();
  const [error, setError] = useState();
  const [seed, setSeed] = useState();
  const [busy, setBusy] = useState(false);

  const load = async (key = projectKey) => {
    try { setData(await call('/project/overview', { projectKey: key })); setError(undefined); } catch (e) { setError(String(e.message ?? e)); }
  };
  useEffect(() => {
    view.getContext().then((c) => { const k = c?.extension?.project?.key; setProjectKey(k); load(k); });
  }, []);

  const makeSample = async () => {
    setBusy(true);
    try {
      const r = await call('/project/seed', { projectKey });
      setSeed(r);
      await load();
      // The last checks can finish after the answer; look again shortly.
      if (r.watching) setTimeout(() => load(), 8000);
    } catch (e) { setSeed({ error: String(e.message ?? e) }); }
    setBusy(false);
  };

  if (error && !data) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!data) return <Inline space="space.100" alignBlock="center"><Spinner size="small" label="Loading" /><Text>Reading what Still Done watches in this project…</Text></Inline>;

  const head = { cells: ['Work item', 'Outcome', 'Watched by', 'State', 'Last checked', 'What failed'].map((c) => ({ key: c, content: c })) };
  const rows = data.rows.map((r) => ({
    key: r.issueKey,
    cells: [
      { key: 'k', content: <Strong>{r.issueKey}</Strong> },
      { key: 'o', content: <Text>{r.outcome}{r.rollup ? ' (rolls up its children)' : ''}</Text> },
      { key: 'w', content: <Text>{r.watchedBy}</Text> },
      { key: 's', content: <Lozenge appearance={tone[r.state] ?? 'default'} isBold>{r.stateText}</Lozenge> },
      { key: 'l', content: <Text>{ago(r.lastChecked)}</Text> },
      { key: 'f', content: <Text>{r.failing.length ? r.failing.join('; ') : r.brokeAt ? `broke ${r.brokeAt}` : ''}</Text> },
    ],
  }));

  return (
    <Stack space="space.200">
      <Heading size="medium">Outcomes in {data.projectKey}</Heading>
      <Text>
        {data.summary.watched} watched · {data.summary.holding} holding · {data.summary.broken} broken · {data.summary.notYet} not true yet
        {data.codingAgents ? ` · ${data.codingAgents} coding agent connected` : ''}
      </Text>
      {rows.length
        ? <DynamicTable head={head} rows={rows} />
        : <Text>Nothing in this project is watched yet. Assign a work item to Still Done, Still Done · SRE, · QA or · PM to start.</Text>}
      <Inline space="space.100">
        <Button spacing="compact" appearance="subtle" onClick={() => load()}>Refresh</Button>
      </Inline>
      <Box>
        <Stack space="space.100">
          <Heading size="xsmall">Try it on a sample release</Heading>
          <Text>Creates an Epic with three tasks in this project, each written for a different agent, and sets up the checks each agent would draft, so you can break and fix things straight away. Clicking again shows the same ones instead of making more.</Text>
          <Inline><LoadingButton appearance="primary" isLoading={busy} onClick={makeSample}>Create sample release tree</LoadingButton></Inline>
          {seed?.error && <SectionMessage appearance="error"><Text>{seed.error}</Text></SectionMessage>}
          {seed?.keys && (
            <SectionMessage appearance="success">
              <Text>{seed.created ? 'Created' : 'Already here'}: {seed.keys.join(', ')}</Text>
              {seed.next.map((n, i) => <Text key={i}>{i + 1}. {n}</Text>)}
            </SectionMessage>
          )}
        </Stack>
      </Box>
    </Stack>
  );
}

ForgeReconciler.render(<App />);
