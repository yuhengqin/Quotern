/**
 * The bundled Node sidecar owns BucketStore and the in-memory local API.
 * Collection and expensive session queries run in dedicated child processes.
 */
import {
  AggregateCache,
  BucketStore,
  POLL_INTERVAL_MS,
  appendJsonLog,
  measureCpuPhase,
  claimRuntimeOwner,
  serveOwnerSync,
  createAggregateCache,
  createApplyAfterSync,
  createLocalApiApp,
  resolveDataDir,
  isIsolatedDevRuntime,
  getHookStatus,
  getRunningOwner,
  getPricingFingerprint,
  getPricingSnapshot,
  HEARTBEAT_INTERVAL_MS,
  loadConfig,
  releaseRuntimeOwner,
  resolveLocalCollectSince,
  resolvePricingRefreshConfig,
  DEFAULT_PRICING_FIRST_FETCH_TIMEOUT_MS,
  setupClaudeHook,
  setupCodexHook,
  startPricingRefresh,
  syncLogPath,
  touchRuntimeHeartbeat,
  clearRuntimeHeartbeat,
  touchStatsSince,
  watchRuntimeSignals,
  createPollBackoff,
  type CorruptConfigRecovery,
  type SyncResult,
  type TudConfig,
  type PricingRefreshHandle,
  localDateNow,
} from 'quotern-core';
import { evictCliAutostart } from './evict-cli-autostart';
import { getQuotaRuntimeState, getQuotaBackupDirectory } from './runtime-quota';
import { createRecoverableSync } from './sync-recovery';
import { runSessionAnalysisRequest, stopSessionAnalysisWorker } from './session-analysis-host';
import { isSessionAnalysisRequest } from './session-analysis-protocol';
import type { UsageReply } from '../shared/usage-transfer';
import {
  invalidateSyncWorkerCursors,
  runSyncViaWorker,
  startSyncWorker,
  stopSyncWorker,
} from './sync-worker-host';

export type LocalRuntimeSyncListener = () => void;
export type LocalRuntimeSyncActivityListener = (active: boolean) => void;

type LocalApiApp = ReturnType<typeof createLocalApiApp>;

interface RuntimeState {
  dir: string;
  config: TudConfig;
  bucketStore: BucketStore;
  aggregateCache: AggregateCache;
  app: LocalApiApp;
  role: 'owner';
}

/** Foreground pokes trigger at most one sync per this window. */
const FOREGROUND_POKE_DEBOUNCE_MS = 30_000;
/** How long IPC waits for recover before returning internal 503. */
const LOCAL_API_READY_WAIT_MS = 20_000;

let runtime: RuntimeState | null = null;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let syncWatcherStop: (() => void) | null = null;
let pricingRefreshStop: PricingRefreshHandle | null = null;
let ownedPid = false;
let runSyncFn: ((reason: string, source?: string) => Promise<SyncResult[]>) | null =
  null;
const pollBackoff = createPollBackoff();
/** Re-arm the poll timer at the backoff's current delay (owner only). */
let reArmPoll: ((delayMs?: number) => void) | null = null;
let lastSyncDoneAt = 0;
let lastForegroundPokeAt = 0;
const syncListeners = new Set<LocalRuntimeSyncListener>();
const syncActivityListeners = new Set<LocalRuntimeSyncActivityListener>();
let syncActive = false;
let lastCorruptRecovery: CorruptConfigRecovery | undefined;
let quitting = false;
let ensureInFlight: Promise<{
  dataDir: string;
  role: 'owner';
  recoveredFromCorrupt?: CorruptConfigRecovery;
}> | null = null;
let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogFailures = 0;
let watchdogTickInFlight = false;
let syncEpoch = 0;
let runtimeRequestGeneration = 0;
let runtimeStopping = false;
let stopInFlight: Promise<void> | null = null;

