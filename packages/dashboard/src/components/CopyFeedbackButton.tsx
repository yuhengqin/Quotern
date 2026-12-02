import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Button } from '@heroui/react';
import { Check, Copy } from 'lucide-react';

/** Transient icon-morph state (e.g., Copy -> Check) with automatic reset. */
export function useTransientSuccess(durationMs = 2000) {
  const [succeeded, setSucceeded] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const trigger = useCallback(() => {
    setSucceeded(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setSucceeded(false);
    }, durationMs);
  }, [durationMs]);
  const reset = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    setSucceeded(false);
  }, []);
  return { succeeded, trigger, reset };
}

/** Renders an icon that morphs cleanly to a checkmark when succeeded is true. */
export function SwapIcon({
  succeeded,
  idle,
  className = 'size-3.5',
}: {
  succeeded: boolean;
  idle?: ReactNode;
  className?: string;
}) {
  return (
    <span className="icon-swap-slot" aria-hidden="true">
      {succeeded ? (
        <Check key="done" className={`icon-swap-item text-success ${className}`} />
      ) : (
        <span key="idle" className="icon-swap-item inline-flex items-center justify-center">
          {idle ?? <Copy className={className} />}
        </span>
      )}
    </span>
  );
}

/** Shared button that plays a smooth Copy -> Check feedback state and resets automatically. */
export function CopyFeedbackButton({
  onCopy,
  idleIcon,
  iconClassName = 'size-3.5',
  children,
  onPress,
  ...props
}: Omit<ComponentProps<typeof Button>, 'children'> & {
  onCopy?: () => boolean | void | Promise<boolean | void>;
  idleIcon?: ReactNode;
  iconClassName?: string;
  children?: ReactNode;
}) {
  const { succeeded, trigger } = useTransientSuccess();
  const handlePress = async (event: Parameters<NonNullable<ComponentProps<typeof Button>['onPress']>>[0]) => {
    onPress?.(event);
    if (!onCopy) {
      trigger();
      return;
    }
    const ok = await onCopy();
    if (ok !== false) trigger();
  };
  return (
    <Button {...props} onPress={event => { void handlePress(event); }}>
      <SwapIcon succeeded={succeeded} idle={idleIcon} className={iconClassName} />
      {children}
    </Button>
  );
}
