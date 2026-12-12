import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { mkdtemp, mkdir, readFile, access, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { hostNodeTriple } from './prepare-tauri-node.mjs';
import { prepareQuotaCliFixture } from './tauri-quota-fixture.mjs';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const app = process.argv[2] ? resolve(process.argv[2]) : null;
if (app && (process.platform !== 'darwin' || !app.endsWith('.app'))) throw Error('Expected a macOS .app bundle');
const home = await mkdtemp(join(tmpdir(),'quotern-tauri-test-'));
const data = join(home,'data');
const profile = join(home,'profile');
const config = join(home,'config');
await Promise.all([data,profile,config].map(dir=>mkdir(dir,{recursive:true})));
const since = new Date(Date.now() - 86_400_000).toISOString();
// A missing legacy component must not erase another project's cache writes in IPC.
const hour_start = new Date(Math.floor(Date.now() / 1_800_000) * 1_800_000).toISOString();
const partial = { source: 'codex', model: 'gpt-5', project: 'legacy', hour_start, input_tokens: 10, output_tokens: 0,
  cached_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 10, conversation_count: 1 };
await mkdir(join(data, 'queue'));
await writeFile(join(data, 'queue', hour_start.slice(0, 7) + '.jsonl'),
  JSON.stringify({ ...partial, project: 'current', input_tokens: 6, cache_creation_input_tokens: 4 }) + '\n' + JSON.stringify(partial) + '\n');
await writeFile(join(data, 'config.json'), JSON.stringify({
  deviceId: '54327e68-27f5-4c0d-acda-8678c47f564a', hostname: 'Isolated test',
  dataDir: data, statsSince: since, localCollectSince: since, serverPort: 8252, lastSyncAt: null,
}));
const cursorDb = join(home, 'synthetic-cursor.vscdb');
const db = new DatabaseSync(cursorDb);
db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
const fixtureToken = 'e30.' + Buffer.from('{"sub":"auth0|user_synthetic"}').toString('base64url') + '.fixture';
db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run('cursorAuth/accessToken', fixtureToken);
db.close();
const cursorRow = [new Date().toISOString(), 'claude-4-sonnet', 1200, 1000, 500, 800, 2500, 0.05].join(',');
let pricingRequests = 0;
let heldExport;
function serveExport(response) {
  response.writeHead(200, { 'Content-Type': 'text/csv' }).end(
    'Date,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens,Cost\n' + cursorRow + '\n',
  );
}
const cursorEndpoint = createServer((request, response) => {
  if (request.url === '/fixture-prices.json') {
    pricingRequests++;
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ exact: { 'claude-4-sonnet': { input: 3, output: 15 } } }));
    return;
  }
  if (request.url !== '/api/dashboard/export-usage-events-csv?strategy=tokens') {
    response.writeHead(404).end();
    return;
  }
  if (heldExport) heldExport.resolve(response);
  else serveExport(response);
});
cursorEndpoint.listen(0, '127.0.0.1');
await once(cursorEndpoint, 'listening');
const env = {SystemRoot:process.env.SystemRoot,TEMP:home,TMP:home,TMPDIR:home,
  HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:join(home,'xdg-config'),XDG_DATA_HOME:data,
  CURSOR_STATE_DB_PATH:cursorDb,CURSOR_WEB_BASE_URL:'http://127.0.0.1:'+cursorEndpoint.address().port,
  TUD_PRICING_URL:'http://127.0.0.1:'+cursorEndpoint.address().port+'/fixture-prices.json',
  QUOTERN_CURSOR_TEST_LOOPBACK:'1',
  QUOTERN_CONFIG_HOME:config,QUOTERN_DATA_DIR:data,QUOTERN_DESKTOP_USER_DATA:profile,QUOTERN_DEV_ISOLATED:'1'};