async function startPricingOverlayRefresh(
  dir: string,
  config: TudConfig,
): Promise<void> {
  pricingRefreshStop?.();
  pricingRefreshStop = null;
  const { url, ttlMs } = resolvePricingRefreshConfig({
    url: config.pricing?.url,
    ttlMs: config.pricing?.ttlMs,
  });
  const handle = startPricingRefresh({
    url: url ?? '',
    ttlMs,
    dataDir: dir,
    firstFetchTimeoutMs: DEFAULT_PRICING_FIRST_FETCH_TIMEOUT_MS,
    onUpdate: (_status, change) => {
      const current = runtime;
      if (!current || runtimeStopping || quitting) return;
      if (!change.ratesChanged) { publishDataSynced(); return; }
      const generation = runtimeRequestGeneration;
      void measureCpuPhase(
        syncLogPath(dir),
        'pricing_rebuild',
        { role: 'main' },
        () => current.aggregateCache.rebuildFromRows(current.bucketStore.getRows()),
      )
        .then(() => {
          if (runtime === current && generation === runtimeRequestGeneration && !runtimeStopping && !quitting) publishDataSynced();
        })
        .catch((err) => {
          console.warn(
            '[tud-desktop] pricing overlay cache rebuild failed:',
            err instanceof Error ? err.message : err,
          );
        });
    },
    onError: (err) => {
      console.warn(
        '[tud-desktop] pricing overlay refresh failed:',
        err instanceof Error ? err.message : err,
      );
    },
  });
  pricingRefreshStop = handle;
  if (url) console.log(`[tud-desktop] pricing overlay: ${url} (startup + periodic revalidation)`);
  else console.log('[tud-desktop] pricing: cached overlay / bundled prices (no remote source configured)');
  await handle.ready;
}

/** Resume only checks expiration; it neither restarts runtime nor initiates collection. */
export function refreshLocalPricingIfStale(): Promise<boolean> {
  if (!runtime || runtimeStopping || quitting || !pricingRefreshStop) return Promise.resolve(false);
  return pricingRefreshStop.refreshIfStale();
}

async function refreshRuntimeFromDisk(opts?: { strict?: boolean }): Promise<void> {
  const current = runtime;
  if (!current) {
    if (opts?.strict) throw new Error('local runtime stopped');
    return;
  }
  try {
    const { config } = await loadConfig(current.dir);
    current.config = config;
    await current.bucketStore.refresh(
      current.dir,
      resolveLocalCollectSince(config),
    );
    await current.aggregateCache.rebuildFromRows(current.bucketStore.getRows());
    if (runtime !== current) throw new Error('local runtime changed during disk recovery');
    await appendJsonLog(syncLogPath(current.dir), {
      event: 'bucket_refresh',
      statsSince: config.statsSince,
      localCollectSince: resolveLocalCollectSince(config),
      lastSyncAt: config.lastSyncAt,
    });
    publishDataSynced();
  } catch (err) {
    await appendJsonLog(syncLogPath(current.dir), {
      event: 'bucket_refresh_error',
      error: err instanceof Error ? err.message : String(err),
    });
    if (opts?.strict) throw err;
  }
}

/** Snap idle backoff to the fastest interval and re-arm the poll timer if it was slowed down. */
function resetPollBackoffToFast(): void {
  const wasSlow = pollBackoff.currentDelayMs() > POLL_INTERVAL_MS;
  pollBackoff.reset();
  if (wasSlow) reArmPoll?.();
}

/**
 * App came to the foreground (window shown/focused, tray popover opened).
 * Restores the 1-minute poll cadence and, when data is stale (no sync within
 * the last poll interval), triggers an immediate sync. Debounced so rapid
 * focus changes cannot spam syncs.
 */
