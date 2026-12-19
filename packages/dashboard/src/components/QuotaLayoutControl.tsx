import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Card, Checkbox, Popover } from '@heroui/react';
import { ChevronDown, ChevronRight, GripVertical, MoreHorizontal, Pencil } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import { registerMessages } from 'quotern-i18n';
import type { QuotaProviderState } from 'quotern-core/quota/shared/quota';
import type { QuotaLayoutEditor } from '../hooks/useQuotaLayout';
import { useQuotaLayoutDrag } from '../hooks/useQuotaLayoutDrag';
import { FilterMenuPopover } from './FilterMenu';
import { isQuotaStatusOnly } from 'quotern-core/quota/shared/quota-presentation';
import { quotaLayoutGroups } from '../lib/quota-layout';
import './quota-layout.css';
export { orderQuotaProviders } from '../lib/quota-layout';

const rows = {
  'quota.others': ['其他渠道（{{count}}）', 'Other channels ({{count}})', 'その他のチャネル（{{count}}）', '기타 채널({{count}}개)'],
  'quota.showAll': ['查看全部渠道（{{count}}）', 'View all channels ({{count}})', 'すべてのチャネルを表示（{{count}}）', '모든 채널 보기({{count}}개)'],
  'quota.collapse': ['收起渠道', 'Collapse channels', 'チャネルを折りたたむ', '채널 접기'],
  'quota.checking': ['正在检测本机渠道…', 'Checking local channels…', 'ローカルのチャネルを確認中…', '로컬 채널 확인 중…'],
  'quota.noneConfigured': ['暂未发现已配置的渠道', 'No configured channels found', '設定済みのチャネルが見つかりません', '설정된 채널을 찾을 수 없습니다'],
  'quota.layout': ['编辑布局', 'Edit layout', 'レイアウトを編集', '레이아웃 편집'],
  'quota.compact': ['紧凑卡片', 'Compact cards', 'コンパクト表示', '간결한 카드'],
  'quota.up': ['上移', 'Move earlier', '前へ移動', '앞으로 이동'],
  'quota.down': ['下移', 'Move later', '後へ移動', '뒤로 이동'],
  'quota.first': ['移到最前', 'Move to first', '先頭へ移動', '맨 앞으로 이동'],
  'quota.moveMenu': ['移动 {{name}}', 'Move {{name}}', '{{name}} を移動', '{{name}} 이동'],
  'quota.drag': ['拖动 {{name}} 调整位置', 'Drag to move {{name}}', '{{name}} をドラッグして移動', '{{name}} 끌어서 이동'],
  'quota.hint': ['拖动卡片调整顺序，也可使用移动菜单。', 'Drag a card or use its move menu.', 'カードをドラッグするか、移動メニューを使います。', '카드를 끌거나 이동 메뉴를 사용하세요.'],
  'quota.done': ['完成', 'Done', '完了', '완료'],
  'quota.cancel': ['取消', 'Cancel', 'キャンセル', '취소'],
  'quota.saving': ['保存中…', 'Saving…', '保存中…', '저장 중…'],
  'quota.retrySave': ['重试保存', 'Retry saving', '保存を再試行', '저장 재시도'],
  'quota.layoutFailed': ['排列保存失败，请重试。', 'Could not save layout. Retry.', '配置を保存できません。再試行してください。', '배치를 저장하지 못했습니다. 다시 시도하세요.'],
  'quota.layoutSaved': ['额度排列已保存。', 'Quota layout saved.', '使用枠の配置を保存しました。', '할당량 배치를 저장했습니다.'],
  'quota.moved': ['{{name}} 已移到第 {{position}} 位，共 {{count}} 项。', '{{name}} moved to position {{position}} of {{count}}.', '{{name}} を {{count}} 件中 {{position}} 番目に移動しました。', '{{name}}을(를) {{count}}개 중 {{position}}번째로 이동했습니다.'],
};
const at = (i: number) => Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, value[i]!]));
registerMessages({ 'zh-CN': at(0), en: at(1), ja: at(2), ko: at(3) });

