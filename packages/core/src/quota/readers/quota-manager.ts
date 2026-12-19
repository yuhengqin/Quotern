import { summarizeCycles } from '../shared/quota-insights.js';
import { performance } from 'node:perf_hooks';
import { analyzeQuota, evaluateQuotaAlerts, normalizeQuotaSnapshot, type QuotaAlertKind, type QuotaObservation } from '../shared/quota-analysis.js';
import { quotaWindowPeriodSeconds, type QuotaPreferences, type QuotaPreferencePatch, type QuotaProfile, type QuotaProviderState, type QuotaServiceStatus, type QuotaState } from '../shared/quota.js';
import type { SubscriptionChannelId } from '../shared/subscription-channels.js';
import { quotaIdentity, quotaEvidence } from './quota-identity.js';
import { captureQuotaRead, invalidateSystemProxyCache, quotaReadAttempts, quotaReadRetryAfter } from './quota-fetch-state.js';
import type { QuotaDiagnosticCode } from '../shared/quota-diagnostic.js';
import { validQuotaPatch, pruneQuotaHistory, assertQuotaProfileDirectories, type QuotaStore } from './quota-store.js';
import { selectQuotaServiceStatus } from '../shared/quota-service.js';
import type { QuotaServiceNotification } from '../shared/quota.js';

