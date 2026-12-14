// Shared fakes for unit tests: an app whose answers we control, standing in
// for a site's sandbox, and the facts the drafter would read from it.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SandboxFacts } from '../src/agent/drafter.js';
import type { TargetResolver } from '../src/contract/runners.js';

export interface FakeApp {
  base: string;
  /** Status the next requests get, per path. Default 200. */
  status: Map<string, number>;
  hits: string[];
  close(): Promise<void>;
}

export async function fakeApp(): Promise<FakeApp> {
  const status = new Map<string, number>();
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    hits.push(path);
    res.writeHead(status.get(path) ?? 200).end('status: ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    status, hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export function targetsFor(app: FakeApp): TargetResolver {
  return { httpBase: () => app.base, pgConfig: () => ({ host: '127.0.0.1', port: 1 }), container: () => 'none' };
}

/** What the template sandbox has, as readFacts() would report it. */
export const SHOP_FACTS: SandboxFacts = { tables: ['orders'], routes: ['/', '/health', '/orders/count'], pgMajor: 14, backups: true };