export function QuotaLayoutControl({ editor }: { editor: QuotaLayoutEditor }) {
  const { t } = useTranslation();
  return <>
    {editor.editing ? <>
      <p className="panel-arrival min-w-0 flex-1 text-xs text-muted">{t('quota.hint')}</p>
      <Checkbox isSelected={editor.compact} isDisabled={editor.busy} onChange={editor.setCompact} className="shrink-0 text-xs"><Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>{t('quota.compact')}</Checkbox.Content></Checkbox>
      <Button size="sm" variant="tertiary" className="pressable-control" isDisabled={editor.busy} onPress={editor.cancel}>{t('quota.cancel')}</Button>
      <Button size="sm" className="pressable-control" isPending={editor.busy} isDisabled={editor.busy} onPress={() => void editor.finish()}>{t(editor.busy ? 'quota.saving' : editor.error ? 'quota.retrySave' : 'quota.done')}</Button>
    </> : (editor.expanded || editor.primary.size !== 0) && <Button ref={editor.triggerRef} size="sm" variant="tertiary" className="pressable-control" onPress={editor.start}><Pencil size={14} aria-hidden="true" />{t('quota.layout')}</Button>}
    {editor.error && <p role="alert" className="panel-arrival w-full text-right text-xs text-danger">{t('quota.layoutFailed')}</p>}
    <span role="status" className="sr-only">{editor.announcement}</span>
  </>;
}

type QuotaLayoutControls = { handle: ReactNode; menu: ReactNode };

