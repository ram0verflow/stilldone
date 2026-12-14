// Issue panel: the outcome contract, its evidence, the judge's "break it"
// menu and (under gVisor) a console for their own sandbox. The server takes
// the work item from the signed Forge token, not from what we send.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Box, Button, ButtonGroup, Heading, Inline, Lozenge, SectionMessage, Spinner, Stack, Text, TextArea } from '@forge/react';
import { invokeRemote } from '@forge/bridge';

const call = async (path, body = {}) => {
  const res = await invokeRemote({ path, method: 'POST', body });
  if (res.status >= 400) throw new Error(res.body?.error ?? `HTTP ${res.status}`);
  return res.body;
};

const tone = { holding: 'success', broken: 'removed', suspect: 'moved', repairing: 'inprogress', not_yet: 'new', unverified: 'default' };
const label = { holding: 'holds', broken: 'broken', suspect: 'checking again', repairing: 'repairing', not_yet: 'not true yet', unverified: 'not checked yet' };

function Contract({ contract, status, history }) {
  const latest = history[0];
  const state = status?.state ?? 'unverified';
  return (
    <Box>
      <Inline space="space.100" alignBlock="center">
        <Heading size="small">{contract.outcome}</Heading>
        <Lozenge appearance={tone[state]}>{label[state] ?? state}</Lozenge>
        <Lozenge>{contract.type}</Lozenge>
      </Inline>
      {status?.inconclusive && <Text>The sandbox couldn't be checked just now; nothing changes until it can.</Text>}
      {contract.checks.map((c) => {
        const e = latest?.evidence.find((x) => x.checkId === c.id);
        return <Text key={c.id}>{e ? (e.ok ? 'PASS' : 'FAIL') : '…'} {c.title}{e ? ` (saw ${e.observed})` : ''}</Text>;
      })}
      <Text>Checked {status?.checks ?? 0} times; last at {status?.lastCheckedAt ?? 'never'}.</Text>
    </Box>
  );
}

function Console() {
  const [input, setInput] = useState('');
  const [out, setOut] = useState('');
  const run = async (kind) => {
    setOut('…');
    try { const r = await call('/panel/console', { kind, input, service: 'db' }); setOut(r.output); } catch (e) { setOut(String(e.message ?? e)); }
  };
  return (
    <Stack space="space.100">
      <Heading size="xsmall">Console (your sandbox only)</Heading>
      <TextArea value={input} onChange={(e) => setInput(e.target.value)} placeholder="select count(*) from orders;" />
      <ButtonGroup>
        <Button onClick={() => run('sql')}>Run SQL</Button>
        <Button onClick={() => run('shell')}>Run shell</Button>
      </ButtonGroup>
      {out && <Text>{out}</Text>}
    </Stack>
  );
}

function App() {
  const [data, setData] = useState();
  const [error, setError] = useState();
  const [busy, setBusy] = useState('');

  const load = async () => {
    try { setData(await call('/panel/issue')); setError(undefined); } catch (e) { setError(String(e.message ?? e)); }
  };
  useEffect(() => { load(); }, []);

  const act = async (action) => {
    setBusy(action);
    try {
      await call('/panel/act', { action });
      // The re-check runs on the server right after the action; give it a moment.
      for (const wait of [1500, 4000, 8000]) { await new Promise((r) => setTimeout(r, wait)); await load(); }
    } catch (e) { setError(String(e.message ?? e)); }
    setBusy('');
  };

  if (error) return <SectionMessage appearance="error"><Text>Still Done couldn't load: {error}</Text></SectionMessage>;
  if (!data) return <Spinner />;

  return (
    <Stack space="space.200">
      {data.contracts.length
        ? data.contracts.map((x) => <Contract key={x.contract.id} {...x} />)
        : <Text>Assign this work item to Still Done to give it an outcome contract.</Text>}
      {data.pendingJiraUpdates > 0 && <Text>{data.pendingJiraUpdates} update(s) to this work item are on their way.</Text>}
      <Heading size="xsmall">Your sandbox</Heading>
      <ButtonGroup>
        {Object.entries(data.actions).map(([key, text]) => (
          <Button key={key} isDisabled={!!busy} onClick={() => act(key)}>{busy === key ? '…' : text}</Button>
        ))}
      </ButtonGroup>
      {data.console && <Console />}
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
