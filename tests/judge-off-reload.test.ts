import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.ts';
import { ConfigStore } from '../src/config/store.ts';
import { Notifications } from '../src/notify/notifications.ts';
import { openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { APP_ROOT, resolvePaths } from '../src/paths.ts';
import { judgeOff } from '../src/tools/pipeline.ts';
import { startApp } from './app-setup.ts';
import { FakeAdapter, tempDir, testConfig } from './helpers.ts';

// J-4: 設定ファイルを外から書き換えて読み直しても、判定役は切にはなるがオンにはならない（厳しくなる方は通し、緩む方は断る）。オンにできるのは画面の設定（applyConfig）と、起動し直したときだけ。
// 許可の刷新 第 1 弾: 判定役の既定は切（judgeMode が 'on' のときだけオン）。切は「コードで決め、決められなければ持ち主へ」なので、beat 自身のフォルダのデータでも切にできる

function editFile(path: string, edit: (raw: any) => void): void {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  edit(raw);
  writeFileSync(path, JSON.stringify(raw, null, 2));
  const later = new Date(Date.now() + 5000);
  utimesSync(path, later, later);
}

const on = { configure: (c: { routing: { judgeMode?: 'on' | 'off' } }) => { c.routing.judgeMode = 'on'; } };
const off = { configure: (c: { routing: { judgeMode?: 'on' | 'off' } }) => { c.routing.judgeMode = 'off'; } };
const unset = { configure: (c: { routing: { judgeMode?: 'on' | 'off' } }) => { delete c.routing.judgeMode; } };

test('J-4 読み直し: 切で動いているとき、設定ファイルを外からオンに書き換えても切のまま。警告を記録し、持ち主に知らせる。同じ書き換えのほかの項目は効く', async t => {
  const s = await startApp(t, off);
  assert.equal(judgeOff(s.app.config()), true);
  assert.equal(s.app.notifications.list().some(n => n.dedup_key?.startsWith('judge-on-file')), false, '切で起動したときは知らせない');
  editFile(s.paths.config, raw => { raw.routing.judgeMode = 'on'; raw.routing.retriesPerModel = 2; });
  const config = s.app.config();
  assert.equal(config.routing.retriesPerModel, 2, 'ほかの項目は読み直される');
  assert.equal(judgeOff(config), true, 'オンにはならない');
  assert.equal(judgeOff(s.app.config()), true, 'もう一度読んでも切のまま');
  assert.ok(s.logs.some(line => line.startsWith('[WARN]') && /judge/iu.test(line)), s.logs.join('\n'));
  const notes = s.app.notifications.list().filter(n => n.dedup_key === `judge-on-file:${s.app.bus.bootId}`);
  assert.equal(notes.length, 1, JSON.stringify(s.app.notifications.list()));
  assert.equal(notes[0]!.kind, 'health_alert');
  assert.equal(notes[0]!.link, '#/settings');
});

test('J-4 読み直し: 鍵が無い（既定の切）ときも、ファイルを外からオンに書き換えても切のまま', async t => {
  const s = await startApp(t, unset);
  assert.equal(judgeOff(s.app.config()), true);
  editFile(s.paths.config, raw => { raw.routing.judgeMode = 'on'; });
  assert.equal(judgeOff(s.app.config()), true);
  assert.equal(s.app.notifications.list().filter(n => n.dedup_key === `judge-on-file:${s.app.bus.bootId}`).length, 1);
});

test('J-4 読み直し: オンで動いているとき、ファイルを外から切（鍵を消すのも含む）に書き換えると、厳しくなる方なので通る。断らず、「断った」知らせも出さない', async t => {
  const s = await startApp(t, on);
  assert.equal(judgeOff(s.app.config()), false);
  editFile(s.paths.config, raw => { raw.routing.judgeMode = 'off'; raw.routing.retriesPerModel = 2; });
  assert.equal(judgeOff(s.app.config()), true, '切になる');
  assert.equal(s.app.config().routing.retriesPerModel, 2);
  assert.equal(s.app.notifications.list().some(n => n.dedup_key?.startsWith('judge-on-file')), false);
  assert.equal(s.logs.some(line => line.startsWith('[WARN]') && /judge/iu.test(line)), false, s.logs.join('\n'));
  const other = await startApp(t, on);
  editFile(other.paths.config, raw => { delete raw.routing.judgeMode; });
  assert.equal(judgeOff(other.app.config()), true, '鍵を消す書き換え（= 既定の切）も通る');
});

test('J-4 読み直し: 画面の設定（PUT /api/settings）からはオンにできる。そのあとファイルを切に書き換えると切になり、もう一度オンに書き換えても切のまま', async t => {
  const s = await startApp(t, off);
  const config = s.app.config();
  const put = await s.json('/api/settings', 'PUT', { config: { ...config, routing: { ...config.routing, judgeMode: 'on' } } });
  assert.equal(put.status, 200, JSON.stringify(put.body).slice(0, 300));
  assert.equal(judgeOff(s.app.config()), false);
  assert.equal(s.app.notifications.list().some(n => n.dedup_key?.startsWith('judge-on-file')), false, '画面からのオンは知らせない');
  editFile(s.paths.config, raw => { raw.routing.judgeMode = 'off'; });
  assert.equal(judgeOff(s.app.config()), true);
  editFile(s.paths.config, raw => { raw.routing.judgeMode = 'on'; });
  assert.equal(judgeOff(s.app.config()), true, 'ファイルからはオンに戻せない');
});

test('J-4 読み直し: judgeMode: off で起動すると、ログに 1 行書いて持ち主に知らせる（知らせの鍵は起動ごとに違う）。鍵を消しても切のまま（鍵が無い = 切）', async t => {
  const s = await startApp(t, { configure: c => { c.routing.judgeMode = 'off'; } });
  assert.equal(judgeOff(s.app.config()), true);
  assert.equal(s.logs.filter(line => line.startsWith('[INFO] Started with the judge off')).length, 1, s.logs.join('\n'));
  const started = s.app.notifications.list().filter(n => n.dedup_key === `judge-off-start:${s.app.bus.bootId}`);
  assert.equal(started.length, 1);
  assert.equal(started[0]!.kind, 'health_alert');
  editFile(s.paths.config, raw => { delete raw.routing.judgeMode; });
  assert.equal(judgeOff(s.app.config()), true);
});

test('許可の刷新: judgeMode の書かれていない設定で起動すると切。既定で切になったことをログに 1 行書いて、1 回だけ知らせる', async t => {
  const s = await startApp(t, { configure: c => { delete c.routing.judgeMode; } });
  assert.equal(s.app.config().routing.judgeMode, undefined, '前提: 鍵が無い');
  assert.equal(judgeOff(s.app.config()), true);
  assert.equal(s.logs.filter(line => line.startsWith('[INFO] The judge is off (the default')).length, 1, s.logs.join('\n'));
  assert.equal(s.logs.some(line => line.startsWith('[INFO] Started with the judge off')), false, '既定の切と、書いた切は分けて知らせる');
  assert.equal(s.app.notifications.list().filter(n => n.dedup_key === `judge-default-off:${s.app.bus.bootId}`).length, 1);
});

test('許可の刷新: 既定で切になったことの知らせ（health_alert）は、同じデータでの 2 回目以降の起動では出さない（ログは毎回）', async t => {
  const dir = tempDir(t);
  const paths = resolvePaths(dir);
  mkdirSync(paths.data, { recursive: true });
  const config = testConfig();
  config.providers = [{ id: 'fake', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:1/v1', maxParallel: 1, timeoutMs: 10_000 }];
  config.models = [{ id: 'm', provider: 'fake', model: 'x', contextLength: 65536, maxOutputTokens: 1024, vision: false }];
  config.routing = { chat: ['m'], background: [], retriesPerModel: 0 };
  writeFileSync(paths.config, JSON.stringify(config));
  const databasePath = join(dir, 'beat.db');
  const open = () => {
    const logs: string[] = [];
    const app = new App({ paths, databasePath, log: line => { logs.push(line); }, workerTimers: false, env: {}, adapterOverride: p => new FakeAdapter(p) });
    return { app, logs };
  };
  const keyOf = (app: App): string[] => app.notifications.list().map(n => n.dedup_key ?? '').filter(key => key.startsWith('judge-default-off'));
  const first = open();
  first.app.config();
  assert.equal(keyOf(first.app).length, 1, '最初の起動では知らせる');
  const firstKey = keyOf(first.app)[0];
  first.app.close();
  const second = open();
  try {
    second.app.config();
    assert.deepEqual(keyOf(second.app), [firstKey], '2 回目の起動では、新しい知らせを足さない');
    assert.equal(second.logs.filter(line => line.startsWith('[INFO] The judge is off (the default')).length, 1, 'ログは毎回 1 行');
  } finally { await second.app.shutdown(); }
});

test('J-4 読み直し: 起動し直すと、ファイルのオンに従う（起動の読み込みは持ち主が起動したときだけ）', async t => {
  const s = await startApp(t, off);
  editFile(s.paths.config, raw => { raw.routing.judgeMode = 'on'; });
  assert.equal(judgeOff(s.app.config()), true);
  const fresh = new ConfigStore(s.paths.config);
  assert.equal(judgeOff(fresh.current()), false);
  assert.equal(fresh.takeStartedOff(), false, 'オンで起動したときは「切で起動」の印は立たない');
  assert.equal(fresh.takeJudgeDefaultOff(), false);
});

test('J-4 読み直し: 起動ごとの知らせは、前の起動の同じ知らせ（24 時間の重複よけ）に飲まれない', () => {
  const db = openDatabase(':memory:', MIGRATIONS);
  const now = { at: 1_000_000 };
  const notifications = new Notifications(db, () => now.at);
  assert.ok(notifications.notify({ kind: 'health_alert', title: 'a', dedupKey: 'judge-off-start:boot-1' }));
  now.at += 60 * 60 * 1000;
  assert.ok(notifications.notify({ kind: 'health_alert', title: 'a', dedupKey: 'judge-off-start:boot-2' }), '次の起動の知らせは出る');
  assert.equal(notifications.notify({ kind: 'health_alert', title: 'a', dedupKey: 'judge-off-start:boot-2' }), undefined, '同じ起動の中では重ねない');
});

test('許可の刷新: data が beat の置き場そのものか置き場を含むときも、切を使える（切は確かめなしで通す意味ではなくなった）。画面からの切の保存も通る', async t => {
  const s = await startApp(t, {
    configure: c => { c.routing.judgeMode = 'off'; },
    paths: p => { const install = join(p.data, 'inst'); cpSync(join(APP_ROOT, 'templates'), join(install, 'templates'), { recursive: true }); return { ...p, templates: join(install, 'templates') }; },
  });
  assert.equal(judgeOff(s.app.config()), true, '起動でも切');
  assert.equal(s.logs.some(line => /judge stays on/iu.test(line)), false, s.logs.join('\n'));
  assert.equal(s.app.notifications.list().some(n => n.dedup_key?.startsWith('judge-off-blocked')), false);
  const config = s.app.config();
  const put = await s.json('/api/settings', 'PUT', { config: { ...config, routing: { ...config.routing, judgeMode: 'off' } } });
  assert.equal(put.status, 200, JSON.stringify(put.body).slice(0, 300));
  const other = new ConfigStore(s.paths.config);
  assert.equal(judgeOff(other.current()), true);
  assert.doesNotThrow(() => other.save({ ...other.current(), routing: { ...other.current().routing, judgeMode: 'off' } }));
});
