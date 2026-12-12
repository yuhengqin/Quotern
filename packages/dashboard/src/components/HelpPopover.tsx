import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button, Popover } from '@heroui/react';
import { PreviewTrigger } from 'react-aria-components';
import { CircleHelp } from 'lucide-react';
import { useInteractOutside } from 'react-aria';
import { useTranslation } from 'quotern-i18n/react';
import { cn } from '../lib/utils';
import { isTopmostPopover } from '../lib/overlay-dismiss';

/**
 * 完整的按需说明：可包含有信息价值的标题、多段正文、列表、链接和展开内容。
 * 支持自定义触发器；悬停/聚焦/长按打开，移入浮层可继续阅读与操作，不抢焦点。
 * 简短、无交互的提示使用 Tooltip；常规问号入口使用下方的 HelpPopover 包装。
 */
export function HelpPopup({ title, showTitle = true, children, trigger, isOpen, onOpenChange }: {
  title: string;
  showTitle?: boolean;
  children: ReactNode;
  trigger: ReactNode | ((open: () => void) => ReactNode);
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = isOpen ?? localOpen;
  const changeOpen = useCallback((next: boolean) => {
    setLocalOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);
  // A quick click can open the help before the hover timer fires. After dismissal
  // ignore that pending preview until the next interaction with the trigger.
  const dismissed = useRef(false);
  const allowPreview = () => { dismissed.current = false; };
  const dismiss = useCallback(() => {
    dismissed.current = true;
    changeOpen(false);
  }, [changeOpen]);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  useInteractOutside({
    ref: contentRef,
    isDisabled: !open,
    onInteractOutside: event => {
      if (!anchorRef.current?.contains(event.target as Node)) dismiss();
    },
  });
  useEffect(() => {
    if (!open) return;
    const ownerDocument = anchorRef.current?.ownerDocument;
    const onScroll = (event: Event) => {
      const anchor = anchorRef.current;
      if (anchor && event.target instanceof Node && event.target.contains(anchor)) dismiss();
    };
    // Hover does not move focus, so Escape may originate outside this overlay.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !isTopmostPopover(contentRef.current)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (contentRef.current?.contains(ownerDocument?.activeElement ?? null)) {
        anchorRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
      }
      dismiss();
    };
    ownerDocument?.addEventListener('scroll', onScroll, true);
    ownerDocument?.addEventListener('keydown', onKeyDown, true);
    return () => {
      ownerDocument?.removeEventListener('scroll', onScroll, true);
      ownerDocument?.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, dismiss]);
  return <span ref={anchorRef} className="inline-flex shrink-0 align-middle"
    onPointerEnter={allowPreview} onPointerDownCapture={allowPreview} onFocusCapture={allowPreview}>
    <PreviewTrigger delay={150} closeDelay={150} isOpen={open} onOpenChange={next => {
      if (!next || !dismissed.current) changeOpen(next);
    }}>
      {typeof trigger === 'function' ? trigger(() => changeOpen(true)) : trigger}
      {/* An exiting hover preview can otherwise reappear at (0, 0) on the next pointer move. */}
      {open && <Popover.Content ref={contentRef} isNonModal maxHeight={448} placement="bottom start" offset={8} aria-label={showTitle ? undefined : title} aria-labelledby={showTitle ? headingId : undefined} className={cn('help-popup', !showTitle && 'help-popup--plain')}>
        {showTitle && <h2 id={headingId} className="help-popup__title">{title}</h2>}
        <div className="help-popup__content">{children}</div>
      </Popover.Content>}
    </PreviewTrigger>
  </span>;
}

/**
 * HelpPopup 的独立帮助图标入口，内容场景和交互与 HelpPopup 相同。
 * 默认省略重复标题并使用深色紧凑样式；标题补充新信息时才启用 showTitle。
 * title 始终用于无障碍命名，隐藏可见标题不应删除该参数。
 */
export function HelpPopover({ title, showTitle = false, children, ariaLabel, icon, triggerClassName }: {
  title: string;
  /** Only show headings that add information beyond the adjacent label. */
  showTitle?: boolean;
  children: ReactNode;
  ariaLabel?: string;
  icon?: ReactNode;
  triggerClassName?: string;
}) {
  const { t } = useTranslation();
  const label = ariaLabel ?? t('usage.session.helpAria', { label: title });
  return <HelpPopup title={title} showTitle={showTitle} trigger={open => <Button aria-label={label} onPress={open} isIconOnly size="sm" variant="ghost" className={cn('size-6 min-h-6 min-w-6 shrink-0 cursor-help p-0 text-muted data-[hovered]:bg-transparent data-[hovered]:text-accent', triggerClassName)}>
    {icon ?? <CircleHelp aria-hidden className="size-3.5" />}
  </Button>}>{children}</HelpPopup>;
}
