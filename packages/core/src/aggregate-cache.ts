import {
  emptyLocalMetrics,
  mergeLocalMetrics,
  type LocalUsageMetrics,
} from './local-metrics.js';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { writeFileAtomicReplacing } from './atomic-file.js';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import {
  aggregateDaily,
  aggregateHourly,
  aggregateModelBreakdown,
  aggregateUsageSummary,
  resolveAggregateWindow,
} from './aggregate.js';
import { sealedDailyCachePath } from './paths.js';
import type { UsageBounds } from './usage-window.js';
import { normalizeProjectName } from './project-label.js';
import { roundCostUsd, getPricingFingerprint } from './pricing/index.js';
import {
  DEFAULT_STATS_TIMEZONE,
  localDateAndHour,
  localDateNow,
} from './timezone.js';
import type {
  DailyUsageResponse,
  DailyUsageRow,
  HourlyUsageResponse,
  HourlyUsageRow,
  ModelBreakdownResponse,
  ModelBreakdownRow,
  ProjectBreakdownRow,
  QueueBucket,
  UsageSummary,
} from './types.js';

/**
 * v9 binds each seal to the underlying absolute rows, including recovered usage.
 */
const CACHE_VERSION = 9;
/** Epoch lower bound so single-day aggregates are not clipped by statsSince. */
const EPOCH_SINCE = '1970-01-01T00:00:00.000Z';

export interface SealedModelRow {
  localMetrics?: LocalUsageMetrics;
  model: string;
  source: string;
  tokens: number;
  costUsd: number;
}

export interface SealedProjectRow {
  localMetrics?: LocalUsageMetrics;
  project: string;
  tokens: number;
  costUsd: number;
  models: SealedModelRow[];
}

/** One closed calendar day of pre-aggregated usage. */
export interface SealedDayEntry {
  fingerprint: string;
  date: string;
  daily: DailyUsageRow;
  hourly: HourlyUsageRow[];
  models: SealedModelRow[];
  projects: SealedProjectRow[];
}