export function pokeSyncOnForeground(): void {
  if (!runtime || runtime.role !== 'owner' || !runSyncFn) return;
  resetPollBackoffToFast();

  const now = Date.now();
  if (now - lastForegroundPokeAt < FOREGROUND_POKE_DEBOUNCE_MS) return;
  if (now - lastSyncDoneAt < POLL_INTERVAL_MS) return;
  lastForegroundPokeAt = now;
  void runSyncFn('foreground').catch((err) => {
    console.error(
      '[tud-desktop] foreground sync failed:',
      err instanceof Error ? err.message : err,
    );
  });
}

function notifySynced(): void {
  for (const listener of syncListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors so one bad subscriber cannot break sync.
    }
  }
}

function publishSyncActivity(active: boolean): void {
  if (syncActive === active) return;
  syncActive = active;
  for (const listener of syncActivityListeners) {
    try { listener(active); } catch { /* one observer cannot interrupt another */ }
  }
}

/** Last Asia/Shanghai calendar day we published a sync event. */
let lastPublishedCalendarDay = '';

function publishDataSynced(): void {
  lastPublishedCalendarDay = localDateNow();
  notifySynced();
}

/**
 * Empty poll rounds skip onApplied, so the tray would keep yesterday's
 * numbers overnight. Reuse the existing poll/sync cadence: when the
 * stats calendar day rolls, notify even if nothing was written.
 */
function publishDayRolloverIfNeeded(): void {
  const day = localDateNow();
  if (!lastPublishedCalendarDay) {
    lastPublishedCalendarDay = day;
    return;
  }
  if (day === lastPublishedCalendarDay) return;
  publishDataSynced();
}

function buildApp(state: {
  dir: string;
  getConfig: () => TudConfig;
  bucketStore: BucketStore;
  aggregateCache: AggregateCache;
  runSyncViaRunner?: (
    reason: string,
    source?: string,
  ) => Promise<SyncResult[]>;
}): LocalApiApp {
  return createLocalApiApp({
    sessionActionsIpc: true,
    usageRecoveryEnabled: () => runtime?.role === 'owner',
    getQuotaState: getQuotaRuntimeState,
    desktopQuotaDirectory: getQuotaBackupDirectory(),
    onPricingChange: publishDataSynced,
    dataDir: state.dir,
    getConfig: state.getConfig,
    bucketStore: state.bucketStore,
    aggregateCache: state.aggregateCache,
    runSyncViaRunner: state.runSyncViaRunner,
    getHookStatus: () => getHookStatus(state.dir),
    onConfigChange: (next) => {
      if (runtime) runtime.config = next;
    },
    onCursorsCleared: () => {
      invalidateSyncWorkerCursors();
    },
    onSync: async () => {
      publishDataSynced();
    },
  });
}

/** Start Core runtime against the shared ~/.quotern data dir. */
export async function startLocalRuntime(): Promise<{
  dataDir: string;
  role: 'owner';
  recoveredFromCorrupt?: CorruptConfigRecovery;
}> {
  if (ensureInFlight) return ensureInFlight;
  if (runtimeStopping) await stopLocalRuntime();
  if (ensureInFlight) return ensureInFlight;
  if (runtime) {
    return {
      dataDir: runtime.dir,
      role: runtime.role,
      recoveredFromCorrupt: lastCorruptRecovery,
    };
  }
  ensureInFlight = startLocalRuntimeUnlocked().finally(() => {
    ensureInFlight = null;
  });
  return ensureInFlight;
}

async function startLocalRuntimeUnlocked(): Promise<{
  dataDir: string;
  role: 'owner';
  recoveredFromCorrupt?: CorruptConfigRecovery;
}> {
  try {
    return await initializeRuntime();
  } catch (error) {
    await stopLocalRuntime();
    throw error;
  }
}

