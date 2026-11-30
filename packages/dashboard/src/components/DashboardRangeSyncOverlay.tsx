import { useTranslation } from 'quotern-i18n/react';

export function DashboardRangeSyncOverlay({ visible }: { visible: boolean }) {
  const { t } = useTranslation();
  return <div className="range-refresh" data-active={visible || undefined} role="status">
    <span className="sr-only">{visible ? t('usage.page.loading') : ''}</span>
  </div>;
}
