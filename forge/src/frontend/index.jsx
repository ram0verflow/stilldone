// Issue panel: the outcome contract, its evidence timeline, and the judge's
// "break it" menu for this site's sandbox. NOT BUILT OR RUN YET: needs
// `npm install @forge/react @forge/bridge react` and `forge deploy`.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Box, Button, ButtonGroup, Heading, Inline, Lozenge, Spinner, Stack, Text } from '@forge/react';
import { invokeRemote, view } from '@forge/bridge';

const call = async (path, body) => {
  const res = await invokeRemote({ path, method: 'POST', body });
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  return res.body;
};

const tone = { holding: 'success', broken: 'removed', repairing: 'inprogress', unverified: 'default' };

function App() {
  const [data, setData] = useState();
  const [error, setError] = useState();
  const [busy, setBusy] = useState('');

  const load = async () => {
    try {
      const ctx = await view.getContext();
      setData(await call('/panel/issue', { issueKey: ctx.extension.issue.key }));
    } catch (e) { setError(String(e)); }
  };
  useEffect(() => { load(); }, []);

  const act = async (action) => {
    setBusy(action);
    try { await call('/panel/act', { action }); await load(); } catch (e) { setError(String(e)); }
    setBusy('');
  };

  if (error) return <Text>Still Done couldn't load: {error}</Text>;
  if (!data) return <Spinner />;
  if (!data.contracts.length) return <Text>Assign this work item to Still Done to give it an outcome contract.</Text>;

  return (
    <Stack space="space.200">
      {data.contracts.map(({ contract, status, history }) => (
        <Box key={contract.id}>
          <Inline space="space.100" alignBlock="center">
            <Heading size="small">{contract.outcome}</Heading>
            <Lozenge appearance={tone[status?.state ?? 'unverified']}>{status?.state ?? 'unverified'}</Lozenge>
            <Lozenge>{contract.type}</Lozenge>
          </Inline>
          {contract.checks.map((c) => {
            const e = history[0]?.evidence.find((x) => x.checkId === c.id);
            return <Text key={c.id}>{e ? (e.ok ? 'PASS' : 'FAIL') : '…'} {c.title}{e ? ` (saw ${e.observed})` : ''}</Text>;
          })}
          <Text>Checked {history.length} times; last at {history[0]?.at ?? 'never'}.</Text>
        </Box>
      ))}
      <Heading size="xsmall">Your sandbox</Heading>
      <ButtonGroup>
        {Object.entries(data.actions).map(([key, label]) => (
          <Button key={key} isDisabled={!!busy} onClick={() => act(key)}>{busy === key ? '…' : label}</Button>
        ))}
      </ButtonGroup>
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