interface SealedCacheFile {
  pricingFingerprint?: string;
  version: number;
  timeZone: string;
  /** Local date when sealed days were last written (`YYYY-MM-DD`). */
  sealedAsOf: string;
  days: Record<string, SealedDayEntry>;
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function emptySummary(statsSince: string): UsageSummary {
  return {
    localMetrics: emptyLocalMetrics(),
    todayLocalMetrics: emptyLocalMetrics(),
    totalTokens: 0,
    totalCostUsd: 0,
    todayTokens: 0,
    todayCostUsd: 0,
    todayUnpricedTokens: 0,
    statsSince,
    bySource: [],
  };
}

/** Collect local dates touched by buckets (for targeted reseal). */
export function touchedLocalDates(
  buckets: QueueBucket[],
  timeZone: string = DEFAULT_STATS_TIMEZONE,
): string[] {
  const dates = new Set<string>();
  for (const bucket of buckets) {
    dates.add(localDateAndHour(bucket.hour_start, timeZone).date);
  }
  return Array.from(dates).sort();
}

function buildSealedDay(
  rows: QueueBucket[],
  date: string,
  timeZone: string,
  fingerprint: string,
): SealedDayEntry | null {
  const bounds = { fromDate: date, toDate: date };
  const daily = aggregateDaily(rows, 1, EPOCH_SINCE, timeZone, bounds);
  const hourly = aggregateHourly(rows, 1, EPOCH_SINCE, timeZone, bounds);
  const breakdown = aggregateModelBreakdown(rows, 1, EPOCH_SINCE, timeZone, bounds);
  const dayRow = daily.days[0];
  if (!dayRow && hourly.hours.length === 0 && breakdown.models.length === 0) {
    return null;
  }
  return {
    date,
    fingerprint,
    daily: dayRow ?? {
      date,
      tokens: 0,
      costUsd: 0,
      localMetrics: emptyLocalMetrics(),
      models: {},
      projects: [],
    },
    hourly: hourly.hours,
    models: breakdown.models.map(
      ({ model, source, tokens, costUsd, localMetrics }) => ({
        model,
        source,
        tokens,
        costUsd,
        localMetrics,
      }),
    ),
    projects: breakdown.projects.map((p) => ({
      project: p.project,
      tokens: p.tokens,
      costUsd: p.costUsd,
      localMetrics: p.localMetrics,
      models: p.models.map(
        ({ model, source, tokens, costUsd, localMetrics }) => ({
          model,
          source,
          tokens,
          costUsd,
          localMetrics,
        }),
      ),
    })),
  };
}

function mergeModelRows(parts: SealedModelRow[]): ModelBreakdownRow[] {
  const byKey = new Map<string, SealedModelRow>();
  let totalTokens = 0;
  for (const row of parts) {
    const key = `${row.source}\0${row.model}`;
    const existing = byKey.get(key) ?? {
      model: row.model,
      source: row.source,
      tokens: 0,
      costUsd: 0,
      localMetrics: emptyLocalMetrics(),
    };
    existing.tokens += row.tokens;
    existing.costUsd += row.costUsd;
    existing.localMetrics = mergeLocalMetrics([
      existing.localMetrics ?? emptyLocalMetrics(),
      row.localMetrics ?? emptyLocalMetrics(),
    ]);
    byKey.set(key, existing);
    totalTokens += row.tokens;
  }
  return Array.from(byKey.values())
    .map((v) => ({
      model: v.model,
      source: v.source,
      tokens: v.tokens,
      costUsd: roundCostUsd(v.costUsd),
      localMetrics: v.localMetrics,
      pct: pct(v.tokens, totalTokens),
    }))
    .sort((a, b) => b.tokens - a.tokens);
}

function mergeProjectRows(parts: SealedProjectRow[]): ProjectBreakdownRow[] {
  const byProject = new Map<
    string,
    {
      project: string;
      localMetrics: LocalUsageMetrics;
      tokens: number;
      costUsd: number;
      models: Map<string, SealedModelRow>;
    }
  >();
  let totalTokens = 0;
  for (const row of parts) {
    const projectName = normalizeProjectName(row.project);
    const project = byProject.get(projectName) ?? {
      project: projectName,
      localMetrics: emptyLocalMetrics(),
      tokens: 0,
      costUsd: 0,
      models: new Map(),
    };
    project.tokens += row.tokens;
    project.costUsd += row.costUsd;
    project.localMetrics = mergeLocalMetrics([
      project.localMetrics ?? emptyLocalMetrics(),
      row.localMetrics ?? emptyLocalMetrics(),
    ]);
    for (const m of row.models) {
      const key = `${m.source}\0${m.model}`;
      const existing = project.models.get(key) ?? {
        model: m.model,
        source: m.source,
        tokens: 0,
        costUsd: 0,
        localMetrics: emptyLocalMetrics(),
      };
      existing.tokens += m.tokens;
      existing.costUsd += m.costUsd;
      existing.localMetrics = mergeLocalMetrics([
        existing.localMetrics ?? emptyLocalMetrics(),
        m.localMetrics ?? emptyLocalMetrics(),
      ]);
      project.models.set(key, existing);
    }
    byProject.set(projectName, project);
    totalTokens += row.tokens;
  }
  return Array.from(byProject.values())
    .map((v) => ({
      project: v.project,
      tokens: v.tokens,
      costUsd: roundCostUsd(v.costUsd),
      localMetrics: v.localMetrics,
      pct: pct(v.tokens, totalTokens),
      models: Array.from(v.models.values())
        .map((m) => ({
          model: m.model,
          source: m.source,
          tokens: m.tokens,
          costUsd: roundCostUsd(m.costUsd),
          localMetrics: m.localMetrics,
          pct: pct(m.tokens, v.tokens),
        }))
        .sort((a, b) => b.tokens - a.tokens),
    }))
    .sort((a, b) => b.tokens - a.tokens);
}

/**
 * Persist closed-day aggregates so sync / range switches only recompute today.
 * History (`date < today`) is sealed to disk; today stays live from BucketStore.
 */
export class AggregateCache {
  private days = new Map<string, SealedDayEntry>();
  private sealedAsOf: string | null = null;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private loadGeneration = 0;
  private persisting: Promise<void> = Promise.resolve();
  private pricingFingerprint = getPricingFingerprint();
  private dirty = false;
  private rebuildGeneration = 0;
  private scanningGeneration: number | null = null;
  private readonly timeZone: string;

  constructor(
    private readonly dataDir: string,
    timeZone: string = DEFAULT_STATS_TIMEZONE,
  ) {
    this.timeZone = timeZone;
  }