async function initializeRuntime() {
  await evictCliAutostart();

  const { dir, config, recoveredFromCorrupt } = await loadConfig();
  lastCorruptRecovery = recoveredFromCorrupt;
  await touchStatsSince(dir, config);

  const claim = await claimRuntimeOwner(dir, { kind: 'desktop', force: !isIsolatedDevRuntime(), onlyReplace: 'cli' });
  if (claim.role !== 'owner') {
    throw new Error('无法抢占本地 runtime');
  }
  ownedPid = true;
  await touchRuntimeHeartbeat({ kind: 'desktop', pid: process.pid }, dir);

  console.log(`[tud-desktop] data dir: ${dir}`);
  console.log('[tud-desktop] runtime role: owner (kind desktop)');

  const { hookOk: claudeHookOk } = await setupClaudeHook(dir);
  const { hookOk: codexHookOk } = await setupCodexHook(dir);
  if (isIsolatedDevRuntime()) {
    console.log('[tud-desktop] 开发隔离模式已跳过 Claude/Codex Hook 注册，使用轮询同步');
  } else if (!claudeHookOk) {
    console.warn('[tud-desktop] Claude Hook 未注册成功，将依赖轮询同步');
  }
  if (!isIsolatedDevRuntime() && !codexHookOk) {
    console.warn('[tud-desktop] Codex Hook 未注册成功，将依赖轮询同步');
  }

  const { config: refreshed } = await loadConfig(dir);
  await startPricingOverlayRefresh(dir, refreshed);

  const bucketStore = new BucketStore();
  await bucketStore.reload(dir, resolveLocalCollectSince(refreshed));
  const aggregateCache = await createAggregateCache(dir, bucketStore.getRows());

  const state = {
    dir,
    config: refreshed,
    bucketStore,
    aggregateCache,
    role: 'owner' as const,
  };

  const applyAfterSync = createApplyAfterSync({
    getBucketStore: () => runtime!.bucketStore,
    getAggregateCache: () => runtime?.aggregateCache,
    onApplied: () => {
      publishDataSynced();
    },
  });
  const timedApplyAfterSync = async (
    results: SyncResult[],
    opts?: { quiet?: boolean; forceNotify?: boolean },
  ) => {
    await measureCpuPhase(
      syncLogPath(dir),
      'apply_after_sync',
      {
        role: 'main',
        buckets: results.reduce((n, r) => n + r.writtenBuckets.length, 0),
        quiet: Boolean(opts?.quiet),
      },
      () => applyAfterSync(results, opts),
    );
    publishDayRolloverIfNeeded();
  };

  const workerOk = await startSyncWorker(dir);
  if (workerOk) {
    console.log(`[tud-desktop] sync worker ready (MAIN pid=${process.pid})`);
  } else {
    console.warn('[tud-desktop] falling back to in-process sync (MAIN event loop)');
  }
  const epoch = ++syncEpoch;
  const assertActive = () => { if (!runtime || epoch !== syncEpoch) throw new Error('local runtime stopped'); };
  const runSyncOverride = workerOk
    ? createRecoverableSync<SyncResult[]>({
      run: async (reason, source) => {
        assertActive();
        if (!await startSyncWorker(dir)) throw new Error('sync worker is not running');
        assertActive();
        return runSyncViaWorker(reason, source);
      },
      apply: async (results, reason) => {
        const { config: nextCfg } = await loadConfig(dir);
        assertActive();
        runtime!.config = nextCfg;
        await timedApplyAfterSync(results);
        lastSyncDoneAt = Date.now();
        if (results.length > 0 && reason !== 'poll') {
          resetPollBackoffToFast();
        }
      },
      recover: async () => {
        assertActive();
        // Confirm the old writer has exited before reconciling committed data.
        await stopSyncWorker();
        assertActive();
        await refreshRuntimeFromDisk({ strict: true });
      },
      onRecoveryError: error => {
        if (epoch !== syncEpoch || quitting) return;
        console.error('[tud-desktop] sync disk recovery failed:', error instanceof Error ? error.message : error);
      },
    })
    : undefined;

  const { stop, runSync } = watchRuntimeSignals({
    dataDir: dir,
    getConfig: () => runtime!.config,
    setConfig: (next: TudConfig) => {
      if (runtime) runtime.config = next;
    },
    // Sync already returns the latest changed buckets. Applying that delta
    // avoids reading the 1.1 GB append-only queue after every hook signal.
    refreshFromDisk: async (results, opts) => {
      if (!runtime) return;
      lastSyncDoneAt = Date.now();
      // Non-quiet result delivery means a hook/manual/foreground sync ran:
      // the user is active, so snap the idle backoff back to 1 minute.
      if (results && results.length > 0 && !opts?.quiet) {
        resetPollBackoffToFast();
      }
      if (!results) {
        await refreshRuntimeFromDisk({ strict: true });
        return;
      }
      await timedApplyAfterSync(results, opts);
    },
    isOwner: () => runtime?.role === 'owner',
    loadConfig,
    runSyncOverride,
    onSyncActivity: publishSyncActivity,
  });
  syncWatcherStop = stop;
  runSyncFn = runSync;

  const app = buildApp({
    dir: state.dir,
    getConfig: () => runtime!.config,
    bucketStore: state.bucketStore,
    aggregateCache: state.aggregateCache,
    runSyncViaRunner: (reason, source) => runSync(reason, source),
  });

  const closeOwnerSync = await serveOwnerSync(dir, app);
  syncWatcherStop = () => { closeOwnerSync(); stop(); };
  runtime = { ...state, app };

  // A full local scan may take longer than the nominal interval. Scheduling
  // the next poll only after this one settles leaves a real idle window
  // instead of starting a new full scan immediately after a long sync.
  // Idle rounds back off 1min → 2min → 5min; any activity re-arms at 1min.
  const scheduleNextPoll = (delayMs = pollBackoff.currentDelayMs()) => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    if (!runtime || runtime.role !== 'owner' || !runSyncFn) return;
    pollTimer = setTimeout(() => {
      void runScheduledPoll();
    }, delayMs);
  };
  reArmPoll = scheduleNextPoll;

  const runScheduledPoll = async () => {
    let nextDelayMs = pollBackoff.currentDelayMs();
    try {
      if (!runtime || runtime.role !== 'owner' || !runSyncFn) return;
      const results = await runSyncFn('poll');
      const wroteAny = results.some((r) => r.writtenBuckets.length > 0 || r.sessionsChanged);
      nextDelayMs = pollBackoff.noteRound(wroteAny);
    } catch (err) {
      console.error(
        '[tud-desktop] poll sync failed:',
        err instanceof Error ? err.message : err,
      );
    } finally {
      scheduleNextPoll(nextDelayMs);
    }
  };

  console.log('[tud-desktop] background syncing local usage…');
  void runSync('startup')
    .catch((err) => {
      console.error(
        '[tud-desktop] startup sync failed:',
        err instanceof Error ? err.message : err,
      );
    })
    .finally(scheduleNextPoll);

  return { dataDir: dir, role: 'owner' as const, recoveredFromCorrupt };
}