export interface QuotaReader {
  id: SubscriptionChannelId; label: string; interval: number; read(options?: { forceRefresh?: boolean }): Promise<unknown>; statusUrl?: string;
  key?: string; profileLabel?: string; profileId?: string; observationOnly?: boolean;
}
export interface QuotaNotification {
  provider: string;
  notificationEpoch?: number;
  providerId?: string;
  accountRef?: string;
  label: string;
  /** Legacy display label retained for custom pools and existing consumers. */
  window: string;
  windowId: string;
  windowLabel: string;
  windowGroupLabel?: string;
  windowPeriodSeconds: number | null;
  kind: QuotaAlertKind;
  resetsAt: number | null;
  usedPercent: number;
}
interface Slot {
  reader: QuotaReader; state: QuotaProviderState; identity: string | null; captured: number;
  observations: Map<string, QuotaObservation>; attempted: number | null; blockedUntil: number; serverBlockedUntil: number; failures: number;
  pending: Promise<void> | null; generation: number;
}
export class QuotaManager {
  private readonly slots: Slot[];
  private readonly now: () => number;
  private readonly mono: () => number;
  private preferences: QuotaPreferences;
  private notice: string | null;
  private lastInteraction: number;
  private locked = false;
  private constrained = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private paused = false;
  private generation = 0;
  private statusAt: number | null = null;
  private statusPending: Promise<void> | null = null;
  private settingsQueue = Promise.resolve();
  private lastMaintenance: number | null = null;
  private historyWrite: Promise<void> | null = null;
  private historyDirty = false;
  private readonly sentAlerts = new Set<string>();
  private readonly serviceBaselines = new Map<string, QuotaServiceStatus['level']>();
  constructor(private readonly deps: {
    readers: QuotaReader[]; store: QuotaStore; now?: () => number; monotonic?: () => number; timeZone?: string;
    profileReaders?(profiles: readonly QuotaProfile[]): QuotaReader[];
    notify(value: QuotaNotification): void; onChanged?(state: QuotaState): void;
    fetchStatus?(url: string): Promise<QuotaServiceStatus | QuotaServiceStatus['level']>;
    notifyService?(value: QuotaServiceNotification): void;
  }) {
    this.now = deps.now ?? (() => Date.now() / 1000); this.mono = deps.monotonic ?? (() => performance.now());
    this.preferences = structuredClone(deps.store.preferences); this.notice = deps.store.notice;
    this.lastInteraction = this.mono();
    this.slots = [];
    this.syncReaders();
  }
  private key(reader: QuotaReader): string { return reader.key ?? reader.id; }
  private project(reader: QuotaReader, raw: unknown): QuotaProviderState {
    const state = normalizeQuotaSnapshot(reader.id, reader.label, raw);
    state.providerId = reader.id; state.id = this.key(reader);
    if (reader.profileLabel) { state.profileLabel = reader.profileLabel; state.label = `${state.label} · ${reader.profileLabel}`; }
    const proof = quotaEvidence(raw);
    if (proof) state.provenance = structuredClone(proof);
    else state.provenance = { source: 'native', observer: `${reader.label} 本机读取`, observedAt: state.fetchedAt, identityVerified: false };
    return state;
  }
  private syncReaders(): void {
    const readers = [...this.deps.readers, ...(this.deps.profileReaders?.(this.preferences.profiles ?? []) ?? [])];
    const previous = new Map(this.slots.map(slot => [this.key(slot.reader), slot]));
    const next = readers.map(reader => {
      const old = previous.get(this.key(reader));
      if (old?.reader === reader) { previous.delete(this.key(reader)); return old; }
      return { reader, state: this.project(reader, {}), identity: null, captured: 0,
        observations: new Map(), attempted: null, blockedUntil: 0, serverBlockedUntil: 0, failures: 0, pending: null, generation: 0 } as Slot;
    });
    for (const old of previous.values()) old.generation++;
    this.slots.splice(0, this.slots.length, ...next);
  }
  private enabled(slot: Slot): boolean { return this.preferences.channels[slot.reader.id] !== false; }
  private interval(slot: Slot): number {
    const idle = (this.mono() - this.lastInteraction) / 1000;
    const multiplier = this.locked || this.constrained ? 10 : idle <= 300 ? 1 : idle <= 3600 ? 2 : idle < 14400 ? 4 : 10;
    return Math.max(slot.reader.interval, Math.min(1800, slot.reader.interval * multiplier));
  }
  getState(): QuotaState {
    const now = this.now();
    return { preferences: structuredClone(this.preferences), notice: this.notice, providers: this.slots.filter(slot => this.enabled(slot)).map(slot => {
      const state = structuredClone(slot.state);
      if (state.service) {
        state.service = selectQuotaServiceStatus(state.service, this.preferences.serviceComponents?.[slot.reader.id]);
        state.service.stale ||= state.service.checkedAt !== null && state.service.checkedAt < now - 1800;
      }
      state.stale ||= state.fetchedAt !== null && state.fetchedAt < now - Math.max(1800, this.interval(slot) * 2);
      state.nextRefreshAt = slot.attempted === null ? null : now + Math.max(0, Math.max(slot.blockedUntil, slot.attempted + this.interval(slot) * 1000) - this.mono()) / 1000;
      if (!slot.reader.observationOnly && !state.stale && state.status === 'ready') for (const window of state.windows) {
        if (window.analysisEligible === false) continue;
        const history = slot.identity ? this.deps.store.history[`${slot.reader.id}:${slot.identity}:${window.id}`] ?? [] : [];
        state.analyses[window.id] = analyzeQuota(window, history, now, this.preferences.paceModel, this.deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
      }
      return state;
    }) };
  }
  private emit(): void { if (!this.disposed) this.deps.onChanged?.(this.getState()); }
  reportNotice(message: string): void { this.notice = message; this.emit(); }
  canRunAutomation(): boolean { return !this.disposed && !this.paused && !this.locked && this.timer !== null; }
  setSignals(locked: boolean, constrained: boolean): void { this.locked = locked; this.constrained = constrained; }
  start(): void {
    if (this.disposed) return;
    this.paused = false;
    if (!this.timer) this.timer = setInterval(() => { void this.refresh('periodic'); void this.refreshStatus(); }, 60000);
    this.timer.unref?.();
    void this.refresh('startup'); void this.refreshStatus();
  }
  pause(): void {
    this.paused = true; this.generation++;
    if (this.timer) clearInterval(this.timer); this.timer = null;
    if (this.wakeTimer) clearTimeout(this.wakeTimer); this.wakeTimer = null;
    for (const slot of this.slots) slot.state.refreshing = false;
  }
  resumed(): void {
    if (this.disposed) return;
    invalidateSystemProxyCache();
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = setTimeout(() => { this.wakeTimer = null; void this.refresh('resume'); void this.refreshStatus(); }, 5000);
    this.wakeTimer.unref?.();
  }
  async refresh(reason: 'startup' | 'manual' | 'interaction' | 'periodic' | 'resume', id?: string): Promise<QuotaState> {
    if (this.disposed || this.paused) return this.getState();
    this.syncReaders();
    if (reason === 'manual' || reason === 'interaction') this.lastInteraction = this.mono();
    await Promise.all(this.slots.filter(slot => this.enabled(slot) && (!id || this.key(slot.reader) === id)).map(slot => this.refreshSlot(slot, reason)));
    if (!this.disposed && !this.paused && (this.lastMaintenance === null || this.mono() - this.lastMaintenance >= 86400000)) {
      this.lastMaintenance = this.mono();
      if (pruneQuotaHistory(this.deps.store.history, this.now())) {
        this.persistHistory();
      }
    }
    this.emit();
    if (reason === 'manual') await this.refreshStatus(true);
    return this.getState();
  }
  // A full history import can hold the data lock for minutes. Publish fresh readings
  // immediately and coalesce further samples while the store waits for that lock.
  private persistHistory(): void {
    this.historyDirty = true;
    if (this.historyWrite) return;
    this.historyWrite = (async () => {
      do {
        this.historyDirty = false;
        try { await this.deps.store.saveHistory(this.deps.store.history); }
        catch {
          this.notice = '额度历史保存失败，当前额度仍可查看。';
          this.emit();
        }
      } while (this.historyDirty);
      this.historyWrite = null;
    })();
  }
  async flushHistory(): Promise<void> { await this.historyWrite; }
  private refreshSlot(slot: Slot, reason: string): Promise<void> {
    if (slot.pending) return slot.pending;
    const mono = this.mono();
    if (slot.attempted !== null) {
      if (reason !== 'manual' && mono - slot.attempted < 10000) return Promise.resolve();
      // Wake/network recovery can retry local failures, but never bypass an
      // upstream Retry-After deadline (including one retained by a stale read).
      if (reason !== 'manual' && mono < (reason === 'resume' ? slot.serverBlockedUntil : slot.blockedUntil)) return Promise.resolve();
      if (reason === 'periodic' && mono - slot.attempted < this.interval(slot) * 1000) return Promise.resolve();
      if (reason === 'interaction' && mono - slot.attempted < Math.min(slot.reader.interval, 60) * 1000) return Promise.resolve();
    }
    slot.attempted = mono;
    slot.state.refreshing = true; this.emit();
    const generation = this.generation, slotGeneration = slot.generation;
    const pending = (async () => {
      let raw: unknown;
      raw = await captureQuotaRead(async () => {
        try { return await slot.reader.read({ forceRefresh: reason === 'manual' }); }
        catch { return { status: 'temporarily-unavailable', message: '暂时无法读取额度，请稍后重试' }; }
      });
      if (this.disposed || this.paused || generation !== this.generation || slotGeneration !== slot.generation || !this.enabled(slot)) return;
      const normalized = this.project(slot.reader, raw);
      normalized.queriedAt = this.now();
      const identity = quotaIdentity(raw);
      if (normalized.stale && !identity) {
        // An old reader may retain data without proving its account. Never promote it
        // into the shared current-account view, notification baseline or history.
        normalized.windows = []; normalized.details = []; normalized.planLabel = null; normalized.fetchedAt = null;
        normalized.resetCredits = null; normalized.resetCreditExpirations = null;
        normalized.status = 'temporarily-unavailable'; normalized.message = '暂时无法确认当前账号额度，请稍后重试';
      }
      const temporary = ['unavailable', 'temporarily-unavailable'].includes(normalized.status) || normalized.stale;
      const metadata = raw as { retryAfterSeconds?: unknown } | null;
      const declaredRetry = quotaReadRetryAfter(raw) ?? (typeof metadata?.retryAfterSeconds === 'number' && Number.isFinite(metadata.retryAfterSeconds) ? metadata.retryAfterSeconds : null);
      const statusCodes: Record<string, QuotaDiagnosticCode> = { 'authorization-required': 'AUTHORIZATION_REQUIRED', 'not-signed-in': 'NOT_SIGNED_IN', expired: 'AUTH_EXPIRED', 'access-denied': 'ACCESS_DENIED', 'unsupported-account': 'UNSUPPORTED_AUTH', 'unsupported-plan': 'NO_SUBSCRIPTION', 'custom-provider': 'UNSUPPORTED_AUTH', 'not-installed': 'NOT_INSTALLED' };
      const attempts = quotaReadAttempts(raw);
      const retainedFrom = normalized.provenance?.source === 'omp' ? 'omp' : normalized.stale && identity || attempts.some(a => a.stage === 'cache') ? 'cache' : null;
      if (retainedFrom === 'omp') { attempts.push({ stage: 'observation', outcome: 'retained', code: null }); if (attempts.length > 24) attempts.shift(); }
      normalized.diagnostic = { source: normalized.provenance?.source ?? 'native', queriedAt: normalized.queriedAt,
        durationMs: Math.max(0, Math.round(this.mono() - mono)), retainedFrom,
        retryAt: declaredRetry === null ? null : this.now() + Math.max(1, Math.min(3600, declaredRetry)),
        code: normalized.status === 'unsupported-plan' ? 'NO_SUBSCRIPTION' : [...attempts].reverse().find(attempt => attempt.code !== null)?.code ?? (normalized.status === 'ready' && !normalized.stale ? null : statusCodes[normalized.status] ?? 'UNAVAILABLE'), attempts };
      if (declaredRetry !== null) slot.serverBlockedUntil = Math.max(slot.serverBlockedUntil, this.mono() + Math.max(1, Math.min(3600, declaredRetry)) * 1000);
      if (temporary) {
        slot.failures++;
        const retry = quotaReadRetryAfter(raw) ?? (typeof metadata?.retryAfterSeconds === 'number' && Number.isFinite(metadata.retryAfterSeconds) ? metadata.retryAfterSeconds : Math.min(1800, 120 * 2 ** Math.min(slot.failures - 1, 4)));
        slot.blockedUntil = Math.max(slot.blockedUntil, this.mono() + Math.max(1, Math.min(3600, retry)) * 1000);
        normalized.diagnostic.retryAt = this.now() + Math.max(0, slot.blockedUntil - this.mono()) / 1000;
        if (identity && identity === slot.identity && !normalized.windows.length && !normalized.details.length && slot.state.fetchedAt !== null) {
          normalized.diagnostic.retainedFrom = 'cache';
          normalized.diagnostic.attempts.push({ stage: 'cache', outcome: 'retained', code: null });
          if (normalized.diagnostic.attempts.length > 24) normalized.diagnostic.attempts.shift();
          slot.state = { ...slot.state, queriedAt: normalized.queriedAt, stale: true, message: normalized.message, refreshing: true, analyses: {}, diagnostic: normalized.diagnostic };
          return;
        }
      } else {
        slot.failures = 0;
        slot.serverBlockedUntil = normalized.provenance?.source === 'omp' && declaredRetry !== null ? this.mono() + Math.max(1, Math.min(3600, declaredRetry)) * 1000 : 0;
        slot.blockedUntil = slot.serverBlockedUntil;
      }
      normalized.service = slot.state.service;
      normalized.notificationEpoch = (slot.state.notificationEpoch ?? 0) + (identity !== slot.identity ? 1 : 0);
      normalized.refreshing = true;
      if (identity && identity === slot.identity && normalized.fetchedAt === slot.captured &&
        normalized.provenance?.identityVerified && normalized.provenance.accountRef === slot.state.provenance?.accountRef) {
        for (const window of normalized.windows) {
          const previous = slot.state.windows.find(w => w.id === window.id && w.durationSeconds === window.durationSeconds && w.resetsAt === window.resetsAt);
          if (previous?.cycles) window.cycles = previous.cycles;
        }
      }
      slot.state = normalized;
      if (slot.reader.observationOnly) { slot.identity = identity; return; }
      if (normalized.status !== 'ready') { slot.identity = null; slot.captured = 0; slot.observations.clear(); return; }
      if (identity !== slot.identity) { slot.identity = identity; slot.captured = 0; slot.observations.clear(); }
      if (normalized.stale) return;
      if (!identity || !normalized.fetchedAt || normalized.fetchedAt <= slot.captured) return;
      slot.captured = normalized.fetchedAt;
      const present = new Set<string>();
      for (const window of normalized.windows) {
        if (window.analysisEligible === false) continue;
        present.add(window.id);
        const proof = normalized.provenance;
        const accountRef = proof?.source === 'native' && proof.identityVerified && proof.accountRef;
        const sample = { at: normalized.fetchedAt, usedPercent: window.usedPercent, resetsAt: window.timeKind === 'expiry' ? null : window.resetsAt,
          ...(accountRef ? { accountRef, service: slot.reader.id } : {}),
          ...(accountRef && window.durationSeconds ? { durationSeconds: window.durationSeconds } : {}) };
        const key = `${slot.reader.id}:${identity}:${window.id}`;
        const history = this.deps.store.history[key] ??= [];
        if (!history.length || sample.at > history.at(-1)!.at) history.push(sample);
        if (accountRef && sample.resetsAt) {
          window.cycles = summarizeCycles(history, this.now(), accountRef, slot.reader.id, window.durationSeconds ?? null);
        }
        const rule = proof?.identityVerified && proof.accountRef ? this.preferences.accountAlerts?.[`${slot.reader.id}:${proof.accountRef}`] : undefined;
        const result = evaluateQuotaAlerts(slot.observations.get(window.id) ?? null, sample,
          window.durationSeconds && window.durationSeconds <= 21600 ? 'five-hour' : window.id, rule?.level === 'critical' ? [] : rule?.level === 'custom' ? rule.thresholds : undefined);
        slot.observations.set(window.id, result.observation);
        // A jump across both thresholds produces one useful message at the higher level.
        const maximum = Math.max(0, ...result.alerts.filter(kind => kind.startsWith('threshold-')).map(kind => Number(kind.slice(10))));
        const alerts = result.alerts.filter(kind => !kind.startsWith('threshold-') || !result.alerts.includes('depleted') && Number(kind.slice(10)) === maximum);
        for (const kind of alerts) if (kind === 'reset' ? this.preferences.resetAlerts : this.preferences.thresholdAlerts) {
          if (rule?.level === 'off') continue;
          if (slot.reader.profileId && this.preferences.profiles?.find(profile => profile.id === slot.reader.profileId)?.alerts === false) continue;
          const alertKey = JSON.stringify([slot.reader.id, proof?.identityVerified ? proof.accountRef ?? identity : identity, window.id, kind, sample.resetsAt]);
          if (this.sentAlerts.has(alertKey)) continue;
          this.sentAlerts.add(alertKey);
          if (this.sentAlerts.size > 5000) this.sentAlerts.delete(this.sentAlerts.values().next().value!);
          try { this.deps.notify({ provider: slot.reader.id, notificationEpoch: normalized.notificationEpoch, providerId: this.key(slot.reader), ...(proof?.identityVerified && proof.accountRef ? { accountRef: proof.accountRef } : {}), label: slot.state.label, window: [window.groupLabel, window.label].filter(Boolean).join(' '), windowId: window.id, windowLabel: window.label, windowGroupLabel: window.groupLabel, windowPeriodSeconds: quotaWindowPeriodSeconds(window), kind, resetsAt: sample.resetsAt, usedPercent: window.usedPercent }); }
          catch { this.notice = '系统通知暂不可用，额度卡片仍会继续更新。'; }
        }
      }
      for (const id of slot.observations.keys()) if (!present.has(id)) slot.observations.delete(id);
      pruneQuotaHistory(this.deps.store.history, this.now());
      this.persistHistory();
    })().finally(() => {
      if (slot.pending === pending) slot.pending = null;
      if (!this.disposed && generation === this.generation) { slot.state.refreshing = false; this.emit(); }
    });
    slot.pending = pending;
    return pending;
  }
  setPreferences(patch: QuotaPreferencePatch): Promise<QuotaState> {
    if (!validQuotaPatch(patch)) return Promise.reject(new Error('无效的额度设置'));
    const pending = this.settingsQueue.then(async () => {
      if (this.disposed) throw new Error('额度服务已退出');
      const next = { ...this.preferences, ...patch, accountAlerts: { ...this.preferences.accountAlerts, ...patch.accountAlerts }, channels: { ...this.preferences.channels, ...patch.channels }, serviceComponents: { ...this.preferences.serviceComponents, ...patch.serviceComponents }, preferredWindows: { ...this.preferences.preferredWindows, ...patch.preferredWindows } };
      if (!validQuotaPatch(next)) throw new Error('无效的额度设置');
      if (patch.profiles) assertQuotaProfileDirectories(patch.profiles, this.preferences.profiles ?? []);
      try { await this.deps.store.savePreferences(next); }
      catch { this.notice = '额度设置保存失败，已保留原设置。'; this.emit(); throw new Error(this.notice); }
      const previous = this.preferences; this.preferences = next;
      const changedGlobalAlerts = next.thresholdAlerts !== previous.thresholdAlerts || next.resetAlerts !== previous.resetAlerts;
      if (next.serviceAlerts !== previous.serviceAlerts) this.serviceBaselines.clear();
      else for (const id of this.serviceBaselines.keys()) {
        const provider = id as SubscriptionChannelId;
        const selection = (prefs: QuotaPreferences) => {
          const ids = prefs.serviceComponents?.[provider];
          return ids === undefined ? null : JSON.stringify([...ids].sort());
        };
        if (selection(previous) !== selection(next) || (previous.channels[provider] !== false) !== (next.channels[provider] !== false)) this.serviceBaselines.delete(id);
      }
      this.syncReaders();
      for (const slot of this.slots) {
        const proof = slot.state.provenance;
        const accountKey = proof?.identityVerified && proof.accountRef ? `${slot.reader.id}:${proof.accountRef}` : undefined;
        if (changedGlobalAlerts || (accountKey && JSON.stringify(previous.accountAlerts?.[accountKey]) !== JSON.stringify(next.accountAlerts?.[accountKey]))) slot.observations.clear();
        if (previous.channels[slot.reader.id] !== next.channels[slot.reader.id]) {
          slot.generation++; slot.observations.clear();
          if (this.enabled(slot)) slot.attempted = null;
        }
      }
      this.notice = null; this.emit();
      void this.refresh('periodic');
    });
    this.settingsQueue = pending.catch(() => {});
    return pending.then(() => this.getState());
  }
  async refreshStatus(manual = false): Promise<void> {
    if (!this.deps.fetchStatus || this.disposed || this.paused) return;
    if (this.statusPending) return this.statusPending;
    if (this.statusAt !== null && this.mono() - this.statusAt < (manual ? 10000 : 900000)) return;
    this.statusAt = this.mono();
    const generation = this.generation;
    const groups = new Map<string, { slot: Slot; generation: number }[]>();
    for (const slot of this.slots) if (this.enabled(slot) && slot.reader.statusUrl) {
      const group = groups.get(slot.reader.statusUrl) ?? [];
      group.push({ slot, generation: slot.generation }); groups.set(slot.reader.statusUrl, group);
    }
    const pending = Promise.all([...groups].map(async ([url, group]) => {
      let status: QuotaServiceStatus;
      try {
        const result = await this.deps.fetchStatus!(url);
        status = typeof result === 'string' ? { level: result, checkedAt: this.now(), stale: false, url } : result;
      } catch { const previous = group[0].slot.state.service; status = previous ? { ...previous, stale: true } : { level: 'unknown', checkedAt: null, stale: true, url }; }
      if (this.disposed || generation !== this.generation) return;
      const active = group.filter(({ slot, generation }) => slot.generation === generation && this.enabled(slot));
      for (const { slot } of active) slot.state.service = status;
      const notified = new Set<string>();
      for (const { slot } of active) {
        const id = slot.reader.id;
        if (notified.has(id)) continue; notified.add(id);
        const selected = selectQuotaServiceStatus(status, this.preferences.serviceComponents?.[id]);
        if (selected.stale || selected.level === 'unknown') continue;
        const prior = this.serviceBaselines.get(id);
        this.serviceBaselines.set(id, selected.level);
        if (this.preferences.serviceAlerts && prior !== undefined && prior !== selected.level) {
          const followed = this.preferences.serviceComponents?.[id];
          try { this.deps.notifyService?.({ provider: id, label: slot.reader.label, level: selected.level, url,
            components: selected.components?.filter(component => component.level !== 'operational' && (followed === undefined || followed.includes(component.id))),
            incidents: selected.incidents,
          }); }
          catch { this.notice = '系统通知暂不可用，额度卡片仍会继续更新。'; }
        }
      }
    })).then(() => { if (!this.disposed && generation === this.generation) this.emit(); }).finally(() => { this.statusPending = null; });
    this.statusPending = pending; return pending;
  }
  dispose(): void { this.pause(); this.disposed = true; }
}