  async ensureLoaded(): Promise<void> {
    const pricing = getPricingFingerprint();
    if (this.pricingFingerprint !== pricing) {
      this.pricingFingerprint = pricing; this.days.clear(); this.sealedAsOf = null; this.loaded = false;
      this.loadGeneration++; this.loading = null;
    }
    if (this.loaded) return;
    if (this.loading) return this.loading;
    const generation = ++this.loadGeneration;
    const active = () => generation === this.loadGeneration && pricing === getPricingFingerprint();
    const load = (async () => {
      const path = sealedDailyCachePath(this.dataDir);
      if (!existsSync(path)) return;
      try {
        const raw = JSON.parse(await readFile(path, 'utf8')) as SealedCacheFile;
        if (!active() || raw.version !== CACHE_VERSION || raw.timeZone !== this.timeZone || raw.pricingFingerprint !== pricing) return;
        this.sealedAsOf = raw.sealedAsOf ?? null;
        this.days = new Map(Object.entries(raw.days ?? {}));
      } catch {
        if (active()) { this.days.clear(); this.sealedAsOf = null; }
      }
    })().finally(() => {
      if (active()) { this.loaded = true; this.loading = null; }
    });
    this.loading = load;
    return load;
  }

  private async persist(): Promise<void> {
    if (!this.dirty) return;
    const path = sealedDailyCachePath(this.dataDir);
    const generation = this.rebuildGeneration;
    const payload: SealedCacheFile = {
      pricingFingerprint: this.pricingFingerprint,
      version: CACHE_VERSION,
      timeZone: this.timeZone,
      sealedAsOf: this.sealedAsOf ?? localDateNow(this.timeZone),
      days: Object.fromEntries(this.days.entries()),
    };
    const body = `${JSON.stringify(payload)}\n`;
    const save = this.persisting.catch(() => {}).then(async () => {
      if (generation !== this.rebuildGeneration) return;
      await mkdir(dirname(path), { recursive: true });
      if (generation !== this.rebuildGeneration) return;
      await writeFileAtomicReplacing(path, body);
      if (generation === this.rebuildGeneration) this.dirty = false;
    });
    this.persisting = save;
    await save;
  }

  /** Drop sealed cache (e.g. after wiping queue). Next ensure will rebuild. */
  async clear(): Promise<void> {
    this.rebuildGeneration++;
    this.scanningGeneration = null;
    this.loadGeneration++; this.loading = null;
    this.days.clear();
    this.sealedAsOf = null;
    this.dirty = true;
    this.loaded = true;
    await this.persist();
  }

  /**
   * Seal every local date strictly before today from `rows`.
   * Used on cold start when the cache file is missing or after full reload.
   */
  async rebuildFromRows(rows: QueueBucket[]): Promise<void> {
    await this.updateSealedDays(rows);
  }

  /** Reseal changed historical dates and fill gaps when the calendar advances. */
  async onBucketsChanged(
    allRows: QueueBucket[],
    touchedBuckets: QueueBucket[] = [],
    reconcileHistory = false,
  ): Promise<void> {
    await this.updateSealedDays(allRows, touchedBuckets, reconcileHistory);
  }

