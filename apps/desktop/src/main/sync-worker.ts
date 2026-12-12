/**
 * Child process entry: parsers / local sync live here so the
 * main process event loop (IPC + window) is not blocked by JSONL / SQLite.
 */
import { Worker } from 'node:worker_threads';

import {
  appendJsonLog,
  createSyncRunner,
  loadConfig,
  resetCursorsCache,
  syncLogPath,
  type SyncResult,
  type TudConfig,
} from 'quotern-core';
import type { SyncWorkerRequest, SyncWorkerResponse } from './sync-worker-protocol';
import { restoreNativeTrapHandler } from './native-crash-signals';

restoreNativeTrapHandler();

process.title = 'tud-sync-worker';

/**
 * 硬看门狗：主线程事件循环连续 5 分钟无法运行定时器时 SIGKILL 本进程。
 *
 * 问题：原生层故障（如 #187 zstd SIGTRAP）可能使事件循环自旋卡死，进程内
 * 定时器永不触发，宿主 crashRestarts 因进程未退出而无法生效。
 * 做法：看门狗跑在独立 worker 线程；主线程每 30s 喂活一次。超时未喂则
 * SIGKILL，将僵死转为普通崩溃，由宿主按既有逻辑重启。正常长同步只要
 * 事件循环仍可调度喂活，不会被终止。
 */
const WATCHDOG_FEED_MS = 30_000;
const WATCHDOG_CHECK_MS = 15_000;
const WATCHDOG_TIMEOUT_MS = 5 * 60_000;

function startWatchdog(): void {
  const workerSrc = `
const { parentPort } = require('node:worker_threads');
let lastFeedAt = Date.now();
parentPort.on('message', () => { lastFeedAt = Date.now(); });
setInterval(() => {
  if (Date.now() - lastFeedAt > ${WATCHDOG_TIMEOUT_MS}) {
    process.stderr.write('[tud-sync-worker] watchdog timeout; terminating pid=' + process.pid + '\\n');
    process.kill(process.pid, 'SIGKILL');
  }
}, ${WATCHDOG_CHECK_MS});
`;
  try {
    const watchdog = new Worker(workerSrc, { eval: true });
    watchdog.on('error', error => reportFailure('watchdog', error));
    watchdog.unref();
    setInterval(() => watchdog.postMessage('feed'), WATCHDOG_FEED_MS).unref();
  } catch {
    // 启动失败仅失去僵死自愈，同步逻辑不受影响。
  }
}

if (!process.send) {
  process.stderr.write('[tud-sync-worker] missing process IPC; exiting\n');
  process.exit(1);
}

let runSyncFn: ((reason: string, source?: string) => Promise<SyncResult[]>) | null = null;
let config: TudConfig | null = null;
let dataDir = '';
let activeRequest: { id: number; reason: string; source?: string } | null = null;
let stopping = false;
let pending = 0;

function reportFailure(phase: string, error: unknown): void {
  const details = error as { name?: string; code?: string; stack?: string };
  console.error('[tud-sync-worker] failure:', { phase, pid: process.pid, request: activeRequest,
    name: details?.name, code: details?.code,
    stack: details?.stack?.split('\n').slice(1, 13).join('\n'),
  });
}
// Observe fatal exceptions without suppressing Node's normal fatal exit.
process.on('uncaughtExceptionMonitor', error => reportFailure('uncaughtException', error));

function post(msg: SyncWorkerResponse): void {
  if (!stopping) process.send!(msg);
}

process.on('disconnect', () => process.exit(0));
process.on('message', (message) => {
  if (stopping) return;
  const request = message as SyncWorkerRequest;
  if (request.type === 'stop') {
    stopping = true;
    if (!pending) process.exit(0);
    // Allow short transactions to commit. For a long request, run the
    // lockfile exit handlers before the host's hard shutdown deadline.
    setTimeout(() => process.exit(0), 2_000);
    return;
  }
  pending++;
  void handle(request).catch(error => {
    reportFailure('message-handler', error);
    process.exit(1);
  }).finally(() => {
    pending--;
    if (stopping && !pending) process.exit(0);
  });
});

async function handle(msg: SyncWorkerRequest): Promise<void> {
  if (msg.type === 'init') {
    dataDir = msg.dataDir;
    const loaded = await loadConfig(dataDir);
    config = loaded.config;
    const { runSync } = createSyncRunner({
      dataDir,
      getConfig: () => config!,
      setConfig: (next) => {
        config = next;
      },
      loadConfig,
    });
    runSyncFn = runSync;
    await appendJsonLog(syncLogPath(dataDir), {
      event: 'cpu_phase',
      phase: 'worker_ready',
      pid: process.pid,
      role: 'sync-worker',
      wallMs: 0,
      cpuMs: 0,
    });
    process.stdout.write(`[tud-sync-worker] ready pid=${process.pid}\n`);
    startWatchdog();
    post({ type: 'ready', pid: process.pid });
    return;
  }

  if (msg.type === 'invalidateCursors') {
    // Main owns cursors.json (range expansion clears it) but parsers run here.
    // Without this the worker keeps serving its cached offsets, reports "no new
    // events" and the widened window never backfills.
    if (dataDir) resetCursorsCache(dataDir);
    return;
  }

  if (msg.type === 'runSync') {
    if (!runSyncFn) {
      post({ type: 'syncError', id: msg.id, error: 'sync worker not initialized' });
      return;
    }
    try {
      activeRequest = { id: msg.id, reason: msg.reason, source: msg.source };
      const results = await runSyncFn(msg.reason, msg.source);
      post({ type: 'syncDone', id: msg.id, results });
    } catch (err) {
      post({
        type: 'syncError',
        id: msg.id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (activeRequest?.id === msg.id) activeRequest = null;
    }
  }
}
