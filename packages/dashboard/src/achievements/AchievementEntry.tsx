import type { ComponentPropsWithRef, MouseEvent, ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { Tooltip } from '@/components/Tooltip';
import { Award, ArrowUpRight } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { useAchievements } from './AchievementProvider';

export function AchievementEntry({ children, onClick }: { children: ReactNode; onClick: (event: MouseEvent) => void }) {
  const { t } = useTranslation();
  const { snapshot } = useAchievements();
  const unread = (snapshot?.unreadIds.length ?? 0) > 0;
  const link = (props?: ComponentPropsWithRef<'a'>) => <Link {...props} role="link" to="/achievements"
    activeOptions={{ exact: true, includeSearch: false }} className="section-link" onClick={onClick}
    aria-label={unread ? t('achievement.entry.unreadAria') : undefined}>
    {children}
    {unread && <span aria-hidden="true" className="absolute right-0.5 top-2 size-1.5 rounded-full bg-accent" />}
  </Link>;
  return unread ? <Tooltip>
    <Tooltip.Trigger render={props => link(props as ComponentPropsWithRef<'a'>)}>{children}</Tooltip.Trigger>
    <Tooltip.Content>{t('achievement.entry.unreadTooltip')}</Tooltip.Content>
  </Tooltip> : link();
}

export function AchievementActivityLink() {
  const { t } = useTranslation();
  const { snapshot } = useAchievements();
  if (!snapshot || snapshot.summary.activeDays === 0) return null;
  return <Link to="/achievements" className="inline-flex items-center gap-1 text-xs text-muted transition-colors hover:text-accent">
    <Award size={13} aria-hidden="true" />{t('achievement.entry.activityLink', { count: snapshot.summary.activeDays })}<ArrowUpRight size={12} aria-hidden="true" />
  </Link>;
}
