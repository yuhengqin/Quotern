import { translate, type SupportedLocale } from 'quotern-i18n';

export const EMPTY_USAGE_MESSAGE = '当前时间范围暂无用量记录';
const RUNTIME_RECOVERING_MESSAGE = '本地服务正在恢复，请稍候';

export function dashboardReadingFeedback(
  base: { error: string | null; hasReading: boolean; reload: () => void },
  filtered: { error: string | null; data: unknown; retry: () => void } | null,
) {
  const baseFailed = Boolean(base.error && base.error !== EMPTY_USAGE_MESSAGE);
  return {
    message: baseFailed ? base.error : filtered?.error ?? base.error,
    stale: (baseFailed && base.hasReading) || Boolean(filtered?.error && filtered.data),
    metricsUnavailable: filtered ? !filtered.data && Boolean(filtered.error) : baseFailed && !base.hasReading,
    retry() {
      if (baseFailed) base.reload();
      if (filtered?.error) filtered.retry();
    },
  };
}

/** Keep transport error codes in diagnostics, not in user-facing feedback. */
export function usageErrorDescription(message: string, locale: SupportedLocale = 'zh-CN'): string {
  if (message === EMPTY_USAGE_MESSAGE) return translate(locale, 'usage.error.empty');
  if (message === RUNTIME_RECOVERING_MESSAGE || message === 'LOCAL_RUNTIME_NOT_READY') {
    return translate(locale, 'usage.error.recovering');
  }
  if (message.startsWith('INVALID_RANGE_DAYS')) {
    return translate(locale, 'usage.error.invalidRange');
  }
  if (message.startsWith('INVALID_DATE_RANGE')) {
    return translate(locale, 'usage.error.invalidDate');
  }
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return translate(locale, 'usage.error.network');
  }
  return translate(locale, 'usage.error.failed');
}

export function usageErrorTitle(message: string, locale: SupportedLocale = 'zh-CN'): string {
  if (message === EMPTY_USAGE_MESSAGE) return translate(locale, 'usage.error.emptyTitle');
  if (message === RUNTIME_RECOVERING_MESSAGE || message === 'LOCAL_RUNTIME_NOT_READY') {
    return translate(locale, 'usage.error.recovering');
  }
  return translate(locale, 'usage.error.failedTitle');
}
