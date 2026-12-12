import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Hono } from 'hono';
import { writeFileAtomicReplacing } from './atomic-file.js';
import { withDataTransaction } from './data-transaction.js';
import { getRunningOwner, type RuntimeOwner } from './runtime-pid.js';
import type { SyncResult } from './sync/index.js';
import { normalizeSyncSource } from './sync/sources.js';

interface Endpoint { version: 1; pid: number; instance: string; path: string }
type Request = { source?: string } | { days: number; custom: boolean };
type Reply = { results: SyncResult[]; expanded: boolean; synced: boolean };

function receive(socket: Socket, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let line = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      line += chunk;
      if (line.length > limit) socket.destroy(new Error('Oversized owner message'));
      else if (line.includes('\n')) resolve(line);
    });
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('Owner disconnected, sync result unknown')));
    socket.setTimeout(630_000, () => socket.destroy(new Error('Owner timed out, sync result unknown')));
  });
}

function endpointFile(dir: string, pid: number): string {
  return join(dir, '.sync-owner-' + pid + '.json');
}

/** Private one-request connections. No listener on the network or replay of submitted writes. */
export async function serveOwnerSync(dir: string, app: Hono): Promise<() => void> {
  const instance = randomUUID();
  // macOS limits a Unix socket path to 103 bytes. mkdtemp creates a private directory.
  const folder = process.platform === 'win32' ? '' : await mkdtemp('/tmp/quotern-');
  const path = folder ? join(folder, 'sync') : '\\\\.\\pipe\\quotern-' + instance;
  const file = endpointFile(dir, process.pid);
  const clients = new Set<Socket>();
  let closing = false;
  const server = createServer(socket => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    void (async () => {
      const req = JSON.parse(await receive(socket, 2048));
      if (closing || req.instance !== instance || req.version !== 1 || (await getRunningOwner(dir))?.pid !== process.pid) {
        throw new Error('Owner changed');
      }
      const range = req.days !== undefined;
      if (range ? !Number.isInteger(req.days) : normalizeSyncSource(req.source) === null) throw new Error('Invalid scope');
      const response = await app.request('/functions/tud-' + (range ? 'ensure-local-range' : 'trigger-sync'), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req),
      });
      if (!response.ok) throw new Error('Owner sync failed');
      const { data } = await response.json() as { data: { expanded?: boolean; sync?: { results: SyncResult[] }; results?: SyncResult[] } };
      const results = (data.results ?? data.sync?.results ?? []).map(row => ({ ...row, writtenBuckets: [] }));
      socket.end(JSON.stringify({ results, expanded: !!data.expanded, synced: !range || !!data.sync }) + '\n');
    })().catch(() => socket.end('{"failed":true}\n'));
  });
  const close = () => {
    closing = true;
    for (const socket of clients) socket.destroy();
    server.close(() => {
      if (folder) void rmdir(folder).catch(() => {});
    });
  };
  try {
    server.listen(path);
    await once(server, 'listening');
    await writeFileAtomicReplacing(file, JSON.stringify({ version: 1, pid: process.pid, instance, path }), { mode: 0o600 });
  } catch (error) {
    close();
    throw error;
  }
  return () => {
    close();
    void unlink(file).catch(() => {});
  };
}

export async function requestOwnerSync(dir: string, req: Request, owner?: RuntimeOwner): Promise<Reply> {
  owner ??= await getRunningOwner(dir) ?? undefined;
  if (!owner) throw new Error('No active collector. Restart the panel.');
  const file = endpointFile(dir, owner.pid);
  for (let attempt = 0; attempt < 100; attempt++) {
    const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (!raw) { await sleep(100); continue; }
    const endpoint = JSON.parse(raw) as Endpoint;
    if (endpoint.version !== 1 || endpoint.pid !== owner.pid || !endpoint.instance) throw new Error('Invalid owner endpoint');
    const current = await getRunningOwner(dir);
    if (current?.pid !== owner.pid || current.startedAt !== owner.startedAt) throw new Error('Collector changed. Retry sync.');
    const socket = createConnection(endpoint.path);
    try {
      await once(socket, 'connect');
      const response = receive(socket, 1024 * 1024);
      socket.write(JSON.stringify({ ...req, instance: endpoint.instance, version: 1 }) + '\n');
      const reply = JSON.parse(await response);
      if (reply.failed || !Array.isArray(reply.results)) throw new Error('Owner sync failed. Check the collector logs.');
      return reply;
    } finally { socket.destroy(); }
  }
  throw new Error('Collector not ready. Update or restart the running collector.');
}

export async function runOwnerOrStandalone(dir: string, source: string | undefined, standalone: () => Promise<SyncResult[]>): Promise<SyncResult[]> {
  let owner = await getRunningOwner(dir);
  if (!owner) {
    const outcome = await withDataTransaction(dir, async () => {
      const running = await getRunningOwner(dir);
      return running ? { running } : { results: await standalone() };
    });
    if (outcome.results) return outcome.results;
    owner = outcome.running;
  }
  return (await requestOwnerSync(dir, { source }, owner)).results;
}
