import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Button } from '@heroui/react';

type ButtonProps = ComponentProps<typeof Button>;

/**
 * Two-step inline confirmation for destructive actions.
 * Keeps the primary button calm, expands Confirm/Cancel inline, and restores focus on Escape/Cancel.
 */
export function InlineConfirmAction({
  label,
  confirmLabel,
  cancelLabel,
  onConfirm,
  isDisabled = false,
  isPending = false,
  size = 'sm',
  variant = 'tertiary',
  confirmVariant = 'danger',
  className,
  icon,
  ariaLabel,
}: {
  label: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void | Promise<void>;
  isDisabled?: boolean;
  isPending?: boolean;
  size?: ButtonProps['size'];
  variant?: ButtonProps['variant'];
  confirmVariant?: ButtonProps['variant'];
  className?: string;
  icon?: ReactNode;
  ariaLabel?: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  useEffect(() => {
    if (confirming) {
      confirmRef.current?.focus({ preventScroll: true });
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [confirming]);

  useEffect(() => {
    if (isDisabled && confirming) setConfirming(false);
  }, [isDisabled, confirming]);

  const cancel = () => {
    restoreFocus.current = true;
    setConfirming(false);
  };

  if (confirming) {
    return (
      <span
        className="chip-arrival inline-flex flex-wrap items-center gap-1"
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }
        }}
      >
        <Button
          ref={confirmRef}
          size={size}
          variant={confirmVariant}
          isPending={isPending}
          isDisabled={isDisabled || isPending}
          onPress={() => {
            setConfirming(false);
            void onConfirm();
          }}
        >
          {confirmLabel}
        </Button>
        <Button size={size} variant="ghost" isDisabled={isPending} onPress={cancel}>
          {cancelLabel}
        </Button>
      </span>
    );
  }

  return (
    <Button
      ref={triggerRef}
      size={size}
      variant={variant}
      className={className}
      aria-label={ariaLabel}
      isDisabled={isDisabled}
      isPending={isPending}
      onPress={() => setConfirming(true)}
    >
      {icon}
      {label}
    </Button>
  );
}
