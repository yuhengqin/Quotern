// 只测 Core 的排序、筛选、树分组和分页。完整采集和窗口交互在独立基准中测量。
import assert from 'node:assert/strict';
import { pageSessionList } from '../packages/core/dist/session-list.js';

const options = { sessions: 100000, samples: 5 };
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const key = args[i].slice(2);
  const value = Number(args[i + 1]);
  if (!args[i].startsWith('--') || !Object.hasOwn(options, key) || !Number.isSafeInteger(value) || value < 1) {
    throw Error('Invalid benchmark argument ' + args[i]);
  }
  options[key] = value;
}
const { sessions, samples } = options;
if (sessions > 1000000 || samples > 100) throw Error('Benchmark size out of range');
const elapsed = start => Number((performance.now() - start).toFixed(2));
const start = performance.now();
const rows = Array.from({ length: sessions }, (_, i) => ({
  sessionId: 'fixture-' + i, source: i % 2 ? 'claude' : 'codex', projectLabel: 'project-' + i % 137,
  model: i % 2 ? 'claude-sonnet-4' : 'gpt-5', lastActivityAt: new Date(Date.UTC(2020, 0, 1, 0, i * 2)).toISOString(),
  tokens: i % 1000 + 1, costUsd: null, costKind: 'unknown', context: null, sharePercent: null,
  billing: { service: 'fixture', mode: 'unknown', accountRef: null, evidence: 'unknown' },
}));
const totalTokens = rows.reduce((sum, row) => sum + row.tokens, 0);
const snapshot = { sessions: rows, billing: [], totalTokens, attributedTokens: totalTokens, otherTokens: 0,
  tokenTotalMismatch: false, missingSources: [], observedAt: rows.at(-1).lastActivityAt };
const prepareMs = elapsed(start);
function measure(query, expected, first) {
  const record = [];
  for (let i = 0; i < samples; i++) {
    const before = performance.now();
    const result = pageSessionList(snapshot, query);
    record.push(elapsed(before));
    assert.equal(result.pagination.totalSessions, expected);
    assert.equal(result.sessions.length, Math.min(expected, 12));
    assert.equal(result.sessions[0].sessionId, 'fixture-' + first);
    assert.equal(result.totalTokens, totalTokens);
  }
  return { matches: expected, firstMs: record[0], p95Ms: record.sort((a, b) => a - b)[Math.ceil(samples * .95) - 1] };
}
const recent = measure({ sort: 'recent' }, sessions, sessions - 1);
const project = measure({ project: 'project-0' }, Math.ceil(sessions / 137), Math.floor((sessions - 1) / 137) * 137);
console.log(JSON.stringify({ sessions, samples, totalTokens, prepareMs, recent, project, peakRssKiB: process.resourceUsage().maxRSS }));
