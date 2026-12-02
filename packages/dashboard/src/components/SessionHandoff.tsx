import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Button, Label, TextArea, TextField } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import { request } from '@/lib/api';
import { isDemoMode } from '@/lib/demo-runtime';
import { agentAction, type AgentSettingsState } from './AgentIntegrationSettings';
import { CopyFeedbackButton } from './CopyFeedbackButton';
import { InlineConfirmAction } from './InlineConfirmAction';

const errorMessages: Record<string, string> = {
  SESSION_DIRECTORY_UNAVAILABLE: 'agent.handoffDirectoryUnavailable',
  AGENT_TRANSCRIPT_UNAVAILABLE: 'agent.handoffTranscriptUnavailable',
  AGENT_INVALID_CONFIG: 'agent.handoffConfigInvalid',
  AGENT_LOCAL_ONLY: 'agent.handoffLocalOnly',
  AGENT_FORBIDDEN: 'agent.handoffExpired',
  AGENT_INVALID_HANDOFF: 'agent.handoffTooLong',
};

export function SessionHandoff({ source, sessionId }: { source: string; sessionId: string }) {
  const { t } = useTranslation();
  const [text, setText] = useState<string | null>(null), [pending, setPending] = useState(false), [feedback, setFeedback] = useState(''), [error, setError] = useState('');
  if (isDemoMode() || !['claude', 'codex'].includes(source)) return null;
  const run = async (action: 'preview' | 'handoff', value = text) => {
    if (pending) return;
    setPending(true); setError(''); setFeedback('');
    try {
      const state = await request<AgentSettingsState>('/functions/tud-agent');
      const result = await agentAction<{ text: string }>(state.token, { action, source, sessionId, ...(action === 'handoff' ? { text: value } : {}) });
      if (action === 'preview') setText(result.text); else setFeedback(t('agent.saved'));
    } catch (cause) { setError(errorMessages[cause instanceof Error ? cause.message : ''] ?? 'agent.failed'); } finally { setPending(false); }
  };
  return <details className="group/handoff border-t border-separator pt-3 text-sm" data-session-handoff><summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded font-medium outline-offset-2 focus-visible:outline-2"><ChevronRight className="chevron-indicator size-4 shrink-0 group-open/handoff:rotate-90" aria-hidden />{t('agent.handoffTitle')}</summary><div className="mt-3 space-y-3">
    <p className="text-muted">{t('agent.handoffHelp')}</p>
    <Button size="sm" variant="secondary" className="pressable-control" isPending={pending} onPress={() => { void run('preview'); }}>{t('agent.preview')}</Button>
    {text !== null && <><TextField value={text} onChange={setText}><Label>{t('agent.handoffTitle')}</Label><TextArea rows={12} maxLength={8000} className="w-full font-mono text-xs" /></TextField><div className="flex flex-wrap items-center gap-2">
      <CopyFeedbackButton size="sm" variant="secondary" className="pressable-control" isDisabled={pending} iconClassName="size-3.5" onCopy={async () => {
        try { await navigator.clipboard.writeText(text); setError(''); setFeedback(t('agent.copied')); return true; }
        catch { setError('agent.handoffCopyFailed'); return false; }
      }}>{t('agent.copy')}</CopyFeedbackButton>
      <Button size="sm" className="pressable-control" isPending={pending} onPress={() => { void run('handoff'); }}>{t('agent.save')}</Button>
      <InlineConfirmAction label={t('agent.clear')} confirmLabel={t('usage.common.confirm')} cancelLabel={t('usage.common.cancel')} size="sm" variant="tertiary" isDisabled={pending} isPending={pending} onConfirm={() => run('handoff', '')} />
    </div></>}
    {feedback && <p role="status">{feedback}</p>}{error && <p role="alert" className="text-danger">{t(error)}</p>}
  </div></details>;
}
