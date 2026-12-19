import { miniMaxModelRemains } from 'quotern-core/quota/shared/minimax-subscription';
import type { QuotaProviderId } from 'quotern-core/quota/shared/provider-descriptors';
import { fetchFreshOpenCodeSubscription } from 'quotern-core/quota/readers/opencode-subscription';
import { queryDeepSeekBalance } from 'quotern-core/quota/readers/deepseek-subscription';
import { markQuotaIdentity } from 'quotern-core/quota/readers/quota-identity';
import { tmpdir } from 'node:os';

type Provider = { method: 'api-key' | 'official-cli' | 'local-session' | 'official-page'; url: string; destination: 'guide' | 'usage' };
export const officialProviders = {
  codex: {method:'official-cli',url:'https://chatgpt.com/codex/settings/usage',destination:'usage'},
  claude: {method:'official-cli',url:'https://claude.ai/settings/usage',destination:'usage'},
  gemini: {method:'local-session',url:'https://geminicli.com/docs/reference/commands/#stats',destination:'guide'},
  muse: {method:'official-cli',url:'https://dev.meta.ai/docs/muse-code/changelog',destination:'guide'},
  cursor: {method:'local-session',url:'https://cursor.com/dashboard/spending',destination:'usage'},
  copilot: {method:'official-cli',url:'https://github.com/settings/billing',destination:'usage'},
  grok: {method:'local-session',url:'https://grok.com/?_s=usage',destination:'usage'},
  kimi: {method:'api-key',url:'https://www.kimi.com/code/console',destination:'usage'},
  zcode: {method:'local-session',url:'https://z.ai/manage-apikey/coding-plan/personal/my-plan',destination:'usage'},
  antigravity: {method:'local-session',url:'https://antigravity.google/docs/cli/commands/usage',destination:'guide'},
  qoder: {method:'local-session',url:'https://qoder.com/account/usage',destination:'usage'},
  minimax: {method:'official-cli',url:'https://github.com/MiniMax-AI/cli#mmx-config--mmx-quota',destination:'guide'},
  opencode: {method:'api-key',url:'https://opencode.ai/console',destination:'usage'},
  deepseek: {method:'api-key',url:'https://api-docs.deepseek.com/api/get-user-balance/',destination:'guide'},
  'trae-global': {method:'local-session',url:'https://www.trae.ai/account-setting#usage',destination:'usage'},
  'trae-cn': {method:'local-session',url:'https://www.trae.cn/account-setting#usage',destination:'usage'},
  grokbot: {method:'local-session',url:'https://cursor.com/dashboard/spending',destination:'usage'},
} as const satisfies Record<QuotaProviderId, Provider>;

const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const unavailable = (status: string, message: string) => ({ status, message, limits: [], planLabel: null, fetchedAt: null, stale: false });
async function readOpenCodeGo(secret?: string) {
  const token = secret?.trim();
  if (!token) return unavailable('not-signed-in', '请连接 OpenCode Go');
  const result = await fetchFreshOpenCodeSubscription({ token });
  return markQuotaIdentity({ ...result, planLabel: null }, token);
}

export function mapMiniMaxOfficialQuota(value: unknown) {
  const root = record(value);
  if (root && 'available_amount' in root) return unavailable('unsupported-account', '暂不支持 MiniMax 按量余额，请查看官方页面');
  const limits = miniMaxModelRemains(root);
  if (!limits.length) return unavailable('temporarily-unavailable', 'MiniMax 未返回可用配额');
  return { status:'ready', message:null, limits, planLabel:null, fetchedAt:Math.floor(Date.now() / 1000), stale:false };
}