export function setLocalRuntimeQuitting(value: boolean): void {
  quitting = value;
  if (value) stopRuntimeWatchdog();
}

/** Resume liveness heartbeat + restart loop after a pause or failed first start. */
export function resumeLocalRuntimeWatchdog(): void {
  quitting = false;
  startRuntimeWatchdog();
}

export async function ensureLocalRuntime(): Promise<{
  dataDir: string;
  role: 'owner';
  recoveredFromCorrupt?: CorruptConfigRecovery;
}> {
  if (quitting) {
    if (runtime) {
      return { dataDir: runtime.dir, role: runtime.role };
    }
    throw new Error('local runtime paused');
  }
  return startLocalRuntime();
}

/**
 * Same takeover as a cold start: stop a half-dead runtime, evict CLI, force
 * claim tud.pid, then start. Joins an in-flight start/recover instead of stacking.
 */
export async function recoverLocalRuntime(): Promise<{
  dataDir: string;
  role: 'owner';
  recoveredFromCorrupt?: CorruptConfigRecovery;
}> {
  if (quitting) {
    if (runtime) {
      return { dataDir: runtime.dir, role: runtime.role };
    }
    throw new Error('local runtime paused');
  }
  if (ensureInFlight) return ensureInFlight;
  if (!runtime) return startLocalRuntime();
  ensureInFlight = (async () => {
    await stopLocalRuntime();
    return startLocalRuntimeUnlocked();
  })().finally(() => {
    ensureInFlight = null;
  });
  return ensureInFlight;
}

