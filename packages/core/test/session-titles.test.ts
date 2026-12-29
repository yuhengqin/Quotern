import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { readSessionHistory, syncSessionSource } from '../src/session-collector.js';
import { cleanSessionTitle, extractSessionTitle, readCodexSessionIndex, readSessionTitleDatabase, sessionTitleKey } from '../src/session-titles.js';
import { createLocalApiApp } from '../src/server/local-api.js';
import { BucketStore } from '../src/server/state.js';
import { isSyncSourcePresent } from '../src/sync/source-presence.js';
import type { TudConfig } from '../src/types.js';

const timestamp = '2026-10-16T04:00:00Z';
const lines = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

async function antigravityHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'quotern-title-ag-'));
  const previous = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

for (const source of ['pi', 'dsh']) test(`${source} backfills unchanged logs once without altering usage`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-title-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const kind: 'jsonl' | 'zstd' = source === 'pi' ? 'jsonl' : 'zstd';
  const path = join(dir, 'session.' + kind);
  const input = { complete: true, inputs: [{ path, sessionId: 'file-name', kind }] };
  const content = lines({ type: 'session', id: 's', version: 4 }, ...(source === 'pi' ? [
    { type: 'message', timestamp, id: 'm', message: { role: 'assistant', content: 'PRIVATE_PROMPT', usage: { input: 8 } } },
    { type: 'session_info', id: 'event', name: '  旧名称  ' },
  ] : [
    { type: 'subagent/descriptor', time: timestamp, seq: 0, data: { label: ' Review\nagent ', prompt: 'PRIVATE_PROMPT' } },
    { type: 'assistant/message', time: timestamp, seq: 1, data: { message: { id: 'm' }, usage: { inputTokens: 8, totalTokens: 8 } } },
    { type: 'session/title', seq: 2, data: { title: 'PRIVATE_PROMPT', source: { kind: 'fallback' } } },
    { type: 'session/title', seq: 3, data: { title: '旧名称', source: { kind: 'provider' } } },
  ]));
  await writeFile(path, kind === 'zstd' ? zstdCompressSync(content) : content);
  await syncSessionSource(dir, source, input);
  const snapshot = join(dir, 'sessions', source + '.json');
  const legacy = JSON.parse(await readFile(snapshot, 'utf8'));
  delete legacy.files[path].titleRevision;
  legacy.files[path].titles = {};
  legacy.files[path].evidence = {};
  await writeFile(snapshot, JSON.stringify(legacy));
  const before = await readSessionHistory(dir, [source]);
  assert.equal(before.titles.size, 0);
  assert.equal(before.observations.length, 1);
  assert.equal(await syncSessionSource(dir, source, { complete: true, inputs: [] }), false);
  assert.equal((await readSessionHistory(dir, [source])).messages.length, before.messages.length);
  assert.equal(await syncSessionSource(dir, source, input), true);
  const after = await readSessionHistory(dir, [source]);
  assert.equal(after.titles.get(sessionTitleKey(source, 's'))?.title, '旧名称');
  if (source === 'dsh') assert.equal(after.evidence[0]?.agentNickname, 'Review agent');
  assert.deepEqual(after.observations, before.observations);
  assert.deepEqual(after.messages, before.messages);
  const upgraded = await readFile(snapshot, 'utf8');
  assert.doesNotMatch(upgraded, /PRIVATE_PROMPT/);
  assert.equal(await syncSessionSource(dir, source, input), false);
  assert.equal(await readFile(snapshot, 'utf8'), upgraded);
  if (source === 'pi') {
    for (const name of [' 新\n名称 ', '']) {
      await appendFile(path, lines({ type: 'session_info', name }));
      assert.equal(await syncSessionSource(dir, source, input), true);
      const history = await readSessionHistory(dir, [source]);
      assert.equal(history.titles.get(sessionTitleKey(source, 's'))?.title, name ? '新 名称' : undefined);
    }
  }
});