async function readMiniMax(): Promise<unknown> {
  try {
    const [{ discoverCliEnvironment, findQuotaCli }, { runClaudeCommand }] = await Promise.all([
      import('quotern-core/quota/readers/cli-runtime'), import('quotern-core/quota/readers/claude-subscription'),
    ]);
    const env = await discoverCliEnvironment();
    if (env.MINIMAX_BASE_URL?.trim() && !/^https:\/\/api\.(?:minimax\.io|minimaxi\.com)\/?$/.test(env.MINIMAX_BASE_URL.trim())) {
      return unavailable('custom-provider', '当前 MiniMax 服务无法查询官方额度');
    }
    delete env.MINIMAX_VERBOSE;
    const command = await findQuotaCli('mmx', env);
    if (!command) return unavailable('not-installed', '未检测到本机 MiniMax CLI');
    const result = await runClaudeCommand(command, ['quota', 'show', '--output', 'json', '--non-interactive'], tmpdir(), env, 10_000);
    if (result.code !== 0) return unavailable('temporarily-unavailable', 'MiniMax CLI 查询失败');
    return mapMiniMaxOfficialQuota(JSON.parse(result.stdout));
  } catch { return unavailable('temporarily-unavailable', 'MiniMax CLI 查询失败'); }
}

const geminiReaders = new Map<string, () => Promise<unknown>>();
async function readGemini(): Promise<unknown> {
  const envKey = JSON.stringify([
    process.env.GEMINI_CLI_HOME ?? '',
    process.env.GOOGLE_CLOUD_PROJECT ?? '',
    process.env.GOOGLE_CLOUD_PROJECT_ID ?? '',
    process.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE ?? '',
  ]);
  let reader = geminiReaders.get(envKey);
  if (!reader) {
    const { createDefaultGeminiSubscriptionReader } = await import('quotern-core/quota/readers/gemini-subscription');
    const created = createDefaultGeminiSubscriptionReader();
    reader = () => created({ forceRefresh: true });
    geminiReaders.set(envKey, reader);
  }
  return reader();
}

export async function readOfficialProvider(provider: QuotaProviderId, secret?: string, directory?: string, options?: { forceRefresh?: boolean }): Promise<unknown> {
  if (provider === 'codex') return (await import('./codex-official.js')).readCodexOfficial(directory);
  if (provider === 'deepseek') return secret?.trim() ? queryDeepSeekBalance(secret.trim()) : unavailable('not-signed-in', '请连接 DeepSeek API 密钥');
  if (provider === 'opencode') return readOpenCodeGo(secret);
  if (provider === 'kimi') return (await import('./kimi-official.js')).readKimiOfficial(secret);
  if (provider === 'copilot') return (await import('./copilot-official.js')).readCopilotOfficial();
  if (provider === 'claude') {
    const cli = await import('quotern-core/quota/readers/claude-subscription');
    return directory ? cli.createDefaultClaudeSubscriptionReader(directory)(options) : cli.readClaudeSubscription(options);
  }
  if (provider === 'muse') {
    const result = await (await import('quotern-core/quota/readers/muse-subscription')).createDefaultMuseSubscriptionReader()();
    return result.status === 'ok' ? { ...result, status: 'ready' } : result;
  }
  if (provider === 'minimax') return readMiniMax();
  if (provider === 'gemini') return readGemini();
  if (provider === 'cursor') return (await import('quotern-core/quota/readers/cursor-subscription')).readCursorSubscription(options);
  if (provider === 'grok') return (await import('quotern-core/quota/readers/grok-subscription')).readGrokSubscription({ forceRefresh: true });
  if (provider === 'zcode') return (await import('quotern-core/quota/readers/zcode-subscription')).readZcodeSubscription({ forceRefresh: true });
  if (provider === 'antigravity') return (await import('quotern-core/quota/readers/antigravity-subscription')).readAntigravitySubscription({ forceRefresh: true });
  if (provider === 'qoder') return (await import('quotern-core/quota/readers/qoder-subscription')).readQoderSubscription(options);
  if (provider === 'trae-global') return (await import('quotern-core/quota/readers/trae-subscription')).readTraeGlobalSubscription(options);
  if (provider === 'trae-cn') return (await import('quotern-core/quota/readers/trae-subscription')).readTraeCnSubscription(options);
  if (provider === 'grokbot') return (await import('quotern-core/quota/readers/grokbot-subscription')).readGrokBotSubscription(options);
  // Every declared provider needs a reader. Older hosts can still pass an unknown ID.
  provider satisfies never;
  return unavailable('unsupported-account', '请查看官方用量页面');
}