await prepareQuotaCliFixture(home, env);
const exe=app ? join(app, 'Contents/MacOS/quotern-node') : join(desktop,'src-tauri','binaries','quotern-node-'+hostNodeTriple()+(process.platform==='win32'?'.exe':''));
const script=join(app ? join(app, 'Contents/Resources/node') : join(desktop, 'out/sidecar'), 'quotern-desktop-runtime.cjs');
const child=spawn(exe,[script],{cwd:dirname(script),env,windowsHide:true,stdio:['pipe','pipe','pipe']});
const ended = once(child,'exit');
const started = performance.now();
let id=0, diagnostics='', events=0;
const pending=new Map();
child.stderr.on('data',data=>{ diagnostics=(diagnostics+`[${Math.round(performance.now()-started)}ms] `+data.toString()).slice(-12000); });
const lines=createInterface({input:child.stdout});
lines.on('line',line=>{
  const reply=JSON.parse(line);
  if(reply.type==='event') {events++;return;}
  if(reply.type==='native'){child.stdin.write(JSON.stringify({type:'native-reply',id:reply.id,value:null})+'\n');return;}
  const call=pending.get(reply.id);
  if(!call)return;
  pending.delete(reply.id);
  if(reply.error)call.reject(new Error(reply.error));else call.resolve(reply.value);
});
function send(channel,...args) {
  return new Promise((resolve,reject)=>{
    const key=++id;pending.set(key,{resolve,reject});
    child.stdin.write(JSON.stringify({id:key,window:channel.startsWith('runtime:')?'host':'main',channel,args})+'\n');
  });
}
child.on('exit',()=>{for (const call of pending.values()) call.reject(Error('Sidecar exited: '+diagnostics)); pending.clear();});
const timeout=setTimeout(()=>child.kill(),90000);
let quota;
try {
  assert.equal(await send('runtime:ping'), 'pong');
  assert.equal((await send('locale:get')).preference,'system');
  quota=await send('quota:get');
  assert.equal(quota.providers.length,17);
  assert.ok(quota.providers.every(p=>p.access?.url.startsWith('https://')));
  assert.ok(quota.providers.filter(p=>p.access.method==='api-key').every(p=>!p.access.connected&&p.fetchedAt===null));
  const quotaDeadline = Date.now() + 20_000;
  while (quota.providers.some(p => (p.access.method === 'official-cli' || p.access.method === 'local-session') && p.queriedAt === null) && Date.now() < quotaDeadline) {
    await wait(100);
    quota = await send('quota:get');
  }
  const claude = quota.providers.find(p => p.id === 'claude');
  assert.equal(claude?.status, 'ready', 'startup must read the signed-in CLI without a connection request');
  assert.equal(claude.windows[0]?.usedPercent, 37);
  if (process.platform === 'win32') {
    for (const id of ['codex', 'copilot', 'minimax', 'muse']) {
      assert.equal(quota.providers.find(p => p.id === id)?.status, 'not-installed', `${id} is absent from the fixture`);
    }
  }
  await assert.rejects(send('quota:authorize','deepseek',''));
  await assert.rejects(send('quota:authorize','claude'));
  await assert.rejects(send('quota:authorize','cursor','test'));
  await assert.rejects(send('cursor-subscription:get'));
  await assert.rejects(send('tud:api-request','https://example.org/'));
  const [health, summary]=await Promise.all(['/health','/functions/tud-usage-summary'].map(path=>send('tud:api-request',path)));
  assert.deepEqual(health,{status:200,body:{ok:true}});
  assert.equal(summary.status,200);
  assert.equal(summary.body.success,true);
  const datasetPath = '/functions/tud-usage-dataset?query=' + encodeURIComponent(JSON.stringify({
    dailyDays: 365, breakdownDays: 7, hourlyDays: 7,
  }));
  const dataset = async () => {
    const reply = await send('tud:api-request', datasetPath, null, 'gzip');
    assert.equal(reply.status, 200);
    assert.equal(reply.encoding, 'gzip', 'the WebView can opt into compact usage replies');
    return JSON.parse(gunzipSync(Buffer.from(reply.body, 'base64')).toString('utf8')).data;
  };
  // The startup collector can already have populated Cursor by now.
  assert.equal((await dataset()).summary.bySource.find(row => row.source === 'codex')?.tokens, 20);
  const invalid = await send('tud:api-request', '/functions/tud-usage-dataset?query=invalid', null, 'gzip');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.message, 'INVALID_DATASET_QUERY');
  const activity = await send('tud:api-request', '/functions/tud-session-activity?days=7&sources=codex');
  assert.equal(activity.status, 200);
  assert.deepEqual([activity.body.data.totalTokens, activity.body.data.otherTokens], [20, 20], 'partial history must survive the session worker');
  const cursorSync = await send('tud:api-request', '/functions/tud-trigger-sync', {
    method: 'POST', body: JSON.stringify({ source: 'cursor' }),
  });
  assert.equal(cursorSync.status, 200);
  const checkUsage = async () => {
    const summary = await send('tud:api-request', '/functions/tud-usage-summary');
    assert.equal(summary.status, 200);
    const { totalTokens, bySource } = summary.body.data;
    assert.equal(totalTokens, 2520);
    assert.equal(bySource.find(row => row.source === 'cursor')?.tokens, 2500, 'bundled Desktop must retain Cursor usage');
    assert.equal(bySource.find(row => row.source === 'codex')?.tokens, 20, 'partial history must match session activity');
  };
  await checkUsage();
  const updated = await dataset();
  const plain = await send('tud:api-request', datasetPath);
  assert.equal(updated.summary.totalTokens, 2520, 'compressed focus refresh sees the completed sync');
  assert.deepEqual(updated.dailyRows, plain.body.data.dailyRows);
  assert.deepEqual(updated.projectRows, plain.body.data.projectRows);
  assert.equal(quota.providers.find(provider => provider.id === 'cursor')?.access?.method, 'local-session');
  assert.equal(JSON.parse(await readFile(join(data,'tud.pid'),'utf8')).pid,child.pid);
  const ownerBeforeWake = await readFile(join(data, 'tud.pid'), 'utf8');
  await Promise.all([send('runtime:wake'), send('runtime:wake')]);
  assert.equal(await send('runtime:ping'), 'pong');
  assert.equal(await readFile(join(data, 'tud.pid'), 'utf8'), ownerBeforeWake, 'wake must retain the runtime owner');
  await checkUsage();
  const heartbeat = async () => JSON.parse(await readFile(join(data, 'tud.heartbeat'), 'utf8'));
  const initialHeartbeat = await heartbeat();
  assert.equal(initialHeartbeat.pid, child.pid);
  assert.equal((await send('locale:set','en')).resolved,'en');
  assert.equal((await send('locale:get')).resolved,'en');
  const result=await send('tud:api-request','/functions/tud-session-list?limit=5');
  assert.equal(result.status,200);
  assert.ok(events>0);
  const deadline = Date.now() + 40_000;
  let latestHeartbeat = initialHeartbeat;
  while (latestHeartbeat.at <= initialHeartbeat.at && Date.now() < deadline) {
    await wait(250);
    latestHeartbeat = await heartbeat();
  }
  assert.equal(latestHeartbeat.pid, child.pid);
  assert.ok(latestHeartbeat.at > initialHeartbeat.at, 'the background watchdog must renew the heartbeat');
  // Close during a real data transaction. A forced Windows termination leaves
  // this lock behind even if both the owner file and heartbeat were removed.
  heldExport = Promise.withResolvers();
  const syncing = send('tud:api-request', '/functions/tud-trigger-sync', {
    method: 'POST', body: JSON.stringify({ source: 'cursor' }),
  });
  const response = await Promise.race([heldExport.promise, syncing.then(() => {
    throw Error('Expected a Cursor export during shutdown');
  })]);
  const transaction = join(data, '.data-transaction.lock');
  await access(transaction);
  const syncLog = join(data, 'logs', 'sync.log');
  const previous = (await readFile(syncLog, 'utf8')).length;
  child.stdin.end();
  await wait(100);
  serveExport(response);
  const [exitCode]=await ended;
  assert.equal(exitCode,0);
  await assert.rejects(access(transaction), { code: 'ENOENT' });
  const completed = (await readFile(syncLog, 'utf8')).slice(previous).split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(completed.some(row => row.event === 'signal_sync_done' && row.reason === 'manual' && row.source === 'cursor'),
    'a short in-flight sync must finish during normal shutdown');
  await assert.rejects(access(join(data,'tud.pid')), {code:'ENOENT'});
  await assert.rejects(access(join(data, 'tud.heartbeat')), {code:'ENOENT'});
  console.log('Bundled Node: IPC, 17 subscription cards, local API, session worker, preferences, repeated wake events, heartbeat and shutdown during sync passed.');
} catch (error) {
  console.error(diagnostics);
  const files = await readdir(data).catch(error => [error.code]);
  console.error('Sidecar smoke diagnostics:', JSON.stringify({ elapsedMs: Math.round(performance.now() - started), pricingRequests,
    files, providers: quota?.providers.map(({ id, status, queriedAt, refreshing, diagnostic }) => ({ id, status, queriedAt, refreshing, diagnostic })) }));
  throw error;
} finally {
  clearTimeout(timeout);
  if(child.exitCode===null&&child.signalCode===null) {child.kill();await ended;}
  cursorEndpoint.closeAllConnections();
  await new Promise(resolve => cursorEndpoint.close(resolve));
  await rm(home,{recursive:true,force:true,maxRetries:4});
}