test('DSH rejects inherited titles, prompt fallbacks and title requests in plain logs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-title-dsh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'session.jsonl');
  const input = { complete: true, inputs: [{ path, sessionId: 's', kind: 'jsonl' as const }] };
  const title = (seq: number, kind: string, title: string) => ({ type: 'session/title', seq, data: { source: { kind }, title } });
  await writeFile(path, lines(
    { type: 'session', id: 's', version: 4, parentSession: 'parent' },
    title(1, 'provider', 'Inherited'), { type: 'session/end-seed', seq: 2, data: { inherited: true } },
    title(3, 'fallback', 'PRIVATE_PROMPT'), { type: 'session/title-llm-request', data: { title: 'PRIVATE_PROMPT' } },
  ));
  await syncSessionSource(dir, 'dsh', input);
  assert.equal((await readSessionHistory(dir, ['dsh'])).titles.size, 0);
  await appendFile(path, lines(title(4, 'provider', 'Generated'), title(5, 'user', 'Renamed'), title(6, 'fallback', 'PRIVATE_PROMPT'),
    title(7, 'provider', 'Late rename'), { ...title(8, 'user', 'Inherited'), isSeeded: true }));
  assert.equal(await syncSessionSource(dir, 'dsh', input), true);
  assert.equal((await readSessionHistory(dir, ['dsh'])).titles.get(sessionTitleKey('dsh', 's'))?.title, 'Renamed');
  assert.doesNotMatch(await readFile(join(dir, 'sessions/dsh.json'), 'utf8'), /PRIVATE_PROMPT|Inherited/);
});

