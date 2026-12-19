import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';
import { findQuotaCli, discoverCliEnvironment } from 'quotern-core/quota/readers/cli-runtime';

const unavailable = (status: string, message: string | null = null) => ({ status, limits: [], fetchedAt: null, stale: false, message });
const object = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function mapCopilotQuota(result: unknown) {
  const quota = object(object(result)?.quotaSnapshots);
  if (!quota) return unavailable('temporarily-unavailable');
  const limits = [];
  for (const [id, raw] of Object.entries(quota)) {
    const row = object(raw);
    if (!row || !/^[\w-]{1,64}$/.test(id)) continue;
    const label = id.replaceAll('_', ' ');
    const reset = typeof row.resetDate === 'string' ? Date.parse(row.resetDate) : NaN;
    const resetsAt = Number.isFinite(reset) ? Math.floor(reset / 1000) : null;
    if (row.entitlementRequests === -1) { limits.push({id,label,unlimited:true,resetsAt}); continue; }
    if (!finite(row.remainingPercentage) || row.remainingPercentage < 0 || row.remainingPercentage > 100) continue;
    limits.push({id, label, remainingPercent:row.remainingPercentage, resetsAt,
      ...(finite(row.usedRequests) && row.usedRequests >= 0 && finite(row.entitlementRequests) && row.entitlementRequests > 0
        ? {used:row.usedRequests, limit:row.entitlementRequests, unit:'requests'} : {})});
  }
  return limits.length ? {status:'ready',limits,fetchedAt:Math.floor(Date.now()/1000),stale:false,message:null} : unavailable('temporarily-unavailable');
}

async function findCommand(env:NodeJS.ProcessEnv) {
  const executable = await findQuotaCli('copilot', env);
  if (!executable) return;
  if (process.platform !== 'win32' || executable.toLowerCase().endsWith('.exe')) return [executable] as const;
  const dir = dirname(executable);
  const pkg = join(dir,'node_modules','@github','copilot');
  try {
    const meta=JSON.parse(await readFile(join(pkg,'package.json'),'utf8'));
    if (meta.name !== '@github/copilot') return;
    const bin = typeof meta.bin === 'string' ? meta.bin : meta.bin?.copilot;
    if (typeof bin !== 'string') return;
    const entry=resolve(pkg,bin);
    if (!entry.startsWith(pkg+sep) || !/\.[cm]?js$/i.test(entry)) return;
    await access(entry);
    return [process.execPath,entry] as const;
  } catch { return; }
}

export async function readCopilotOfficial() {
  const env=await discoverCliEnvironment();
  const command=await findCommand(env);
  if (!command) return unavailable('not-installed', '未找到独立的 Copilot CLI，VS Code 扩展不能替代它');
  const [exe,...base] = command;
  const proc=spawn(exe,[...base,'--headless','--no-auto-update','--stdio'],{cwd:tmpdir(),env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const conn=createMessageConnection(new StreamMessageReader(proc.stdout),new StreamMessageWriter(proc.stdin));
  let timer:ReturnType<typeof setTimeout> | undefined;
  try {
    const stopped=new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(Error('timeout')),12000);
      proc.once('error',reject);
      proc.once('exit',()=>reject(Error('exit')));
      let bytes=0;
      proc.stdout.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>1024*1024)reject(Error('response too large'));});
    });
    conn.listen();
    const request=async()=>{
      const hello = object(await conn.sendRequest('connect',{}));
      if (!Number.isSafeInteger(hello?.protocolVersion)) throw Error('Unsupported CLI');
      const status = async () => object(await conn.sendRequest('auth.getStatus', {}));
      const before = await status();
      if (before?.isAuthenticated === false) return unavailable('not-signed-in', '请先登录 Copilot CLI');
      if (before?.isAuthenticated !== true) throw Error('Unknown CLI login status');
      const quota = await conn.sendRequest('account.getQuota', {});
      const after = await status();
      if (!after?.isAuthenticated || after.login !== before.login || after.host !== before.host) {
        return unavailable('temporarily-unavailable', 'Copilot 账号已变化，请刷新额度');
      }
      return mapCopilotQuota(quota);
    };
    return await Promise.race([stopped,request()]);
  } catch { return unavailable('temporarily-unavailable'); }
  finally { clearTimeout(timer); conn.dispose(); proc.stdin.end(); proc.kill(); }
}
