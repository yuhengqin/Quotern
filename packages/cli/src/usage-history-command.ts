import { resolve } from 'node:path';
import { compareUsageHistory, readUsageAudit, readUsageTrace, rebuildUsageHistory, resolveDataDir } from 'quotern-core';
import type { SupportedLocale } from 'quotern-i18n';
import { cliT, CliUserError, userError } from './i18n/locale.js';
import { parseUsageArgs, readOptionValue } from './usage-args.js';
import { cleanText, money } from './usage-output.js';

type Result = Awaited<ReturnType<typeof readUsageAudit | typeof readUsageTrace | typeof compareUsageHistory | typeof rebuildUsageHistory>>;
const syntax = [
  'quotern usage audit [--all | --days N | --from YYYY-MM-DD --to YYYY-MM-DD]',
  'quotern usage trace [--limit N] [--offset N]',
  'quotern usage diff --against DIR [--limit N] [--offset N]',
  'quotern usage rebuild --target NEW_DIR',
  '[--data-dir DIR] [--json [--compact]]',
].join('\n');

function parse(args: string[], lang: SupportedLocale) {
  const action = args[0];
  const options = new Map<string, string>(), common: string[] = [];
  const paged = action === 'trace' || action === 'diff';
  const invalid = (option: string) => userError(lang, 'history.invalid', { option: cleanText(option) });
  for (let i = 1; i < args.length; i++) {
    const token = args[i]!, key = token.split('=')[0]!;
    if (token === '--json' || token === '--compact') { common.push(token); continue; }
    if (options.has(key)) throw userError(lang, 'usage.duplicate', { option: key });
    if (action !== 'rebuild' && token === '--all') { options.set(key, 'true'); continue; }
    const passthrough = key === '--data-dir' || key === '--format' || (action !== 'rebuild' && ['--days', '--from', '--to', '--source', '--project', '--model'].includes(key));
    const page = paged && ['--limit', '--offset'].includes(key);
    if (!passthrough && !page && !(action === 'diff' && key === '--against' || action === 'rebuild' && key === '--target')) throw invalid(key);
    const { value, nextIndex } = readOptionValue(args, i, key, lang);
    i = nextIndex;
    if (passthrough) { common.push(key + '=' + value); continue; }
    if (page && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || key === '--limit' && (Number(value) < 1 || Number(value) > 1000))) throw invalid(key);
    options.set(key, value);
  }
  if (action === 'diff' && !options.has('--against')) throw invalid('--against');
  if (action === 'rebuild' && !options.has('--target')) throw invalid('--target');
  const parsed = parseUsageArgs([...common, '--lang', lang]);
  if (parsed.format === 'csv') throw invalid('--format');
  const { period: _period, ...selection } = parsed.query;
  const all = options.has('--all');
  if (all && (selection.days || selection.fromDate)) throw invalid('--all');
  return { action, dataDir: parsed.dataDir ? resolve(parsed.dataDir) : resolveDataDir(), format: parsed.format, compact: parsed.compact,
    query: { ...selection, all }, page: { limit: Number(options.get('--limit') ?? 100), offset: Number(options.get('--offset') ?? 0) },
    target: options.get('--target'), against: options.get('--against') };
}

function human(result: Result, lang: SupportedLocale) {
  const t = (key: string, params?: Record<string, unknown>) => cliT(lang, 'history.' + key, params);
  const signed = (value: number) => new Intl.NumberFormat(lang, { signDisplay: 'exceptZero' }).format(value);
  const position = (file: string, line: number) => cleanText(file) + '#' + line;
  const reason = (key: string) => t('change.' + key);
  if ('target' in result) return t('rebuilt', { target: cleanText(result.target), rows: result.rows, corrected: result.correctedTotals,
    moved: result.movedRows, issues: result.issues.count, tokens: result.summary.tokens });
  const audit = 'after' in result ? result.after : result;
  const lines = [audit.fromDate + ' – ' + audit.toDate + ' · ' + audit.timeZone,
    t('summary', { tokens: audit.summary.tokens, buckets: audit.buckets, cost: money(audit.summary.knownCostUsd, lang),
      unpriced: audit.summary.costExplanation.unpricedTokens, session: audit.attribution.withSessionTokens, account: audit.attribution.withAccountTokens })];
  if (audit.coverage.limited) lines.push(t('limited', { since: audit.coverage.collectSince }));
  for (const item of 'before' in result ? [result.before, result.after] : [audit]) {
    if ('before' in result) lines.push(item === result.before ? t('before') : t('after'));
    if (!item.complete) lines.push(t('incomplete'));
    lines.push(t('issues', { count: item.issues.count }));
    for (const issue of item.issues.examples) {
      const at = issue.file ? position(issue.file, issue.line ?? 1) : cleanText(issue.bucketKey);
      lines.push('  ' + [issue.code, at, issue.stored === undefined ? '' : issue.stored + ' → ' + issue.calculated].join(' ').trim());
    }
  }
  if ('changes' in result) {
    lines.push(t('delta', { tokens: signed(result.delta.tokens), cost: money(result.delta.knownCostUsd, lang), unpriced: signed(result.delta.unpricedTokens) }));
    for (const row of result.changes) lines.push([row.hourStart, row.source, row.collector, row.model, row.project,
      signed(row.deltaTokens), money(row.deltaKnownCostUsd, lang), row.reasons.map(reason).join(', ')].map(cleanText).join('\t'));
  }
  if ('records' in result) {
    for (const row of result.records) {
      lines.push(cleanText(row.key));
      for (const rev of row.revisions) lines.push('  ' + [position(rev.file, rev.line), t('revision.' + rev.kind), rev.tokens,
        signed(rev.deltaTokens), rev.changes.map(reason).join(', ')].join('\t'));
    }
  }
  if ('pagination' in result) lines.push(t('page', result.pagination));
  return lines.join('\n');
}

export async function runUsageHistoryCommand(args: string[], lang: SupportedLocale) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(syntax + '\n' + cliT(lang, 'history.help'));
    return;
  }
  const opt = parse(args, lang);
  try {
    const result = opt.action === 'rebuild' ? await rebuildUsageHistory(opt.dataDir, resolve(opt.target!))
      : opt.action === 'diff' ? await compareUsageHistory(resolve(opt.against!), opt.dataDir, opt.query, opt.page)
      : opt.action === 'trace' ? await readUsageTrace(opt.dataDir, opt.query, opt.page)
      : await readUsageAudit(opt.dataDir, opt.query);
    console.log(opt.format === 'json' ? JSON.stringify(result, null, opt.compact ? 0 : 2) : human(result, lang));
  } catch (error) {
    if (error instanceof CliUserError) throw error;
    const detail = error instanceof Error ? error.message : '';
    const code = /^(?:USAGE_|BACKUP_|RECOVERY_)/.test(detail) ? cleanText(detail)
      : (error as NodeJS.ErrnoException).code ?? (error instanceof SyntaxError ? 'INVALID_JSON' : 'INVALID_HISTORY');
    throw userError(lang, 'history.failed', { code });
  }
}
