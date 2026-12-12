import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, readdir, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Hono } from 'hono';
import { writeFileAtomicReplacing } from './atomic-file.js';
import { withDataTransaction } from './data-transaction.js';
import { getRunningOwner, isPidAlive, type RuntimeOwner } from './runtime-pid.js';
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

// Keep Unix socket paths short (103 bytes on macOS). The path is locally
// derived, never a deletion target supplied by a copied endpoint descriptor.
function endpointPath(dir: string, pid: number, instance: string): string {
  const id = createHash('sha256').update(JSON.stringify([dir, pid, instance])).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? '\\\\.\\pipe\\quotern-' + id : '/tmp/quotern-' + id + '/sync';
}

async function removeStoppedEndpoints(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const match = /^\.sync-owner-([1-9]\d{0,9})\.json$/.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    const pid = Number(match[1]);
    if (pid > 0x7fffffff || isPidAlive(pid)) continue;
    const file = endpointFile(dir, pid);
    try {
      const old: Endpoint = JSON.parse(await readFile(file, 'utf8'));
      if (old?.version !== 1 || old.pid !== pid || typeof old.instance !== 'string') continue;
      const path = endpointPath(dir, pid, old.instance);
      if (old.path !== path) continue;
      if (process.platform !== 'win32') {
        const folder = dirname(path);
        const info = await lstat(folder).catch(missing);
        if (info) {
          if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) continue;
          const socket = await lstat(path).catch(missing);
          if (socket && !socket.isSocket()) continue;
          if (socket) await unlink(path);
          await rmdir(folder);
        }
      }
      await unlink(file);
    } catch (error) {
      // Unreadable or incomplete stale entries cannot block a new collector.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Cannot clean up inactive sync endpoint for PID', pid);
    }
  }
}

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
  return undefined;
}

/** Private one-request connections. No listener on the network or replay of submitted writes. */
export async function serveOwnerSync(dir: string, app: Hono): Promise<() => void> {
  const instance = randomUUID();
  dir = await realpath(dir);
  await removeStoppedEndpoints(dir);
  const path = endpointPath(dir, process.pid, instance);
  const folder = process.platform === 'win32' ? '' : dirname(path);
  if (folder) await mkdir(folder, { mode: 0o700 });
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
    if (endpoint.version !== 1 || endpoint.pid !== owner.pid || typeof endpoint.instance !== 'string' ||
        endpoint.path !== endpointPath(await realpath(dir), owner.pid, endpoint.instance)) {
      throw new Error('Invalid owner endpoint. Update or restart the running collector.');
    }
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