export function QuotaLayoutCards({ editor, navigationId, children }: { editor: QuotaLayoutEditor; navigationId?: string; children: (provider: QuotaProviderState, controls: QuotaLayoutControls | undefined, statusRow: boolean) => ReactNode }) {
  const { t } = useTranslation();
  const panelId = useId();
  const [openId, setOpenId] = useState<string | null>(null);
  const previousDialog = useRef<string | null>(null);
  const previousGroups = useRef(new Map<string, { key: string; statusOnly: boolean }>());
  const previousRects = useRef(new Map<string, DOMRect>());
  const previousOrderKey = useRef('');
  const flipAnimations = useRef(new Map<string, Animation>());
  useEffect(() => {
    const trackDialog = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; open: boolean }>).detail;
      if (typeof detail?.id !== 'string') return;
      setOpenId(current => detail.open ? detail.id : current === detail.id ? null : current);
    };
    window.addEventListener('quotern:quota-dialog', trackDialog);
    return () => window.removeEventListener('quotern:quota-dialog', trackDialog);
  }, []);
  const previousGroup = openId === null ? undefined : previousGroups.current.get(openId);
  const { primary, expanded, setExpanded } = editor;
  // Mount only the notification target for its portaled dialog. Keep the user's disclosure state.
  const foldedTarget = navigationId && !expanded && !primary.has(navigationId) ? navigationId : null;
  useEffect(() => {
    if (foldedTarget) setOpenId(foldedTarget);
  }, [foldedTarget]);
  const main: QuotaProviderState[] = [], others: QuotaProviderState[] = [];
  for (const provider of editor.ordered) {
    const folded = provider.id === openId && previousGroup
      ? previousGroup.key === 'others'
      : !editor.editing && !primary.has(provider.id);
    (folded ? others : main).push(provider);
  }
  const mountedOthers = expanded ? others : others.filter(provider => provider.id === openId);
  // Keep the same React parent while details are open or layout editing is active.
  const groups = quotaLayoutGroups(main, provider => {
    const prev = previousGroups.current.get(provider.id);
    if (editor.editing && prev) return prev.statusOnly;
    return provider.id === openId && previousGroup ? previousGroup.statusOnly : isQuotaStatusOnly(provider);
  });
  const activeGroup = previousGroup?.statusOnly && groups.find(group => group.providers.some(provider => provider.id === openId));
  const retainedKey = activeGroup ? previousGroup?.key : undefined;
  const usedKeys = new Set(retainedKey ? [retainedKey] : []);
  const stableGroups = groups.map(group => {
    if (!group.statusOnly) return group;
    if (group === activeGroup && retainedKey) return { ...group, key: retainedKey };
    let key = group.key, suffix = 0;
    while (usedKeys.has(key)) key = `${group.key}:${++suffix}`;
    usedKeys.add(key);
    return { ...group, key };
  });
  const orderKey = `${editor.compact}:${main.map(provider => provider.id).join('|')}:${expanded}`;
  useLayoutEffect(() => {
    const closedId = openId === null ? previousDialog.current : null;
    previousDialog.current = openId;
    const oldGroup = closedId && previousGroups.current.get(closedId);
    previousGroups.current = new Map(stableGroups.flatMap(group =>
      group.providers.map(provider => [provider.id, { key: group.key, statusOnly: group.statusOnly }] as const)));
    for (const provider of mountedOthers) previousGroups.current.set(provider.id, { key: 'others', statusOnly: true });
    // Moving between groups replaces the dialog's original focus target.
    if (closedId && oldGroup && oldGroup.key !== previousGroups.current.get(closedId)?.key) {
      requestAnimationFrame(() => {
        const root = editor.rootRef.current;
        if (!root || document.activeElement !== document.body) return;
        const card = root.querySelector<HTMLElement>(`[data-quota-card="${CSS.escape(closedId)}"]`);
        const target = card?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')
          ?? root.querySelector<HTMLButtonElement>('[data-quota-others]');
        target?.focus();
      });
    }
    const elements = [...(editor.rootRef.current?.querySelectorAll<HTMLElement>('[data-quota-layout-item]') ?? [])];
    const rootRect = editor.rootRef.current?.getBoundingClientRect();
    const rootLeft = rootRect?.left ?? 0;
    const rootTop = rootRect?.top ?? 0;
    const nextRects = new Map<string, DOMRect>();
    const reduced = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const orderChanged = previousOrderKey.current !== '' && previousOrderKey.current !== orderKey;
    for (const el of elements) {
      const id = el.dataset.quotaLayoutItem;
      if (!id) continue;
      const raw = el.getBoundingClientRect();
      const rect = { left: raw.left - rootLeft, top: raw.top - rootTop } as DOMRect;
      nextRects.set(id, rect);
      if (!orderChanged || reduced || el.hasAttribute('data-dragging') || typeof el.animate !== 'function') continue;
      const prev = previousRects.current.get(id);
      if (!prev) continue;
      const dx = prev.left - rect.left;
      const dy = prev.top - rect.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      flipAnimations.current.get(id)?.cancel();
      const anim = el.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0px, 0px)' }],
        { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
      );
      flipAnimations.current.set(id, anim);
      anim.addEventListener('finish', () => {
        if (flipAnimations.current.get(id) === anim) flipAnimations.current.delete(id);
      }, { once: true });
    }
    previousRects.current = nextRects;
    previousOrderKey.current = orderKey;
  });
  const onlyStatuses = groups.every(group => group.statusOnly);
  const render = (provider: QuotaProviderState, statusRow: boolean) => <QuotaLayoutItem key={provider.id} provider={provider} editor={editor} statusRow={statusRow}>{controls => children(provider, controls, statusRow)}</QuotaLayoutItem>;
  const checking = others.some(provider => provider.queriedAt === null && provider.status !== 'authorization-required');
  const toggleLabel = main.length ? 'quota.others' : expanded ? 'quota.collapse' : 'quota.showAll';
  const Indicator = expanded ? ChevronDown : ChevronRight;
  return <>
    {stableGroups.map(group => group.statusOnly
    ? <Card key={group.key} data-quota-status-group={group.key} role="group" aria-label={t('usage.quota.statusGroup')} variant="secondary" className={`grid min-w-0 self-start gap-1 overflow-visible p-1 ${onlyStatuses || group.providers.length > 4 ? 'col-span-full grid-cols-subgrid' : ''}`.trim()}>{group.providers.map(provider => render(provider, true))}</Card>
    : render(group.providers[0], false))}
    {others.length > 0 && <>
      <div className="col-span-full flex flex-wrap items-center gap-x-2">
        {!main.length && !expanded && <span role="status" className="text-sm text-muted">{t(checking ? 'quota.checking' : 'quota.noneConfigured')}</span>}
        <Button size="sm" variant="tertiary" className="pressable-control" data-quota-others
          aria-expanded={expanded} aria-controls={panelId} onPress={() => setExpanded(!expanded)}>
          <Indicator aria-hidden="true" size={15} />
          {t(toggleLabel, { count: others.length })}
        </Button>
      </div>
      <div id={panelId} hidden={!expanded} className={expanded ? 'contents' : undefined}>
        {mountedOthers.length > 0 && <Card data-quota-status-group="others" role="group" aria-label={t('quota.others', { count: others.length })}
          variant="secondary" className="panel-arrival col-span-full grid min-w-0 grid-cols-subgrid self-start gap-1 overflow-visible p-1">
          {mountedOthers.map(provider => render(provider, true))}
        </Card>}
      </div>
    </>}
  </>;
}