function watchdogBackoffMs(): number {
  if (watchdogFailures <= 1) return 2_000;
  if (watchdogFailures === 2) return 10_000;
  return HEARTBEAT_INTERVAL_MS;
}

function stopRuntimeWatchdog(): void {
  if (watchdogTimer) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
}

function startRuntimeWatchdog(): void {
  stopRuntimeWatchdog();
  if (quitting) return;

  const schedule = (delayMs: number) => {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    watchdogTimer = setTimeout(() => {
      void runWatchdogTick().then(() => {
        if (!quitting) {
          schedule(
            watchdogFailures === 0
              ? HEARTBEAT_INTERVAL_MS
              : watchdogBackoffMs(),
          );
        }
      });
    }, delayMs);
  };
  schedule(HEARTBEAT_INTERVAL_MS);
}

async function runWatchdogTick(): Promise<void> {
  if (quitting || watchdogTickInFlight) return;
  watchdogTickInFlight = true;
  try {
    if (!runtime || runtimeStopping) {
      await recoverLocalRuntime();
      watchdogFailures = 0;
      return;
    }
    await touchRuntimeHeartbeat(
      { kind: 'desktop', pid: process.pid },
      runtime.dir,
    );
    const owner = await getRunningOwner(runtime.dir);
    if (owner != null && owner.pid !== process.pid) {
      console.warn(
        `[tud-desktop] lost runtime ownership to pid ${owner.pid}, reclaiming`,
      );
      await recoverLocalRuntime();
    }
    watchdogFailures = 0;
  } catch (err) {
    watchdogFailures += 1;
    console.error(
      '[tud-desktop] runtime watchdog failed:',
      err instanceof Error ? err.message : err,
    );
  } finally {
    watchdogTickInFlight = false;
  }
}

export function stopLocalRuntime(): Promise<void> {
  if (stopInFlight) return stopInFlight;
  runtimeRequestGeneration++;
  runtimeStopping = true;
  const operation = stopLocalRuntimeUnlocked();
  const shared = operation.finally(() => { if (stopInFlight === shared) stopInFlight = null; });
  stopInFlight = shared;
  return shared;
}

async function stopLocalRuntimeUnlocked(): Promise<void> {
  syncEpoch++;
  if (quitting) stopRuntimeWatchdog();
  if (pricingRefreshStop) {
    pricingRefreshStop();
    pricingRefreshStop = null;
  }
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (syncWatcherStop) {
    syncWatcherStop();
    syncWatcherStop = null;
  }
  runSyncFn = null;
  publishSyncActivity(false);
  reArmPoll = null;
  const dir = runtime?.dir ?? (ownedPid ? resolveDataDir() : undefined);
  try {
    await Promise.all([stopSyncWorker(), stopSessionAnalysisWorker()]);
  } finally {
    pollBackoff.reset();
    lastSyncDoneAt = 0;
    lastForegroundPokeAt = 0;
    if (ownedPid && dir) {
      await releaseRuntimeOwner(dir).catch(() => {});
      ownedPid = false;
    }
    if (quitting) {
      await clearRuntimeHeartbeat(dir ?? resolveDataDir()).catch(() => {});
    }
    lastPublishedCalendarDay = '';
  }
  runtime = null;
  runtimeStopping = false;
}

