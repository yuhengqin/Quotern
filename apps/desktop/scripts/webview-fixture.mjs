import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SUBSCRIPTION_CHANNELS } from '../../../packages/core/dist/quota/shared/subscription-channels.js';
import { syncSessionSource } from '../../../packages/core/dist/session-collector.js';

const day = n => {
  const value = new Date(Date.now() - n * 86400000);
  value.setUTCHours(4, 0, 0, 0);
  return value.toISOString();
};
export const sessions = 5000;
export async function seedWebview(root, { claude = false } = {}) {
  const data = join(root, 'data'), profile = join(root, 'profile');
  const channels = Object.fromEntries(SUBSCRIPTION_CHANNELS.map(p => [p.id, claude && p.id === 'claude']));
  await mkdir(join(profile, 'quota'), { recursive: true });
  await writeFile(join(profile, 'quota/preferences.json'), JSON.stringify({ channels }));
  await mkdir(join(data, 'queue'), { recursive: true });
  await writeFile(join(data, 'config.json'), JSON.stringify({ statsSince: day(102), localCollectSince: day(102),
    dataDir: data, serverPort: 8252, hostname: 'fixture', deviceId: randomUUID(), lastSyncAt: null }));
  const months = new Map();
  for (let d = 1; d <= 100; d++) {
    const hour_start = day(d), month = hour_start.slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    for (let i = 0; i < 300; i++) {
      months.get(month).push(JSON.stringify({ source: 'codex', model: 'gpt-5', project: 'fixture-' + i, hour_start,
        input_tokens: 90, output_tokens: 10, cached_input_tokens: 0, cache_creation_input_tokens: 0,
        reasoning_output_tokens: 0, total_tokens: 100, conversation_count: 1 }));
    }
  }
  for (const [month, lines] of months) await writeFile(join(data, 'queue', month + '.jsonl'), lines.join('\n') + '\n');
  const path = join(root, 'sessions.jsonl');
  await writeFile(path, Array.from({ length: sessions }, (_, i) => JSON.stringify({
    type: 'assistant', sessionId: 'session-' + i, timestamp: day(i % 90 + 1),
    message: { id: 'message-' + i, model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 5 } },
  })).join('\n') + '\n');
  await syncSessionSource(data, 'claude', { complete: true, inputs: [{ path, kind: 'jsonl', sessionId: 'fixture' }] });
}