function QuotaLayoutItem({ editor, provider, children, statusRow }: { editor: QuotaLayoutEditor; provider: QuotaProviderState; statusRow: boolean; children: (controls: QuotaLayoutControls | undefined) => ReactNode }) {
  const { t } = useTranslation(), [menuOpen, setMenuOpen] = useState(false);
  const drag = useQuotaLayoutDrag(provider.id, editor);
  const index = editor.ordered.findIndex(item => item.id === provider.id);
  const name = [provider.label, provider.profileLabel].filter(Boolean).join(' · ');
  const target = editor.dropTarget?.id === provider.id ? editor.dropTarget : null;
  const move = (action: 'first' | 'up' | 'down') => {
    const destination = action === 'first' ? editor.ordered[0] : editor.ordered[index + (action === 'up' ? -1 : 1)];
    if (destination) editor.move(provider.id, destination.id, action === 'down' ? 'after' : 'before');
    setMenuOpen(false);
    editor.focusItem(provider.id);
  };
  const controls = editor.editing ? {
    handle: <button ref={drag.handleRef} type="button" data-quota-action data-quota-drag-handle aria-label={t('quota.drag', { name })} title={t('quota.drag', { name })}
      disabled={editor.busy} className="quota-drag-handle"
      onClick={event => { event.stopPropagation(); if (!drag.suppressClick.current) setMenuOpen(true); }}
      onKeyDown={event => {
        if (event.key === 'Escape' && !editor.dragOwner.current) { event.preventDefault(); editor.cancel(); }
        if (['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          if (event.key === 'End') { const last = editor.ordered.at(-1); if (last) editor.move(provider.id, last.id, 'after'); editor.focusItem(provider.id); }
          else move(event.key === 'Home' ? 'first' : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? 'up' : 'down');
        }
      }}><GripVertical size={16} aria-hidden="true" /></button>,
    menu: <Popover isOpen={menuOpen} onOpenChange={setMenuOpen}><Button data-quota-action size="sm" variant="tertiary" isIconOnly isDisabled={editor.busy} aria-label={t('quota.moveMenu', { name })}><MoreHorizontal size={16} aria-hidden="true" /></Button>
      <FilterMenuPopover className="w-40" header={<Popover.Heading className="sr-only">{t('quota.moveMenu', { name })}</Popover.Heading>}>
        <div className="flex flex-col gap-1 p-1">{(['first', 'up', 'down'] as const).map(action => <Button key={action} size="sm" variant="ghost" className="justify-start" isDisabled={editor.busy || (action === 'down' ? index === editor.ordered.length - 1 : index === 0)} onPress={() => move(action)}>{t(`quota.${action}`)}</Button>)}</div>
      </FilterMenuPopover></Popover>,
  } : undefined;
  return <div ref={drag.itemRef} data-quota-layout-item={provider.id} data-editing={editor.editing || undefined} data-status-row={statusRow || undefined} data-dragging={Boolean(drag.offset) || undefined} data-compact={statusRow || editor.compact || undefined} className="quota-layout-item" onPointerDown={drag.onPointerDown}
    onClickCapture={event => { if (drag.suppressClick.current) { event.preventDefault(); event.stopPropagation(); } }}>
    <div className="quota-layout-preview" style={drag.offset ? { transform: `translate(${drag.offset.x}px, ${drag.offset.y}px)`, pointerEvents: 'none' } : undefined}>{children(controls)}</div>
    {target && <span aria-hidden="true" data-quota-drop-indicator data-axis={target.axis} data-placement={target.placement} className="quota-drop-indicator" />}
  </div>;
}
