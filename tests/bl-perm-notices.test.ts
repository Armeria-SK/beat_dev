import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { App } from '../src/app.ts';
import { resolvePaths } from '../src/paths.ts';
import { startApp } from './app-setup.ts';
import { FakeAdapter, tempDir, testConfig } from './helpers.ts';

// 許可の刷新 第 1 弾 安全の審査（2 回目）の項目 6・7: 起動のときの知らせ

type Raw = Record<string, any>;

test('項目 6: 古い設定の deny・ask が新しい形に移せなかったとき、起動のログ（WARN）と持ち主への知らせ（health_alert）に出る。移せたものだけなら出さない', async t => {
  const lost = await startApp(t, { configure: c => { const tools = c.tools as unknown as Raw; tools.shell.deny = ['"quoted"', 'git push']; tools.shell.ask = ['$X']; } });
  lost.app.config();
  const notes = lost.app.notifications.list().filter(n => n.dedup_key === `permissions-lost:${lost.app.bus.bootId}`);
  assert.equal(notes.length, 1, JSON.stringify(lost.app.notifications.list()));
  assert.equal(notes[0]!.kind, 'health_alert');
  assert.equal(notes[0]!.link, '#/settings');
  assert.match(notes[0]!.body ?? '', /"quoted"/u);
  assert.match(notes[0]!.body ?? '', /\$X/u);
  assert.equal(/git push/u.test(notes[0]!.body ?? ''), false, '移せた行は出さない');
  assert.equal(lost.logs.filter(line => line.startsWith('[WARN]') && line.includes('not carried over')).length, 1, lost.logs.join('\n'));
  lost.app.config();
  assert.equal(lost.app.notifications.list().filter(n => n.dedup_key?.startsWith('permissions-lost')).length, 1, '同じ内容は読み直しても重ねない');

  const clean = await startApp(t, { configure: c => { const tools = c.tools as unknown as Raw; tools.shell.deny = ['git push']; tools.shell.allow = ['git "x"']; } });
  clean.app.config();
  assert.equal(clean.app.notifications.list().some(n => n.dedup_key?.startsWith('permissions-lost')), false);
});

test('許可の移し替え: 古い tools.shell.allow が移されたときは、Allow の決まりとして働く（送る・消すも聞かずに通る）ことを、最初の起動の 1 回だけ持ち主に知らせる', async t => {
  const dir = tempDir(t);
  const paths = resolvePaths(dir);
  mkdirSync(paths.data, { recursive: true });
  const config = testConfig();
  config.providers = [{ id: 'fake', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:1/v1', maxParallel: 1, timeoutMs: 10_000 }];
  config.models = [{ id: 'm', provider: 'fake', model: 'x', contextLength: 65536, maxOutputTokens: 1024, vision: false }];
  config.routing = { chat: ['m'], background: [], retriesPerModel: 0 };
  (config.tools as unknown as Raw).shell.allow = ['git status', 'scp'];
  writeFileSync(paths.config, JSON.stringify(config));
  const databasePath = join(dir, 'beat.db');
  const open = () => {
    const logs: string[] = [];
    const app = new App({ paths, databasePath, log: line => { logs.push(line); }, workerTimers: false, env: {}, adapterOverride: p => new FakeAdapter(p) });
    return { app, logs };
  };
  const noticesOf = (app: App) => app.notifications.list().filter(n => n.dedup_key?.startsWith('permissions-allow-meaning'));
  const first = open();
  first.app.config();
  const notes = noticesOf(first.app);
  assert.equal(notes.length, 1, JSON.stringify(first.app.notifications.list()));
  assert.equal(notes[0]!.kind, 'health_alert');
  assert.equal(notes[0]!.link, '#/settings');
  assert.match(notes[0]!.body ?? '', /git status/u);
  assert.match(notes[0]!.body ?? '', /scp/u);
  assert.ok(first.logs.some(line => line.startsWith('[INFO]') && /Allow/u.test(line) && /git status/u.test(line)), first.logs.join('\n'));
  first.app.config();
  assert.equal(noticesOf(first.app).length, 1, '読み直しても重ねない');
  first.app.close();
  const second = open();
  try {
    second.app.config();
    assert.equal(noticesOf(second.app).length, 1, '2 回目の起動では足さない（最初の 1 回だけ）');
  } finally { await second.app.shutdown(); }

  const none = await startApp(t, { configure: c => { (c.tools as unknown as Raw).shell.deny = ['git push']; } });
  none.app.config();
  assert.equal(noticesOf(none.app).length, 0, 'allow が無ければ出さない');
});

test('3 回目の審査 7: ワイルドカード付きの古い tools.deny を手前のフォルダへ狭めて移したことを、最初の起動の 1 回だけ持ち主に知らせる。データのフォルダごと断る形になる行は「移せなかった」知らせに出る', async t => {
  const s = await startApp(t, { configure: c => { (c.tools as unknown as Raw).deny = ['*.pem', 'secrets/*.key']; } });
  s.app.config();
  const all = s.app.notifications.list();
  const narrowed = all.filter(n => n.dedup_key?.startsWith('permissions-narrowed'));
  assert.equal(narrowed.length, 1, JSON.stringify(all));
  assert.equal(narrowed[0]!.kind, 'health_alert');
  assert.equal(narrowed[0]!.link, '#/settings');
  const body = narrowed[0]!.body ?? '';
  assert.ok(body.includes('"secrets/*.key"'), body);
  assert.ok(body.includes(`${s.paths.data.replaceAll('\\', '/')}/secrets`), body);
  assert.equal(body.includes('*.pem'), false, '移さなかった行は、狭めた知らせには出さない');
  const lost = all.filter(n => n.dedup_key?.startsWith('permissions-lost'));
  assert.equal(lost.length, 1, JSON.stringify(all));
  assert.ok((lost[0]!.body ?? '').includes('*.pem'), lost[0]!.body ?? '');
  assert.ok(s.logs.some(line => line.startsWith('[INFO]') && line.includes('narrowed') && line.includes('secrets/*.key')), s.logs.join('\n'));
  s.app.config();
  assert.equal(s.app.notifications.list().filter(n => n.dedup_key?.startsWith('permissions-narrowed')).length, 1, '読み直しても重ねない');

  const none = await startApp(t, { configure: c => { (c.tools as unknown as Raw).deny = ['secrets']; } });
  none.app.config();
  assert.equal(none.app.notifications.list().some(n => n.dedup_key?.startsWith('permissions-narrowed')), false, 'ワイルドカードが無ければ出さない');
});