  private async updateSealedDays(
    rows: QueueBucket[],
    touchedBuckets?: QueueBucket[],
    reconcileHistory = false,
  ): Promise<void> {
    // Each caller supplies a complete snapshot. If an earlier scan is still
    // unpublished, the newest snapshot must also cover that scan's changes.
    const overlapping = this.scanningGeneration !== null;
    const generation = ++this.rebuildGeneration;
    this.scanningGeneration = generation;
    const pricing = getPricingFingerprint();
    const obsolete = () => generation !== this.rebuildGeneration || pricing !== getPricingFingerprint();
    try {
      await this.ensureLoaded();
      if (obsolete()) return;
      const today = localDateNow(this.timeZone);
      const replace = !touchedBuckets || overlapping || (this.days.size === 0 && rows.length > 0);
      const fillGaps = reconcileHistory || (this.sealedAsOf !== null && this.sealedAsOf < today);
      const touched = new Set<string>();
      if (!replace && touchedBuckets) {
        for (const [index, row] of touchedBuckets.entries()) {
          const { date } = localDateAndHour(row.hour_start, this.timeZone);
          if (date < today) touched.add(date);
          if (index % 512 === 511) {
            await yieldToEventLoop();
            if (obsolete()) return;
          }
        }
      }

      const byDate = new Map<string, QueueBucket[]>();
      if (replace || fillGaps || touched.size) {
        for (const [index, row] of rows.entries()) {
          const { date } = localDateAndHour(row.hour_start, this.timeZone);
          if (date < today && (replace || reconcileHistory || touched.has(date) || (fillGaps && !this.days.has(date)))) {
            let group = byDate.get(date);
            if (!group) { group = []; byDate.set(date, group); }
            group.push(row);
          }
          if (index % 512 === 511) {
            await yieldToEventLoop();
            if (obsolete()) return;
          }
        }
      }

      if (reconcileHistory) {
        for (const date of this.days.keys()) if (!byDate.has(date)) touched.add(date);
      }
      if (replace || byDate.size || touched.size) {
        const next = replace ? new Map<string, SealedDayEntry>() : new Map(this.days);
        for (const date of touched) next.delete(date);
        for (const [date, group] of byDate) {
          const hash = createHash('sha256');
          for (const row of group) hash.update(JSON.stringify(row));
          const fingerprint = hash.digest('hex');
          if (next.get(date)?.fingerprint === fingerprint) continue;
          const entry = buildSealedDay(group, date, this.timeZone, fingerprint);
          if (entry) next.set(date, entry);
          await yieldToEventLoop();
          if (obsolete()) return;
        }
        if (replace || next.size !== this.days.size || [...next].some(([d, entry]) => this.days.get(d) !== entry)) {
          this.days = next;
          this.dirty = true;
        }
      }
      if (this.sealedAsOf !== today) {
        this.sealedAsOf = today;
        this.dirty = true;
      }
    } finally {
      if (this.scanningGeneration === generation) this.scanningGeneration = null;
    }
    await this.persist();
  }

  private currentDay?: { rows: QueueBucket[]; today: string; selected: QueueBucket[] };

  private todayRows(rows: QueueBucket[], today: string): QueueBucket[] {
    if (this.currentDay?.rows === rows && this.currentDay.today === today) return this.currentDay.selected;
    const selected = rows.filter(row => localDateAndHour(row.hour_start, this.timeZone).date === today);
    // BucketStore gives each revision a distinct, immutable array.
    if (Object.isFrozen(rows)) this.currentDay = { rows, today, selected };
    return selected;
  }

  getDaily(
    rows: QueueBucket[],
    days: number,
    statsSince: string,
    bounds?: UsageBounds,
  ): DailyUsageResponse {
    if (bounds?.fromTime || !this.days.size || (this.scanningGeneration !== null && Object.isFrozen(rows)) || this.pricingFingerprint !== getPricingFingerprint()) return aggregateDaily(rows, days, statsSince, this.timeZone, bounds);
    const { fromDate, toDate } = resolveAggregateWindow(days, statsSince, this.timeZone, bounds);
    const today = localDateNow(this.timeZone);
    const statsDate =
      /^\d{4}-\d{2}-\d{2}$/.test(statsSince)
        ? statsSince
        : localDateAndHour(statsSince, this.timeZone).date;

    const out: DailyUsageRow[] = [];
    for (const [date, entry] of this.days) {
      if (date < fromDate || date > toDate || date < statsDate || date >= today) {
        continue;
      }
      out.push(entry.daily);
    }

    const todayAgg = aggregateDaily(
      this.todayRows(rows, today),
      1,
      EPOCH_SINCE,
      this.timeZone,
      { fromDate: today, toDate: today },
    );
    if (today >= fromDate && today <= toDate && today >= statsDate) {
      out.push(...todayAgg.days);
    }

    out.sort((a, b) => a.date.localeCompare(b.date));
    return { days: out };
  }

