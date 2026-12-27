import { useEffect } from 'react';
import { useTranslation } from 'quotern-i18n/react';
import '../i18n/insights-messages';

export const pageTitles: Record<string, string> = {
  '/dashboard': 'usage.page.overview',
  '/sessions': 'usage.activity.pageTitle',
  '/tasks': 'analysis.tasks',
  '/subscriptions': 'analysis.quota',
  '/performance': 'insights.performance',
  '/pricing': 'shell.pricing',
  '/achievements': 'achievement.page.title',
};

export function usePageTitle(pathname: string, settingsOpen: boolean) {
  const { t } = useTranslation();
  const key = settingsOpen ? 'shell.settings' : pageTitles[pathname];
  const title = key ? t(key) + ' · Quotern' : 'Quotern';
  useEffect(() => { document.title = title; }, [title]);
}