export function onLocalRuntimeSynced(listener: LocalRuntimeSyncListener): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

export function onLocalRuntimeSyncActivity(listener: LocalRuntimeSyncActivityListener): () => void {
  syncActivityListeners.add(listener);
  return () => { syncActivityListeners.delete(listener); };
}

export function isLocalRuntimeSyncing(): boolean {
  return syncActive;
}

export function isLocalRuntimeReady(): boolean {
  return runtime != null && !runtimeStopping && !quitting;
}

export function getLocalRuntimeDataDir(): string | null {
  return runtime?.dir ?? null;
}

export function getLocalRuntimeRole(): 'owner' | null {
  return runtime?.role ?? null;
}

/**
 * Forward a path (+ optional method/body) to the in-memory local-api Hono app.
 * `path` should look like `/functions/tud-usage-daily?days=7`.
 */
export async function localApiRequest(
  path: string,
  init?: { method?: string; body?: string; headers?: Record<string, string> },
  encode?: (json: string) => Promise<UsageReply | undefined>,
): Promise<UsageReply> {
  const generation = runtimeRequestGeneration;
  if (runtimeStopping || quitting) {
    return { status: 503, body: { success: false, message: 'LOCAL_RUNTIME_NOT_READY', data: null } };
  }
  if (!runtime && !quitting) {
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    const ready = await Promise.race([
      recoverLocalRuntime()
        .then(() => true)
        .catch(() => false),
      new Promise<boolean>((resolve) => {
        readyTimer = setTimeout(() => resolve(false), LOCAL_API_READY_WAIT_MS);
      }),
    ]);
    clearTimeout(readyTimer);
    if (!ready || !runtime) {
      return {
        status: 503,
        body: {
          success: false,
          message: 'LOCAL_RUNTIME_NOT_READY',
          data: null,
        },
      };
    }
  }

  if (!runtime || runtimeStopping || quitting || generation !== runtimeRequestGeneration) {
    return {
      status: 503,
      body: {
        success: false,
        message: 'LOCAL_RUNTIME_NOT_READY',
        data: null,
      },
    };
  }

  const method = (init?.method ?? 'GET').toUpperCase();
  const url = path.startsWith('http')
    ? path
    : `http://tud.local${path.startsWith('/') ? path : `/${path}`}`;

  if (isSessionAnalysisRequest(url, method)) {
    const current = runtime;
    let result;
    try {
      result = await runSessionAnalysisRequest(url, init, {
        dataDir: current.dir, config: current.config,
        bucketRevision: current.bucketStore.getRevision(), rows: current.bucketStore.getRows(),
        collectSince: current.bucketStore.reportSince(resolveLocalCollectSince(current.config)),
        pricingFingerprint: getPricingFingerprint(), pricing: getPricingSnapshot(), quotaState: getQuotaRuntimeState(),
      });
    } catch (error) {
      console.warn('[tud-desktop] session analysis request failed:', error instanceof Error ? error.message : String(error));
      return { status: 500, body: { success: false, message: 'SESSION_ANALYSIS_UNAVAILABLE', data: null } };
    }
    if (encode && result.status === 200) return await encode(JSON.stringify(result.body)) ?? result;
    return result;
  }

  const headers = new Headers(init?.headers);
  if (init?.body != null && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const response = await runtime.app.request(url, {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : init?.body,
  });

  let body: unknown = null;
  const text = await response.text();
  if (text) {
    // Pass Hono's JSON directly to the negotiated transport. No second object
    // graph or JSON serialization is needed for a multi-megabyte dataset.
    if (encode && response.status === 200 && response.headers.get('content-type')?.startsWith('application/json')) {
      const encoded = await encode(text);
      if (encoded) return encoded;
    }
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = { success: false, message: text, data: null };
    }
  }

  return { status: response.status, body };
}
