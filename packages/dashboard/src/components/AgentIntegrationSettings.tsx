import { useEffect, useState } from 'react';
import { Button, Checkbox, Skeleton, Surface } from '@heroui/react';
import { ChevronRight } from 'lucide-react';
import type { AgentFeature, AgentPreferences } from 'quotern-core';
import { useTranslation } from 'quotern-i18n/react';
import { registerMessages } from 'quotern-i18n';
import { request } from '@/lib/api';
import { isDemoMode } from '@/lib/demo-runtime';
import { CopyFeedbackButton } from './CopyFeedbackButton';
import { InlineConfirmAction } from './InlineConfirmAction';
import { agentMessages } from '../i18n/agent-messages';
import '../i18n/quota-experience-messages';
registerMessages(agentMessages);

export interface AgentSettingsState { token: string; preferences: AgentPreferences; agents: Record<'claude' | 'codex', { installed: boolean; target: string }>; isolated: boolean; windowStart?: { provider: string; reason: string; last: { at: number; outcome: string } | null }[] }
export function agentAction<T>(token: string, body: Record<string, unknown>): Promise<T> {
  return request<T>('/functions/tud-agent', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Quotern-Agent-Action': token }, body: JSON.stringify(body) });
}
export function AgentIntegrationSettings() {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<AgentSettingsState | null>(null), [pending, setPending] = useState(false), [error, setError] = useState(false), [feedback, setFeedback] = useState('');
  const [plugin, setPlugin] = useState<{ command: string } | null>(null);
  const load = async () => { setError(false); try { setState(await request<AgentSettingsState>('/functions/tud-agent')); } catch { setError(true); } };
  useEffect(() => { if (!isDemoMode()) void load(); }, []);
  if (isDemoMode()) return null;
  const change = async (body: Record<string, unknown>) => {
    if (!state || pending) return;
    setPending(true); setError(false); setFeedback('');
    try { setState(await agentAction<AgentSettingsState>(state.token, body)); setFeedback(t('agent.saved')); } catch { setError(true); } finally { setPending(false); }
  };
  const prepare = async () => {
    if (!state || pending) return; setPending(true); setError(false);
    try { setPlugin(await agentAction(state.token, { action: 'plugin' })); } catch { setError(true); } finally { setPending(false); }
  };
  const check = (key: AgentFeature) => <Checkbox key={key} isSelected={state?.preferences[key] ?? false} isDisabled={!state} isReadOnly={pending} onChange={selected => { void change({ action: 'preferences', patch: { [key]: selected } }); }}><Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>{t(`agent.${key}`)}</Checkbox.Content></Checkbox>;
  return <Surface variant="secondary" className="space-y-4 rounded-xl p-4" data-agent-settings>
    <h3 className="font-medium">{t('agent.title')}</h3>
    {!state && !error && <div role="status" aria-label={t('agent.load')} className="space-y-2.5"><Skeleton className="h-5 w-48 rounded-md" /><Skeleton className="h-5 w-56 rounded-md" /><Skeleton className="h-5 w-44 rounded-md" /></div>}
    <div className="flex flex-col gap-3">{(['quotaHints', 'tokenSaver', 'beginner', 'handoff', 'claudePane', 'glossary'] as const).map(check)}</div>
    <details className="group/details text-sm text-muted"><summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"><ChevronRight className="chevron-indicator size-4 shrink-0 group-open/details:rotate-90" aria-hidden />{t('agent.details')}</summary><div className="space-y-2 pt-2"><p>{t('agent.optional')}</p><p>{t('agent.pluginHelp')}</p></div></details>
    <div className="space-y-3 border-t border-separator pt-3"><h4 className="text-sm font-medium">{t('agent.hooks')}</h4>
      {state && (['claude', 'codex'] as const).map(agent => <div key={agent} className="flex flex-wrap items-center gap-2 text-sm"><span className="min-w-20">{agent === 'claude' ? 'Claude Code' : 'Codex'}</span><span className="min-w-12 flex-1 text-muted">{t(state.agents[agent].installed ? 'agent.installed' : 'agent.notInstalled')}</span>{state.agents[agent].installed ? <><Button size="sm" variant="ghost" className="pressable-control" isDisabled={pending} onPress={() => void change({ action: 'installation', agent, installed: true })}>{t('experience.updateHooks')}<span className="sr-only"> {agent}</span></Button><InlineConfirmAction label={t('agent.remove')} ariaLabel={`${t('agent.remove')} ${agent}`} confirmLabel={t('usage.common.confirm')} cancelLabel={t('usage.common.cancel')} size="sm" variant="secondary" className="pressable-control" isDisabled={pending} isPending={pending} onConfirm={() => change({ action: 'installation', agent, installed: false })} /></> : <Button size="sm" variant="secondary" className="pressable-control" isPending={pending} onPress={() => { void change({ action: 'installation', agent, installed: true }); }}>{t('agent.install')}</Button>}</div>)}
      <p className="text-xs text-muted">{t('agent.trust')}</p>{state?.isolated && <p className="text-xs text-muted">{t('agent.isolated')}</p>}
      <Button size="sm" variant="secondary" className="pressable-control" isDisabled={!state} isPending={pending} onPress={() => { void prepare(); }}>{t('agent.preparePlugin')}</Button>
      {plugin && <div className="panel-arrival space-y-2 text-sm"><p>{t('agent.pluginReady')}</p><pre className="whitespace-pre-wrap break-all rounded-lg bg-default p-2 text-xs">{plugin.command}</pre><CopyFeedbackButton size="sm" variant="tertiary" className="pressable-control" iconClassName="size-3.5" onCopy={async () => { try { await navigator.clipboard.writeText(plugin.command); setFeedback(t('agent.copied')); return true; } catch { setError(true); return false; } }}>{t('agent.copy')}</CopyFeedbackButton></div>}
    </div>
    <details className="group/window space-y-3 border-t border-separator pt-3 text-sm"><summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"><ChevronRight className="chevron-indicator size-4 shrink-0 group-open/window:rotate-90" aria-hidden />{t('agent.claudeWindowStart')} / Codex</summary><p className="mt-3 text-muted">{t('agent.windowHelp')}</p><div className="mt-3 flex flex-col gap-3">{check('claudeWindowStart')}{check('codexWindowStart')}</div>{state?.windowStart?.map(row => <div key={row.provider} className="space-y-1 text-xs"><p>{row.provider === 'claude' ? 'Claude Code' : 'Codex'} · {t(`experience.${row.reason}`)}</p>{row.last && <p className="text-muted">{new Date(row.last.at * 1000).toLocaleString(i18n.resolvedLanguage)} · {t(`experience.${row.last.outcome}`)}</p>}</div>)}<Button size="sm" variant="ghost" className="pressable-control" isDisabled={pending} onPress={() => void load()}>{t('usage.quota.refresh')}</Button></details>
    {feedback && <p role="status" className="panel-arrival text-sm text-success">{feedback}</p>}
    {error && <div role="alert" className="panel-arrival flex flex-wrap items-center gap-2 text-sm text-danger"><span>{t('agent.failed')}</span><Button size="sm" variant="tertiary" className="pressable-control" onPress={() => { void load(); }}>{t('agent.retry')}</Button></div>}
  </Surface>;
}
