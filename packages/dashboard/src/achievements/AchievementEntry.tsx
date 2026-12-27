import type { ComponentPropsWithRef } from 'react';
import { Link } from '@tanstack/react-router';
import { Tooltip } from '@/components/Tooltip';
import { Award, ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { useAchievements } from './AchievementProvider';
import { CHROME_LINK_CLASS_NAME } from '../components/chrome-action-styles';

export function AchievementEntry({ active, onNavigate }: { active: boolean; onNavigate: () => void }) {
  const { t } = useTranslation();
  const { snapshot } = useAchievements();
  const unread = (snapshot?.unreadIds.length ?? 0) > 0;
  return <Tooltip closeDelay={80} delay={100}>
    <Tooltip.Trigger
      aria-label={t(unread ? 'achievement.entry.unreadAria' : 'achievement.page.title')}
      className={CHROME_LINK_CLASS_NAME}
      render={props => <Link {...(props as ComponentPropsWithRef<'a'>)} role="link" to="/achievements"
        activeOptions={{ exact: true, includeSearch: false }}
        onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (active) event.preventDefault();
          else onNavigate();
        }} />}
    >
      <Award className="hidden size-4 sm:block" aria-hidden="true" />{t('achievement.page.title')}
      {unread && <span aria-hidden="true" className="absolute right-0 top-1 size-1.5 rounded-full bg-accent ring-2 ring-background" />}
    </Tooltip.Trigger>
    <Tooltip.Content placement="bottom"><p>{t(unread ? 'achievement.entry.unreadTooltip' : 'achievement.page.title')}</p></Tooltip.Content>
  </Tooltip>;
}
export function AchievementActivityLink() {
  const { t } = useTranslation();
  const { snapshot } = useAchievements();
  if (!snapshot || snapshot.summary.activeDays === 0) return null;
  return <Link to="/achievements" className="inline-flex items-center gap-1 text-xs text-muted transition-colors hover:text-accent">
    <Award size={13} aria-hidden="true" />{t('achievement.entry.activityLink', { count: snapshot.summary.activeDays })}<ArrowUpRight size={12} aria-hidden="true" />
  </Link>;
}