  getHourly(
    rows: QueueBucket[],
    days: number,
    statsSince: string,
    bounds?: UsageBounds,
  ): HourlyUsageResponse {
    if (bounds?.fromTime || !this.days.size || (this.scanningGeneration !== null && Object.isFrozen(rows)) || this.pricingFingerprint !== getPricingFingerprint()) return aggregateHourly(rows, days, statsSince, this.timeZone, bounds);
    const { fromDate, toDate } = resolveAggregateWindow(days, statsSince, this.timeZone, bounds);
    const today = localDateNow(this.timeZone);
    const statsDate =
      /^\d{4}-\d{2}-\d{2}$/.test(statsSince)
        ? statsSince
        : localDateAndHour(statsSince, this.timeZone).date;

    const hours: HourlyUsageRow[] = [];
    for (const [date, entry] of this.days) {
      if (date < fromDate || date > toDate || date < statsDate || date >= today) continue;
      hours.push(...entry.hourly);
    }

    const todayAgg = aggregateHourly(
      this.todayRows(rows, today),
      1,
      EPOCH_SINCE,
      this.timeZone,
      { fromDate: today, toDate: today },
    );
    if (today >= fromDate && today <= toDate && today >= statsDate) {
      hours.push(...todayAgg.hours);
    }

    hours.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.hour - b.hour ||
        a.source.localeCompare(b.source),
    );
    return { hours, timeZone: this.timeZone };
  }

  getModelBreakdown(
    rows: QueueBucket[],
    days: number,
    statsSince: string,
    bounds?: UsageBounds,
  ): ModelBreakdownResponse {
    if (bounds?.fromTime || !this.days.size || (this.scanningGeneration !== null && Object.isFrozen(rows)) || this.pricingFingerprint !== getPricingFingerprint()) return aggregateModelBreakdown(rows, days, statsSince, this.timeZone, bounds);
    const { fromDate, toDate } = resolveAggregateWindow(days, statsSince, this.timeZone, bounds);
    const today = localDateNow(this.timeZone);
    const statsDate =
      /^\d{4}-\d{2}-\d{2}$/.test(statsSince)
        ? statsSince
        : localDateAndHour(statsSince, this.timeZone).date;

    const modelParts: SealedModelRow[] = [];
    const projectParts: SealedProjectRow[] = [];
    for (const [date, entry] of this.days) {
      if (date < fromDate || date > toDate || date < statsDate || date >= today) continue;
      modelParts.push(...entry.models);
      projectParts.push(...entry.projects);
    }

    const todayBreakdown = aggregateModelBreakdown(
      this.todayRows(rows, today),
      1,
      EPOCH_SINCE,
      this.timeZone,
      { fromDate: today, toDate: today },
    );
    if (today >= fromDate && today <= toDate && today >= statsDate) {
      for (const m of todayBreakdown.models) {
        modelParts.push({
          model: m.model,
          source: m.source,
          tokens: m.tokens,
          costUsd: m.costUsd,
          localMetrics: m.localMetrics,
        });
      }
      for (const p of todayBreakdown.projects) {
        projectParts.push({
          project: p.project,
          tokens: p.tokens,
          costUsd: p.costUsd,
          localMetrics: p.localMetrics,
          models: p.models.map(
            ({ model, source, tokens, costUsd, localMetrics }) => ({
              model,
              source,
              tokens,
              costUsd,
              localMetrics,
            }),
          ),
        });
      }
    }

    return {
      models: mergeModelRows(modelParts),
      projects: mergeProjectRows(projectParts),
    };
  }

