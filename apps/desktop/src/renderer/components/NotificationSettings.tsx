import { useEffect, useState } from 'react';
import { Button, Label, ListBox, Select, Skeleton, Surface } from '@heroui/react';
import { registerMessages } from 'quotern-i18n';
import { useTranslation } from 'quotern-i18n/react';
import { notificationMessages } from '../../shared/notification-messages';
import { DEFAULT_NOTIFICATION_PREFERENCES, NOTIFICATION_CATEGORIES, type NotificationPreferencePatch, type NotificationSettingsState, type NotificationSound } from '../../shared/notifications';
import { FilterSelectPopover } from './FilterMenu';
import { SettingsHelpPopover } from './SettingsHelpPopover';

registerMessages(notificationMessages);

function PreferenceSelect({ label, value, choices, disabled, onChange }: { label: string; value: string; choices: { id: string; label: string }[]; disabled: boolean; onChange(value: string): void }) {
  return <Select aria-label={label} selectedKey={value} onSelectionChange={key => { if (typeof key === 'string' && choices.some(choice => choice.id === key)) onChange(key); }} isDisabled={disabled} variant="secondary" className="w-full sm:max-w-60">
    <Label>{label}</Label><Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
    <FilterSelectPopover><ListBox>{choices.map(choice => <ListBox.Item key={choice.id} id={choice.id} textValue={choice.label}><Label>{choice.label}</Label><ListBox.ItemIndicator /></ListBox.Item>)}</ListBox></FilterSelectPopover>
  </Select>;
}

export function NotificationSettings() {
  const { t } = useTranslation();
  const [state, setState] = useState<NotificationSettingsState | null>(null);
  const [pending, setPending] = useState<string | null>(null), [error, setError] = useState(false), [feedback, setFeedback] = useState('');
  const [clearFeedback, setClearFeedback] = useState<'cleared' | 'clearFailed' | null>(null);
  const load = async () => { setError(false); try { setState(await window.tud.notifications.getState()); } catch { setError(true); } };
  useEffect(() => {
    let active = true;
    void window.tud.notifications.getState().then(value => { if (active) setState(value); }).catch(() => { if (active) setError(true); });
    const unsubscribe = window.tud.notifications.onChanged(value => { if (active) setState(value); });
    return () => { active = false; unsubscribe(); };
  }, []);
  const apply = async (patch: NotificationPreferencePatch) => {
    if (pending) return; setPending('save'); setError(false); setFeedback('');
    try { setState(await window.tud.notifications.setPreferences(patch)); } catch { setError(true); } finally { setPending(null); }
  };
  const test = async () => {
    if (pending) return; setPending('test'); setError(false); setFeedback('');
    try { const result = await window.tud.notifications.test(); if (result === 'suppressed') throw new Error('suppressed'); setFeedback(t(`notifications.${result}`)); } catch { setError(true); } finally { setPending(null); }
  };
  const preview = async () => {
    if (!state || pending) return; setPending('sound'); setError(false); setFeedback('');
    try { await window.tud.notifications.previewSound(state.preferences.sound); } catch { setError(true); } finally { setPending(null); }
  };
  const clear = async () => {
    if (pending) return; setPending('clear'); setClearFeedback(null);
    try { setState(await window.tud.notifications.clear()); setClearFeedback('cleared'); }
    catch { setClearFeedback('clearFailed'); } finally { setPending(null); }
  };
  const modes = ['off', 'background', 'always'].map(id => ({ id, label: t(`notifications.${id}`) }));
  const sounds = ['none', 'soft', 'bell'].map(id => ({ id, label: t(`notifications.${id}`) }));
  const disabled = !state || pending !== null;
  return <div className="space-y-5" data-notification-settings>
    {!state && !error && <div role="status" aria-label={t('agent.load')} className="space-y-3"><Skeleton className="h-36 w-full rounded-xl" /><Skeleton className="h-28 w-full rounded-xl" /></div>}
    {state && <>
      <Surface variant="secondary" className="space-y-4 rounded-xl p-4">
        <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-1"><h3 className="font-medium">{t('notifications.title')}</h3><SettingsHelpPopover title={t('notifications.title')}><p>{t('notifications.policyHelp')}</p></SettingsHelpPopover></div><Button variant="secondary" size="sm" className="pressable-control" isDisabled={disabled || !state.pendingCount} isPending={pending === 'clear'} onPress={() => void clear()}>{t('notifications.dismissAll')}</Button></div>
        {clearFeedback && <p role={clearFeedback === 'clearFailed' ? 'alert' : 'status'} className={`panel-arrival text-sm ${clearFeedback === 'clearFailed' ? 'text-danger' : 'text-success'}`}>{t(`notifications.${clearFeedback}`)}</p>}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">{NOTIFICATION_CATEGORIES.map(category => <PreferenceSelect key={category} label={t(`notifications.${category}`)} value={state.preferences.modes[category]} choices={modes} disabled={disabled} onChange={mode => void apply({ modes: { [category]: mode } } as NotificationPreferencePatch)} />)}</div>
      </Surface>
      <Surface variant="secondary" className="space-y-4 rounded-xl p-4">
        <div className="flex flex-wrap items-end gap-3"><PreferenceSelect label={t('notifications.sound')} value={state.preferences.sound} choices={sounds} disabled={disabled} onChange={sound => void apply({ sound: sound as NotificationSound })} /><Button variant="secondary" size="sm" className="pressable-control" isDisabled={disabled || state.preferences.sound === 'none'} isPending={pending === 'sound'} onPress={() => void preview()}>{t('notifications.preview')}</Button></div>
        <Button variant="secondary" size="sm" className="pressable-control" isDisabled={disabled || !state.supported} isPending={pending === 'test'} onPress={() => void test()}>{t('notifications.test')}</Button>
        {!state.supported && <p role="status" className="text-sm text-muted">{t('notifications.unsupported')}</p>}
        {feedback && <p role="status" className="panel-arrival text-sm text-success">{feedback}</p>}
      </Surface>
      {state.issue && <div role="alert" className="panel-arrival space-y-2 text-sm text-danger"><p>{t(`notifications.${state.issue === 'load' ? 'loadIssue' : state.issue === 'sound' ? 'soundIssue' : state.issue === 'integration' ? 'integrationIssue' : 'deliveryIssue'}`)}</p>{state.issue === 'load' && <Button variant="secondary" size="sm" className="pressable-control" isDisabled={disabled} onPress={() => void apply(DEFAULT_NOTIFICATION_PREFERENCES)}>{t('notifications.restore')}</Button>}</div>}
    </>}
    {error && <div role="alert" className="panel-arrival flex flex-wrap items-center gap-2 text-sm text-danger"><p>{t('notifications.failed')}</p>{!state && <Button size="sm" variant="tertiary" className="pressable-control" onPress={() => void load()}>{t('notifications.retry')}</Button>}</div>}
  </div>;
}