test('Antigravity sync updates searchable names independently of session activity and preserves names offline', async t => {
  const home = await antigravityHome(t);
  const root = join(home, 'antigravity');
  for (const id of ['main', 'child', 'indexed']) {
    const logs = join(root, 'brain', id, '.system_generated/logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'transcript.jsonl'), lines({ type: 'USER_INPUT', timestamp, content: 'PRIVATE_PROMPT' }));
  }
  const dataDir = join(home, 'data');
  const sync = () => syncSessionSource(dataDir, 'antigravity');
  await sync();
  const app = createLocalApiApp({ dataDir, bucketStore: new BucketStore(), getConfig: () => ({ statsSince: '2026-01-01T00:00:00Z' } as TudConfig) });
  const search = async (q: string) => {
    const response = await app.request('/functions/tud-session-list?fromDate=2026-10-16&toDate=2026-10-16&q=' + q);
    assert.equal(response.status, 200);
    return (await response.json()).data.sessions;
  };
  assert.equal((await search('Named')).length, 0);
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const path = join(root, 'conversation_summaries.db');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, agent_name TEXT, preview TEXT);
    CREATE TABLE conversations_fts (conversation_id TEXT, chunk_index INTEGER, title TEXT, user_body TEXT);
    INSERT INTO conversation_summaries VALUES ('main','Named','', 'PRIVATE_PROMPT'),('child','','Scout','PRIVATE_PROMPT'),('other','Other','','');
    INSERT INTO conversations_fts VALUES ('main',-1,'Outdated',''),('indexed',-1,'Indexed','PRIVATE_PROMPT'),('child',0,'PRIVATE_PROMPT','');`);
  assert.equal(await sync(), true);
  assert.equal((await search('Named'))[0].sessionId, 'main');
  assert.equal((await search('Indexed'))[0].sessionId, 'indexed');
  const file = join(dataDir, 'sessions/antigravity.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored.files[path].titles.main.title, 'Named');
  assert.deepEqual(stored.files[path].messages, {});
  const child = (await search('Scout'))[0];
  assert.equal(child.sessionTitle, undefined);
  assert.equal(child.relation.agentNickname, 'Scout');
  assert.equal(await sync(), false);
  db.exec("UPDATE conversation_summaries SET title='Updated' WHERE conversation_id='main'");
  db.close();
  assert.equal(await sync(), true);
  assert.equal((await search('Named')).length, 0);
  assert.equal((await search('Updated')).length, 1);
  assert.doesNotMatch(await readFile(file, 'utf8'), /PRIVATE_PROMPT|Outdated|Other/);
  await rename(path, path + '.offline');
  const chat = join(root, 'brain/main/.system_generated/logs/transcript.jsonl');
  await writeFile(chat, lines({ type: 'PLANNER_RESPONSE', timestamp, id: 'replacement' }));
  assert.equal(await sync(), true);
  assert.equal(await sync(), false);
  assert.equal((await search('Updated')).length, 1);
  await rename(path + '.offline', path);
  const reopened = new DatabaseSync(path);
  reopened.exec("UPDATE conversation_summaries SET title='', agent_name='Second' WHERE conversation_id='main'");
  reopened.close();
  assert.equal(await sync(), true);
  assert.equal((await search('Updated')).length, 0);
  assert.equal((await search('Second'))[0].sessionId, 'main');
  const later = join(root, 'brain/other/.system_generated/logs');
  await mkdir(later, { recursive: true });
  await writeFile(join(later, 'transcript.jsonl'), lines({ type: 'USER_INPUT', timestamp }));
  assert.equal(await sync(), true);
  assert.equal((await search('Other'))[0].sessionTitle, 'Other');
});

test('Antigravity discovers database-only installs and uses the matching variant without requiring FTS', async t => {
  const home = await antigravityHome(t);
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  for (const variant of ['antigravity-cli', 'antigravity-ide']) {
    const root = join(home, variant);
    await mkdir(join(root, 'conversations'), { recursive: true });
    const steps = new DatabaseSync(join(root, 'conversations', variant + '.db'));
    // One USER_INPUT at the fixture timestamp.
    steps.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB); INSERT INTO steps VALUES (1, x'0a0608c0c2c6d6061804')");
    steps.close();
    const db = new DatabaseSync(join(root, 'conversation_summaries.db'));
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT)');
    for (const id of ['antigravity-cli', 'antigravity-ide']) {
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(id, id === variant ? 'Title ' + id : 'Wrong variant');
    }
    db.close();
  }
  assert.equal(isSyncSourcePresent('antigravity'), true);
  await syncSessionSource(home, 'antigravity');
  const history = await readSessionHistory(home, ['antigravity']);
  assert.equal(history.messages.length, 2);
  for (const { source, sessionId } of history.messages) {
    assert.equal(history.titles.get(sessionTitleKey(source, sessionId))?.title, 'Title ' + sessionId);
  }
});

test('Codex name index observes rename-only appends and ignores partial or unnamed entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quotern-title-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'session_index.jsonl');
  await writeFile(file, JSON.stringify({ id: 's', thread_name: '原名称' }) + '\n');
  assert.equal((await readCodexSessionIndex(file)).get('s'), '原名称');
  await appendFile(file, JSON.stringify({ id: 's', thread_name: '新名称' }) + '\n' + JSON.stringify({ id: 'raw', title: 'PRIVATE_PROMPT', first_user_message: 'PRIVATE_PROMPT' }) + '\n{');
  assert.deepEqual([...await readCodexSessionIndex(file)], [['s', '新名称']]);
});

test('title database projects named metadata only and does not modify the source', async t => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const dir = await mkdtemp(join(tmpdir(), 'quotern-title-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'state.sqlite'), db = new DatabaseSync(file);
  db.exec("CREATE TABLE threads (id TEXT, name TEXT, title TEXT, first_user_message TEXT); CREATE TABLE session (id TEXT, title TEXT)");
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('s', '命名会话', 'PRIVATE_PROMPT', 'PRIVATE_PROMPT');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run('raw', null, 'PRIVATE_PROMPT', 'PRIVATE_PROMPT');
  db.prepare('INSERT INTO session VALUES (?, ?)').run('o', 'OpenCode 标题');
  db.close();
  const before = await readFile(file);
  assert.deepEqual([...readSessionTitleDatabase(file, 'codex')], [['s', '命名会话']]);
  assert.deepEqual([...readSessionTitleDatabase(file, 'opencode')], [['o', 'OpenCode 标题']]);
  assert.deepEqual(await readFile(file), before);
  assert.equal(extractSessionTitle('claude', { type: 'user', message: { content: 'PRIVATE_PROMPT' } }, 's'), null);
  assert.equal(cleanSessionTitle(' \u202e标题\n文本\u0000 '), '标题 文本');
});
