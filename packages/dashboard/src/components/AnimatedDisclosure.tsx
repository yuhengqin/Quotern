import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '../lib/utils';

/**
 * Smooth grid-rows disclosure container.
 * Mounts lazily on first open or animates in place without layout-thrashing height transitions.
 */
export function AnimatedDisclosure({
  open,
  children,
  className,
  innerClassName,
  unmountWhenClosed = false,
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
  innerClassName?: string;
  unmountWhenClosed?: boolean;
}) {
  const [rendered, setRendered] = useState(open);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!unmountWhenClosed || !rendered) return;
    const node = rootRef.current;
    const noTransition = (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      || (node ? getComputedStyle(node).transitionDuration.split(',').every(part => Number.parseFloat(part) === 0) : false);
    if (noTransition) {
      setRendered(false);
      return;
    }
    const fallback = window.setTimeout(() => setRendered(false), 240);
    return () => window.clearTimeout(fallback);
  }, [open, unmountWhenClosed, rendered]);

  if (!open && unmountWhenClosed && !rendered) return null;

  return (
    <div
      ref={rootRef}
      className={cn('disclosure-panel', className)}
      data-open={open ? 'true' : 'false'}
      aria-hidden={!open}
      inert={!open || undefined}
      onTransitionEnd={event => {
        if (!open && unmountWhenClosed && event.target === event.currentTarget && event.propertyName === 'grid-template-rows') {
          setRendered(false);
        }
      }}
    >
      <div className={cn('disclosure-panel__inner', innerClassName)}>
        {(!unmountWhenClosed || rendered || open) && children}
      </div>
    </div>
  );
}
