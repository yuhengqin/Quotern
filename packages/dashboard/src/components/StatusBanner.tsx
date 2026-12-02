import type { ReactNode } from 'react';
import { Alert } from '@heroui/react';
import { cn } from '../lib/utils';

export type BannerTone = 'info' | 'warn' | 'error' | 'success';

const statusByTone = {
  info: 'accent',
  warn: 'warning',
  error: 'danger',
  success: 'success',
} as const;

interface StatusBannerProps {
  tone?: BannerTone;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

/** Shared feedback banner using HeroUI's semantic status colors. */
export function StatusBanner({
  tone = 'info',
  title,
  description,
  action,
  className,
}: StatusBannerProps) {
  return (
    <Alert status={statusByTone[tone]} className={cn('panel-arrival', className)}>
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{title}</Alert.Title>
        {description && <Alert.Description>{description}</Alert.Description>}
        {action && <div className="mt-2">{action}</div>}
      </Alert.Content>
    </Alert>
  );
}
