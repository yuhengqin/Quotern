import { Link } from '@tanstack/react-router';
import { Activity, CircleDollarSign, History } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { AchievementEntry } from '../achievements/AchievementEntry';
import { createPerformanceSearch } from '../lib/performance-page';
import { createSessionPageSearch, type SessionScope } from '../lib/session-page';
import { CHROME_LINK_CLASS_NAME } from './chrome-action-styles';
import '../i18n/insights-messages';

export function DashboardNavigation({ local, scope }: { local: boolean; scope?: SessionScope }) {
  const { t } = useTranslation();
  return <nav className="flex min-w-0 flex-wrap items-center gap-1">
    {local && scope && <Link className={CHROME_LINK_CLASS_NAME} to="/sessions" search={createSessionPageSearch(scope)}>
      <History className="hidden size-4 sm:block" aria-hidden />{t('usage.activity.pageTitle')}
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
