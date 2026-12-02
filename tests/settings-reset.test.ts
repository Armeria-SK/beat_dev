import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_SEARCH_ENGINES } from '../src/shared/search-engines.ts';
import { defaultConfig } from '../src/config/store.ts';
import { DEFAULT_PROTECT_FILES } from '../src/tools/hooks/protect-files.ts';
import { placePath } from '../src/tools/hooks/scope.ts';
import { buildPolicy } from '../src/tools/policy.ts';
import { accessWidening } from '../web/src/settings/access.ts';
import { startApp } from './app-setup.ts';
import { addRules, pathDenyRules, shellRules } from './helpers.ts';

const KEY = 'Zk3qP9xW7mB2vN8cLd5Tq1';
const ENV_TEXT = `# my keys\nFAKE_KEY=${KEY}\nOTHER=1\n`;

async function start(t: Parameters<typeof startApp>[0]) {
  const s = await startApp(t, {
    env: { FAKE_KEY: KEY },
    configure: c => {
      c.server.origins = ['https://me.example.ts.net'];
      c.timezone = 'Europe/Berlin';
      c.ui.explainLanguage = 'ja';
      c.tools.roots = [{ path: 'workspace', mode: 'write' }, { path: 'reference', mode: 'read' }];
      addRules(c, { deny: [...pathDenyRules(['~/private']), ...shellRules(['rm'])], ask: shellRules(['npm publish']) });
      c.tools.hooks.preToolUse = [{ matcher: 'shell_run', command: ['node', 'guard.js'], timeoutMs: 1000, onError: 'deny' }];
      c.tools.policies = { file_write: 'ask' };
      c.profile.name = 'Mine';
    },
  });
  writeFileSync(s.paths.env, ENV_TEXT);
  const backups = () => [s.paths.backups, dirname(s.paths.config)].flatMap(dir => (existsSync(dir) ? readdirSync(dir) : [])).filter(name => name.includes('.reset-'));
  return { ...s, backups };
}

test('Reset: 設定ファイルの控えを書いてから既定に戻し、控えの名前を返す。フォルダ・サーバー・鍵・会話は残す', async t => {
  const s = await start(t);
  const conversation = s.app.conversations.create({ title: 'kept' });
  const before = readFileSync(s.paths.config, 'utf8');
  const was = s.app.config();

  const done = await s.json('/api/settings/reset', 'POST', {});
  assert.equal(done.status, 200);
  assert.match(basename(done.body.backup), /^config\.json\.reset-\d{4}-\d{2}-\d{2}T[\d-]+Z\.bak$/u);
  assert.equal(dirname(done.body.backup), s.paths.backups, '控えは、道具が触れない backups フォルダに置く');
  assert.deepEqual(s.backups(), [basename(done.body.backup)]);
  assert.equal(readFileSync(done.body.backup, 'utf8'), before, '控えは戻す前の設定ファイルそのまま');
  assert.equal(placePath(done.body.backup, buildPolicy(s.app.config(), s.paths)).kind, 'deny', 'モデルの道具は控えを読めない・書けない');
  assert.equal(s.app.config().timezone, 'Europe/Berlin', '時刻帯は残す（予定の時刻がずれない）');
  assert.deepEqual(s.app.config().ui, { explainLanguage: 'ja' }, '説明の言語は残す（表示の好み。時刻帯と同じ）');

  const now = s.app.config();
  const fresh = defaultConfig();
  assert.deepEqual(now.models, []);
  assert.deepEqual(now.providers, fresh.providers);
  assert.deepEqual(now.routing, fresh.routing);
  assert.deepEqual(now.tools.hooks, { preToolUse: [DEFAULT_PROTECT_FILES], postToolUse: [] }, '組み込みの protect-files の既定の行は戻す（4-P）');
  assert.deepEqual(now.tools.policies, {});
  assert.deepEqual(now.tools.shell, fresh.tools.shell);
  assert.deepEqual(now.profile, fresh.profile);
  assert.deepEqual(now.tools.roots, was.tools.roots, 'フォルダは残す');
  assert.deepEqual(now.tools.permissions.deny, was.tools.permissions.deny, '触れないパス・断るコマンドは残す');
  assert.deepEqual(now.tools.permissions.ask, fresh.tools.permissions.ask, '聞く決まり・通す決まりは既定に戻す');
  assert.deepEqual(now.tools.permissions.allow, fresh.tools.permissions.allow);
  assert.deepEqual(now.server, was.server, '待ち受けと認証は残す');
  assert.deepEqual(JSON.parse(readFileSync(s.paths.config, 'utf8')), now, 'ファイルにも書かれている');
  assert.deepEqual(done.body.config, now);
  assert.deepEqual(done.body.models, []);

  assert.equal(readFileSync(s.paths.env, 'utf8'), ENV_TEXT, '.env は触らない');
  assert.equal(s.app.env.FAKE_KEY, KEY, '動いている環境の鍵も残る');
  assert.equal(s.app.conversations.get(conversation.id)?.title, 'kept');
  assert.equal(JSON.stringify(done.body).includes(KEY), false);
});

test('Reset の下見（GET）: 戻したあとの設定を返すだけで、何も書かない。広がる変更（フックが外れる・方針が緩む）を画面が数えられる', async t => {
  const s = await start(t);
  const before = readFileSync(s.paths.config, 'utf8');
  const preview = await s.json('/api/settings/reset', 'GET');
  assert.equal(preview.status, 200);
  assert.equal(readFileSync(s.paths.config, 'utf8'), before);
  assert.deepEqual(s.backups(), []);
  const kinds = accessWidening(s.app.config(), preview.body.config).map(a => a.kind);
  assert.deepEqual(kinds.filter(kind => kind !== 'web-search-engine-added').sort(), ['hook-removed', 'provider-key', 'rule-ask-removed', 'tool-policy-loosened'], '試験の設定には Anthropic が無いので、既定のプロバイダが戻るのも並ぶ。聞く決まり（npm publish）は既定に戻るので外れる');
  assert.equal(kinds.filter(kind => kind === 'web-search-engine-added').length, DEFAULT_SEARCH_ENGINES.length - 1, '試験の設定の検索先は DuckDuckGo だけなので、既定に戻すと残りの先が足される');
  const done = await s.json('/api/settings/reset', 'POST', {});
  assert.deepEqual(done.body.config, preview.body.config, '下見と実際は同じ');
});

test('Reset: 控えを書けないときは戻さない（409）。Origin の無い要求は届かない', async t => {
  const s = await start(t);
  const before = readFileSync(s.paths.config, 'utf8');
  s.app.configStore.backup = () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); };
  const refused = await s.json('/api/settings/reset', 'POST', {});
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'reset_no_backup');
  assert.match(refused.body.message, /EACCES/u);
  assert.equal(readFileSync(s.paths.config, 'utf8'), before);
  assert.equal(s.app.config().models.length, 2);

  const noOrigin = await fetch(`${s.origin}/api/settings/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noOrigin.status, 403);
});

test('Reset: 同じ時刻の控えがすでにあれば上書きしない', async t => {
  const s = await start(t);
  const made = s.app.configStore.backup(s.paths.backups, 1_800_000_000_000);
  assert.throws(() => s.app.configStore.backup(s.paths.backups, 1_800_000_000_000), { code: 'EEXIST' });
  assert.deepEqual(s.backups(), [basename(made)]);
});
