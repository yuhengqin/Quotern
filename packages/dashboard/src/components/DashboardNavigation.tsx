import { Link } from '@tanstack/react-router';
import { Activity, CircleDollarSign, History, ListChecks, Gauge } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { AchievementEntry } from '../achievements/AchievementEntry';
import { isDemoMode } from '@/lib/demo-runtime';
import { createTaskSearch } from '../lib/task-page';
import { createPerformanceSearch } from '../lib/performance-page';
import { createSessionPageSearch, type SessionScope } from '../lib/session-page';
import { CHROME_LINK_CLASS_NAME } from './chrome-action-styles';
import '../i18n/insights-messages';

export function DashboardNavigation({ local, scope }: { local: boolean; scope?: SessionScope }) {
  const { t } = useTranslation();
  const analysis = local && !isDemoMode() && typeof window !== 'undefined'
    && (['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname) || 'tud' in window);
  return <nav className="flex min-w-0 flex-wrap items-center gap-1">
    {local && scope && <Link className={CHROME_LINK_CLASS_NAME} to="/sessions" search={createSessionPageSearch(scope)}>
      <History className="hidden size-4 sm:block" aria-hidden />{t('usage.activity.pageTitle')}
    </Link>}
    {analysis && <Link className={CHROME_LINK_CLASS_NAME} to="/tasks" search={createTaskSearch(scope)}>
      <ListChecks className="hidden size-4 sm:block" aria-hidden />{t('analysis.tasks')}
    </Link>}
    {analysis && <Link className={CHROME_LINK_CLASS_NAME} to="/subscriptions">
      <Gauge className="hidden size-4 sm:block" aria-hidden />{t('analysis.quota')}
    </Link>}
    {local && <Link className={CHROME_LINK_CLASS_NAME} to="/performance" search={createPerformanceSearch(scope)}>
      <Activity className="hidden size-4 sm:block" aria-hidden />{t('insights.performance')}
    </Link>}
    <Link className={CHROME_LINK_CLASS_NAME} to="/pricing" search={{ q: '' }}>
      <CircleDollarSign className="hidden size-4 sm:block" aria-hidden />{t('shell.pricing')}
    </Link>
    <AchievementEntry />
  </nav>;
}