  /**
   * Summary over collect window: sealed history totals + live today.
   * Prefer this over scanning all rows when the cache is warm.
   */
  getUsageSummary(rows: QueueBucket[], statsSince: string): UsageSummary {
    const today = localDateNow(this.timeZone);
    const statsDate =
      /^\d{4}-\d{2}-\d{2}$/.test(statsSince)
        ? statsSince
        : localDateAndHour(statsSince, this.timeZone).date;

    // If cache is empty, fall back to full scan (cold start before rebuild).
    if (this.days.size === 0 || (this.scanningGeneration !== null && Object.isFrozen(rows)) || this.pricingFingerprint !== getPricingFingerprint()) {
      return aggregateUsageSummary(rows, statsSince, this.timeZone);
    }

    const bySourceMap = new Map<
      string,
      {
        tokens: number;
        costUsd: number;
        localMetrics: LocalUsageMetrics;
        models: Map<
          string,
          { tokens: number; costUsd: number; localMetrics: LocalUsageMetrics }
        >;
      }
    >();
    let totalTokens = 0;
    let totalCostUsd = 0;

    for (const [date, entry] of this.days) {
      if (date < statsDate || date >= today) continue;
      totalTokens += entry.daily.tokens;
      totalCostUsd += entry.daily.costUsd;
      for (const m of entry.models) {
        const src = bySourceMap.get(m.source) ?? {
          tokens: 0,
          costUsd: 0,
          localMetrics: emptyLocalMetrics(),
          models: new Map<
            string,
            { tokens: number; costUsd: number; localMetrics: LocalUsageMetrics }
          >(),
        };
        src.tokens += m.tokens;
        src.costUsd += m.costUsd;
        src.localMetrics = mergeLocalMetrics([
          src.localMetrics ?? emptyLocalMetrics(),
          m.localMetrics ?? emptyLocalMetrics(),
        ]);
        const model = src.models.get(m.model) ?? {
          tokens: 0,
          costUsd: 0,
          localMetrics: emptyLocalMetrics(),
        };
        model.tokens += m.tokens;
        model.costUsd += m.costUsd;
        model.localMetrics = mergeLocalMetrics([
          model.localMetrics ?? emptyLocalMetrics(),
          m.localMetrics ?? emptyLocalMetrics(),
        ]);
        src.models.set(m.model, model);
        bySourceMap.set(m.source, src);
      }
    }

    const todaySummary = aggregateUsageSummary(
      this.todayRows(rows, today),
      statsSince,
      this.timeZone,
    );
    totalTokens += todaySummary.totalTokens;
    totalCostUsd += todaySummary.totalCostUsd;
    for (const src of todaySummary.bySource) {
      const existing = bySourceMap.get(src.source) ?? {
        tokens: 0,
        costUsd: 0,
        localMetrics: emptyLocalMetrics(),
        models: new Map<
          string,
          { tokens: number; costUsd: number; localMetrics: LocalUsageMetrics }
        >(),
      };
      existing.tokens += src.tokens;
      existing.costUsd += src.costUsd;
      existing.localMetrics = mergeLocalMetrics([
        existing.localMetrics ?? emptyLocalMetrics(),
        src.localMetrics ?? emptyLocalMetrics(),
      ]);
      for (const m of src.models) {
        const model = existing.models.get(m.model) ?? {
          tokens: 0,
          costUsd: 0,
          localMetrics: emptyLocalMetrics(),
        };
        model.tokens += m.tokens;
        model.costUsd += m.costUsd;
        model.localMetrics = mergeLocalMetrics([
          model.localMetrics ?? emptyLocalMetrics(),
          m.localMetrics ?? emptyLocalMetrics(),
        ]);
        existing.models.set(m.model, model);
      }
      bySourceMap.set(src.source, existing);
    }

    if (totalTokens === 0 && todaySummary.totalTokens === 0) {
      return emptySummary(statsSince);
    }

    const bySource = Array.from(bySourceMap.entries())
      .map(([source, v]) => ({
        source,
        tokens: v.tokens,
        costUsd: roundCostUsd(v.costUsd),
        localMetrics: v.localMetrics,
        pct: pct(v.tokens, totalTokens),
        models: Array.from(v.models.entries())
          .map(([model, m]) => ({
            model,
            tokens: m.tokens,
            costUsd: roundCostUsd(m.costUsd),
            localMetrics: m.localMetrics,
            pct: pct(m.tokens, v.tokens),
          }))
          .sort((a, b) => b.tokens - a.tokens),
      }))
      .sort((a, b) => b.tokens - a.tokens);

    return {
      localMetrics: mergeLocalMetrics([
        ...Array.from(this.days)
          .filter(([date]) => date >= statsDate && date < today)
          .map(([, entry]) => entry.daily.localMetrics ?? emptyLocalMetrics()),
        todaySummary.localMetrics ?? emptyLocalMetrics(),
      ]),
      todayLocalMetrics: todaySummary.todayLocalMetrics,
      totalTokens,
      totalCostUsd: roundCostUsd(totalCostUsd),
      todayTokens: todaySummary.todayTokens,
      todayCostUsd: todaySummary.todayCostUsd,
      todayUnpricedTokens: todaySummary.todayUnpricedTokens,
      statsSince,
      bySource,
    };
  }

  /** Test seam: sealed day count. */
  sealedDayCount(): number {
    return this.days.size;
  }

  /**
   * Closed days are not sealed for the current calendar day yet.
   * A process that stays up across midnight must seal even when sync wrote nothing;
   * otherwise yesterday stays out of the sealed cache and reads as 0.
   */
  needsCalendarSeal(): boolean {
    if (!this.loaded) return true;
    return this.sealedAsOf !== localDateNow(this.timeZone);
  }
}
