import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accessKey, accessWidening } from '../web/src/settings/access.ts';
import { applyEdits, diffConfig } from '../web/src/settings/merge.ts';
import type { Config } from '../web/src/settings/model.ts';
import { en } from '../web/src/i18n/en.ts';
import { DEFAULT_SEARCH_ENGINES } from '../src/shared/search-engines.ts';

function base(): Config {
  return {
    server: { host: '127.0.0.1', port: 4780, origins: [], tailscaleLogins: [] },
    tools: {
      roots: [{ path: 'workspace', mode: 'write' }, { path: '~/ref', mode: 'read' }],
      // 許可の決まり（tools.permissions）。触れないパスは file_read・file_write の 2 行で書く
      permissions: {
        allow: ['shell_run(git status *)'],
        ask: ['shell_run(npm *)'],
        deny: [...['~/.ssh', '~/.aws', '~/.gnupg', 'mine'].flatMap(path => [`file_read(${path})`, `file_write(${path})`]), 'shell_run(rm *)'],
      },
      shell: { enabled: true, envAllow: ['PATH'], timeoutSec: 120 },
      hooks: { preToolUse: [{ matcher: 'shell_run', command: ['node', 'guard.js'], timeoutMs: 30000, onError: 'deny' }], postToolUse: [] },
      web: { fetch: true, search: 'auto' },
    },
    worker: { enabled: true, maxRunsPerHour: 6 },
    memory: { userMaxChars: 1500 },
  };
}

const kinds = (before: Config, after: Config) => accessWidening(before, after).map(a => a.kind);

test('広がりの検出: 何も変えなければ無し。狭くなる変更や関係のない変更も無し', () => {
  assert.deepEqual(accessWidening(base(), structuredClone(base())), []);
  const narrower = structuredClone(base());
  narrower.tools.permissions.deny.push('file_read(~/secret)', 'file_write(~/secret)', 'shell_run(sudo *)', 'outside_roots');
  narrower.tools.roots = [{ path: 'workspace', mode: 'read' }];
  narrower.tools.shell.enabled = false;
  narrower.tools.permissions.allow = [];
  narrower.tools.permissions.ask.push('shell_run(curl *)');
  narrower.tools.shell.envAllow = [];
  narrower.tools.web.fetch = false;
  narrower.server.origins = [];
  narrower.memory.userMaxChars = 9999;
  narrower.worker.maxRunsPerHour = 2;
  assert.deepEqual(accessWidening(base(), narrower), []);
});

test('広がりの検出（フォルダ）: 触れないパスを外す（初めから入っているものは印つき）・フォルダを足す・読むだけを読み書きにする', () => {
  const after = structuredClone(base());
  after.tools.permissions.deny = after.tools.permissions.deny.filter((rule: string) => !/\((?:~\/\.ssh|mine)\)$/u.test(rule));
  after.tools.roots.push({ path: '~', mode: 'read' });
  after.tools.roots[1].mode = 'write';
  assert.deepEqual(accessWidening(base(), after), [
    { kind: 'deny-removed', path: '~/.ssh', builtin: true },
    { kind: 'deny-removed', path: 'mine', builtin: false },
    { kind: 'root-write', path: '~/ref', broad: null },
    { kind: 'root-added', path: '~', mode: 'read', broad: 'home' },
  ]);
});

test('広がりの検出（JSON の欄からのフォルダ）: roots の追加と read → write は、設定全体を書き換えても拾う', () => {
  const draft = structuredClone(base());
  draft.tools.roots = [{ path: 'workspace', mode: 'write' }, { path: '~/ref', mode: 'write' }, { path: 'C:\\', mode: 'write' }];
  const merged = applyEdits(base(), diffConfig(base(), draft));
  assert.deepEqual(accessWidening(base(), merged.config), [
    { kind: 'root-write', path: '~/ref', broad: null },
    { kind: 'root-added', path: 'C:\\', mode: 'write', broad: 'filesystem' },
  ]);
});

test('広がりの検出（シェル）: 有効にする・承認なしに足す・承認や止めるから外す・環境変数を渡す', () => {
  const off = base();
  off.tools.shell.enabled = false;
  const on = structuredClone(off);
  on.tools.shell.enabled = true;
  assert.deepEqual(kinds(off, on), ['shell-enabled']);
  const after = structuredClone(base());
  after.tools.permissions.allow.push('shell_run(curl *)');
  after.tools.permissions.ask = [];
  after.tools.permissions.deny = after.tools.permissions.deny.filter((rule: string) => rule !== 'shell_run(rm *)');
  after.tools.shell.envAllow.push('OPENAI_API_KEY');
  assert.deepEqual(accessWidening(base(), after), [
    { kind: 'rule-allow-added', rule: 'shell_run(curl *)', runsCode: true },
    { kind: 'rule-ask-removed', rule: 'shell_run(npm *)' },
    { kind: 'rule-deny-removed', rule: 'shell_run(rm *)', builtin: false },
    { kind: 'shell-env-added', name: 'OPENAI_API_KEY' },
  ]);
});

test('広がりの検出（承認まわり・Web）: deny の outside_roots を外して承認に・取得と検索を入れる', () => {
  const strict = base();
  strict.tools.permissions.deny.push('outside_roots');
  strict.tools.web.fetch = false;
  strict.tools.web.search = 'off';
  const loose = structuredClone(strict);
  loose.tools.permissions.deny = loose.tools.permissions.deny.filter((rule: string) => rule !== 'outside_roots');
  loose.tools.web.fetch = true;
  loose.tools.web.search = 'auto';
  assert.deepEqual(kinds(strict, loose), ['outside-loosened', 'web-fetch-on', 'web-search-on']);
  const oldKey = structuredClone(base()) as Config & { tools: Record<string, unknown> };
  oldKey.tools.taintEscalation = false;
  assert.deepEqual(kinds(base(), oldKey), [], '消した鍵（tools.taintEscalation）を切っても、広がりには数えない');
});

test('広がりの検出（フック）: 足す・書き換える・使う前のものを外す。同じ中身や並べ替えだけなら無し、使ったあとのフックを外すのは数えない', () => {
  const hook = (matcher: string, ...command: string[]) => ({ matcher, command, timeoutMs: 1000, onError: 'deny' });
  const before = base();
  before.tools.hooks = { preToolUse: [hook('a', 'x'), hook('b', 'y')], postToolUse: [hook('p', 'z')] };

  const added = structuredClone(before);
  added.tools.hooks.preToolUse.push(hook('c', 'w'));
  assert.deepEqual(accessWidening(before, added), [{ kind: 'hook-added', stage: 'preToolUse', hook: { matcher: 'c', command: ['w'] } }]);

  const edited = structuredClone(before);
  edited.tools.hooks.preToolUse[1] = { ...hook('b', 'y', '--loose'), onError: 'ask' };
  assert.deepEqual(accessWidening(before, edited), [{ kind: 'hook-edited', stage: 'preToolUse', hook: { matcher: 'b', command: ['y', '--loose'] } }]);

  const reordered = structuredClone(before);
  reordered.tools.hooks.preToolUse.reverse();
  assert.deepEqual(accessWidening(before, reordered), [], '並べ替えだけなら変わっていない');

  const removedPre = structuredClone(before);
  removedPre.tools.hooks.preToolUse = [hook('a', 'x')];
  assert.deepEqual(accessWidening(before, removedPre), [{ kind: 'hook-removed', stage: 'preToolUse', hook: { matcher: 'b', command: ['y'] } }]);

  const removedPost = structuredClone(before);
  removedPost.tools.hooks.postToolUse = [];
  assert.deepEqual(accessWidening(before, removedPost), [], '使ったあとのフックを外しても、道具を止める力は減らない');

  const swapOne = structuredClone(before);
  swapOne.tools.hooks.preToolUse = [hook('a', 'x'), hook('c', 'w'), hook('d', 'v')];
  assert.deepEqual(accessWidening(before, swapOne).map(a => a.kind), ['hook-edited', 'hook-added'], '1 つ書き換え + 1 つ追加');

  const post = structuredClone(before);
  post.tools.hooks.postToolUse.push(hook('q', 'r'));
  assert.deepEqual(accessWidening(before, post), [{ kind: 'hook-added', stage: 'postToolUse', hook: { matcher: 'q', command: ['r'] } }]);
});

test('広がりの検出（組み込みの Protect files）: 一覧を減らす・対象の道具を変える・止める・消すは確かめを出す。一覧に足すだけ（守りを強めるだけ）なら出さない（Settings › Hooks の Edit とスイッチと Remove、backlog 520）', () => {
  const protect = { matcher: '.*', builtin: 'protect-files', always: ['.github/workflows/**', 'package.json'] };
  const before = base();
  before.tools.hooks = { preToolUse: [protect], postToolUse: [] };
  const summary = { matcher: '.*', command: ['protect-files'] };
  const lists: Array<[string, Record<string, unknown>]> = [
    ['always を減らす', { ...protect, always: [] }],
    ['対象の道具を変える', { ...protect, matcher: 'file_write' }],
    ['足すのと一緒に対象の道具を変える', { ...protect, matcher: 'file_write', always: ['.github/workflows/**', 'deploy/**'] }],
    ['足すのと一緒に別のものを減らす', { ...protect, always: ['package.json', 'deploy/**'] }],
  ];
  const stronger: Array<[string, Record<string, unknown>]> = [
    ['always を足す', { ...protect, always: ['.github/workflows/**', 'package.json', 'deploy/**'] }],
    ['いくつも足す（並びが変わっても）', { ...protect, always: ['tsconfig.json', 'deploy/**', 'package.json', '.github/workflows/**'] }],
  ];
  for (const [label, changed] of stronger) {
    const after = structuredClone(before);
    after.tools.hooks.preToolUse = [changed];
    assert.deepEqual(accessWidening(before, after), [], label);
  }
  const wasOff = structuredClone(before);
  wasOff.tools.hooks.preToolUse = [{ ...protect, enabled: false }];
  const onAndMore = structuredClone(before);
  onAndMore.tools.hooks.preToolUse = [{ ...protect, always: ['.github/workflows/**', 'package.json', 'deploy/**'] }];
  assert.deepEqual(accessWidening(wasOff, onAndMore), [], '止めていたものを動かして足すのも、守りが強くなるだけ');
  const offAndMore = structuredClone(before);
  offAndMore.tools.hooks.preToolUse = [{ ...protect, always: ['.github/workflows/**', 'deploy/**'], enabled: false }];
  assert.ok(accessWidening(before, offAndMore).length > 0, '足しても、止めるなら確かめを出す');
  const withCommand = structuredClone(before);
  withCommand.tools.hooks.preToolUse = [{ matcher: 'b', command: ['y'] }, protect];
  const commandEdited = structuredClone(before);
  commandEdited.tools.hooks.preToolUse = [{ matcher: 'b', command: ['y', '--loose'] }, { ...protect, always: ['.github/workflows/**', 'package.json', 'deploy/**'] }];
  assert.deepEqual(accessWidening(withCommand, commandEdited), [{ kind: 'hook-edited', stage: 'preToolUse', hook: { matcher: 'b', command: ['y', '--loose'] } }], '一緒に直したコマンドのフックは、これまでどおり出す');
  for (const [label, changed] of lists) {
    const after = structuredClone(before);
    after.tools.hooks.preToolUse = [changed];
    assert.deepEqual(accessWidening(before, after).map(a => a.kind), ['hook-edited'], label);
  }
  const off = structuredClone(before);
  off.tools.hooks.preToolUse = [{ ...protect, enabled: false }];
  assert.deepEqual(accessWidening(before, off), [{ kind: 'hook-disabled', stage: 'preToolUse', hook: summary }]);
  const removed = structuredClone(before);
  removed.tools.hooks.preToolUse = [];
  assert.deepEqual(accessWidening(before, removed), [{ kind: 'hook-removed', stage: 'preToolUse', hook: summary }]);
});

test('広がりの検出（外からの入口）: 開ける場所を足す・Tailscale の許可を増やす / 空にする・待ち受けを外へ', () => {
  const before = base();
  before.server.tailscaleLogins = ['me@example.com'];
  const after = structuredClone(before);
  after.server.origins = ['http://a.ts.net'];
  after.server.tailscaleLogins = ['me@example.com', 'you@example.com'];
  after.server.host = '0.0.0.0';
  assert.deepEqual(accessWidening(before, after), [
    { kind: 'origin-added', origin: 'http://a.ts.net' },
    { kind: 'login-added', login: 'you@example.com' },
    { kind: 'host-exposed', host: '0.0.0.0' },
  ]);
  const cleared = structuredClone(before);
  cleared.server.tailscaleLogins = [];
  assert.deepEqual(accessWidening(before, cleared), [{ kind: 'logins-cleared' }]);
  const first = structuredClone(base());
  first.server.tailscaleLogins = ['me@example.com'];
  assert.deepEqual(accessWidening(base(), first), [], '空のとき（誰でも）に足すのは、狭くなる');
  const back = structuredClone(after);
  back.server.host = 'localhost';
  assert.equal(accessWidening({ ...after }, back).some(a => a.kind === 'host-exposed'), false, '内向きの名前に戻すのは広がりではない');
  const same = structuredClone(after);
  assert.equal(accessWidening(after, same).some(a => a.kind === 'host-exposed'), false, '変えていなければ数えない');
});

test('広がりの検出: 項目が無い設定でも落ちず、既定値で比べる', () => {
  assert.deepEqual(accessWidening({}, {}), []);
  assert.deepEqual(accessWidening({}, { tools: { shell: { enabled: true } } }), [], '既定ですでに有効');
  assert.deepEqual(accessWidening({ tools: { shell: { enabled: false } } }, { tools: {} }), ['shell-enabled'].map(kind => ({ kind })), '項目が消えると既定（有効）に戻る');
  assert.deepEqual(accessWidening({ tools: null }, { tools: 'x', server: [] } as Config), []);
});

test('保存の流れ: 最新の設定と、自分の編集を当てた結果を比べるので、ほかの場所が先に広げた分は確認に出ない', () => {
  const saved = base();
  const latest = structuredClone(saved);
  latest.tools.permissions.deny = latest.tools.permissions.deny.filter((rule: string) => !rule.endsWith('(~/.ssh)'));
  latest.tools.shell.envAllow.push('SECRET');
  const draft = structuredClone(saved);
  draft.memory.userMaxChars = 2000;
  const merged = applyEdits(latest, diffConfig(saved, draft));
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(accessWidening(latest, merged.config), [], '自分が広げたものだけが対象');
  const draft2 = structuredClone(saved);
  draft2.tools.permissions.allow.push('shell_run(wget *)');
  const merged2 = applyEdits(latest, diffConfig(saved, draft2));
  assert.deepEqual(accessWidening(latest, merged2.config), [{ kind: 'rule-allow-added', rule: 'shell_run(wget *)', runsCode: true }]);
});

test('確認の印: 同じ広がりなら同じ、違えば違う', () => {
  const a = accessWidening(base(), Object.assign(structuredClone(base()), { server: { host: '0.0.0.0' } }));
  const b = accessWidening(base(), Object.assign(structuredClone(base()), { server: { host: '0.0.0.0' } }));
  assert.equal(accessKey(a), accessKey(b));
  assert.notEqual(accessKey(a), accessKey([]));
});

test('辞書: 広がりの文は en にあり、差し込みが入る', () => {
  const keys = Object.keys(en).filter(k => k.startsWith('access.'));
  assert.ok(keys.length >= 20, `${keys.length} 件しか読めていない`);
  const line = (en['access.hookAdded'] as (a: string, b: string) => string)('before use', 'shell_run → node guard.js');
  assert.equal(line, 'Add a hook (before use): shell_run → node guard.js');
});

test('広がりの検出（プロバイダの外向き）: 送り先がこの PC の外のアドレスに変わる・足される / 使うキーが増える・変わる。キーと一緒に外へ出る組み合わせも両方並べる', () => {
  const before: Config = {
    providers: [
      { id: 'local', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:1234/v1' },
      { id: 'claude', kind: 'anthropic' },
    ],
  };
  // 送り先を悪意のあるアドレスに変え、手元のキーを使わせる
  const evil = structuredClone(before);
  evil.providers[0].baseUrl = 'https://evil.example/v1';
  evil.providers[0].apiKeyEnv = 'GITHUB_TOKEN';
  assert.deepEqual(accessWidening(before, evil), [
    { kind: 'provider-url', id: 'local', url: 'https://evil.example/v1' },
    { kind: 'provider-key', id: 'local', env: 'GITHUB_TOKEN' },
  ]);
  // 新しいプロバイダを、外のアドレスで足す
  const added = structuredClone(before);
  added.providers.push({ id: 'remote', kind: 'openai_compatible', baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'EXAMPLE_KEY' });
  assert.deepEqual(accessWidening(before, added), [
    { kind: 'provider-url', id: 'remote', url: 'https://api.example.com/v1' },
    { kind: 'provider-key', id: 'remote', env: 'EXAMPLE_KEY' },
  ]);
  // キーだけ変える・足す
  const key = structuredClone(before);
  key.providers[0].apiKeyEnv = 'SOME_KEY';
  assert.deepEqual(accessWidening(before, key), [{ kind: 'provider-key', id: 'local', env: 'SOME_KEY' }]);
  const swapped = structuredClone(key);
  swapped.providers[0].apiKeyEnv = 'OTHER_KEY';
  assert.deepEqual(accessWidening(key, swapped), [{ kind: 'provider-key', id: 'local', env: 'OTHER_KEY' }]);
  // 同じ LAN のアドレスも、この PC の外
  const lan = structuredClone(before);
  lan.providers[0].baseUrl = 'http://192.168.1.20:8000/v1';
  assert.deepEqual(accessWidening(before, lan), [{ kind: 'provider-url', id: 'local', url: 'http://192.168.1.20:8000/v1' }]);
});

test('広がりの検出（プロバイダの外向き）: 内向きのままの変更・同じ送り先・キーを外す・Anthropic の既定のキー・名前の付け替えは数えない', () => {
  const before: Config = {
    providers: [
      { id: 'local', kind: 'openai_compatible', baseUrl: 'http://127.0.0.1:1234/v1', apiKeyEnv: 'LOCAL_KEY' },
      { id: 'remote', kind: 'openai_compatible', baseUrl: 'https://api.example.com/v1', apiKeyEnv: 'EXAMPLE_KEY' },
      { id: 'claude', kind: 'anthropic' },
    ],
  };
  const quiet = structuredClone(before);
  quiet.providers[0].baseUrl = 'http://localhost:9999/v1';
  assert.deepEqual(accessWidening(before, quiet), [], '内向きどうしの変更');
  quiet.providers[0].baseUrl = 'http://[::1]:8080/v1';
  assert.deepEqual(accessWidening(before, quiet), [], '::1');
  quiet.providers[0].baseUrl = 'http://127.0.0.2:8080/v1';
  assert.deepEqual(accessWidening(before, quiet), [], '127.x.x.x');
  const samePlace = structuredClone(before);
  samePlace.providers[1].baseUrl = 'https://api.example.com/v2/other';
  assert.deepEqual(accessWidening(before, samePlace), [], '同じ送り先の中の変更');
  const lessKey = structuredClone(before);
  delete lessKey.providers[0].apiKeyEnv;
  delete lessKey.providers[1].apiKeyEnv;
  assert.deepEqual(accessWidening(before, lessKey), [], 'キーを外す');
  const explicitDefault = structuredClone(before);
  explicitDefault.providers[2].apiKeyEnv = 'ANTHROPIC_API_KEY';
  assert.deepEqual(accessWidening(before, explicitDefault), [], 'Anthropic の既定のキーを明示するだけ');
  const otherKey = structuredClone(before);
  otherKey.providers[2].apiKeyEnv = 'MY_ANTHROPIC';
  assert.deepEqual(accessWidening(before, otherKey), [{ kind: 'provider-key', id: 'claude', env: 'MY_ANTHROPIC' }]);
  const renamed = structuredClone(before);
  renamed.providers[1].id = 'remote2';
  assert.deepEqual(accessWidening(before, renamed), [], '送り先もキーも同じ名前の付け替え');
  const renamedAndChanged = structuredClone(renamed);
  renamedAndChanged.providers[1].baseUrl = 'https://other.example.net/v1';
  assert.deepEqual(accessWidening(before, renamedAndChanged), [
    { kind: 'provider-url', id: 'remote2', url: 'https://other.example.net/v1' },
    { kind: 'provider-key', id: 'remote2', env: 'EXAMPLE_KEY' },
  ], '付け替えと同時に送り先を変えれば、新しい送り先へキーが出ていくので両方数える');
  assert.deepEqual(accessWidening({}, { providers: 'x' } as Config), [], '形の違う設定でも落ちない');
  assert.deepEqual(accessWidening({ providers: [null, 3] } as unknown as Config, { providers: [null, 3] } as unknown as Config), []);
});

test('7-4: 古い鍵 worker.selfTasksNeedApproval を外しても広がりに数えない（beat が自分で決めたタスクは設定に関わらず必ず提案になるため）', () => {
  const gated: Config = { worker: { selfTasksNeedApproval: true } };
  const ungated = structuredClone(gated);
  ungated.worker.selfTasksNeedApproval = false;
  assert.deepEqual(accessWidening(gated, ungated), []);
});

test('広がりの検出（待ち受け）: 内向きの別の書き方（127.0.0.2・localhost・::1）への変更は数えない', () => {
  const before: Config = { server: { host: '127.0.0.1' } };
  for (const host of ['127.0.0.2', 'localhost', '::1']) assert.deepEqual(accessWidening(before, { server: { host } }), [], host);
  assert.deepEqual(accessWidening(before, { server: { host: '0.0.0.0' } }), [{ kind: 'host-exposed', host: '0.0.0.0' }]);
  assert.deepEqual(accessWidening(before, { server: { host: '192.168.1.5' } }), [{ kind: 'host-exposed', host: '192.168.1.5' }]);
});

test('広がりの検出（道具ごとの方針）: 止める → 承認を求める・承認なし、承認を求める → 承認なし、項目を消す（= 承認なし）は広がり。厳しくする変更・方針を持てない道具・読めない値は数えない', () => {
  const withPolicies = (policies: Record<string, unknown> | undefined): Config => ({ tools: policies === undefined ? {} : { policies } });
  const loosened = (tool: string, from: string, to: string) => ({ kind: 'tool-policy-loosened', tool, from, to });
  // 緩める
  assert.deepEqual(accessWidening(withPolicies({ shell_run: 'block' }), withPolicies({ shell_run: 'ask' })), [loosened('shell_run', 'block', 'ask')]);
  assert.deepEqual(accessWidening(withPolicies({ shell_run: 'block' }), withPolicies({ shell_run: 'allow' })), [loosened('shell_run', 'block', 'allow')]);
  assert.deepEqual(accessWidening(withPolicies({ file_write: 'ask' }), withPolicies({ file_write: 'allow' })), [loosened('file_write', 'ask', 'allow')]);
  assert.deepEqual(accessWidening(withPolicies({ file_write: 'ask' }), withPolicies({})), [loosened('file_write', 'ask', 'allow')], '項目を消すのは承認なしに戻すこと');
  assert.deepEqual(accessWidening(withPolicies({ file_write: 'block' }), withPolicies(undefined)), [loosened('file_write', 'block', 'allow')], 'policies ごと消えても同じ');
  assert.deepEqual(accessWidening(withPolicies({ shell_run: 'block', file_write: 'ask', web_fetch: 'ask' }), withPolicies({ shell_run: 'ask', file_write: 'allow', web_fetch: 'block' })), [
    loosened('file_write', 'ask', 'allow'), loosened('shell_run', 'block', 'ask'),
  ], '名前順。厳しくした web_fetch は含めない');
  // 厳しくする・変えない
  for (const [from, to] of [['allow', 'ask'], ['allow', 'block'], ['ask', 'block'], ['ask', 'ask'], ['block', 'block']]) {
    assert.deepEqual(accessWidening(withPolicies({ shell_run: from }), withPolicies({ shell_run: to })), [], `${from} → ${to}`);
  }
  assert.deepEqual(accessWidening(withPolicies(undefined), withPolicies({ shell_run: 'block', file_write: 'ask' })), [], '足すのは厳しくすること');
  // サーバーが無視するものは、緩めても何も広がらない: 方針を持てない道具、読めない値は allow 扱い
  assert.deepEqual(accessWidening(withPolicies({ task_complete: 'block', task_checkpoint: 'ask' }), withPolicies({})), []);
  assert.deepEqual(accessWidening(withPolicies({ shell_run: 'nope' }), withPolicies({ shell_run: 'allow' })), [], '読めない値は allow と同じ');
  assert.deepEqual(accessWidening(withPolicies({ shell_run: 'block' }), withPolicies({ shell_run: 'nope' })), [loosened('shell_run', 'block', 'allow')], '読めない値に書き換えても、緩めたことになる');
  // 確かめた内容と書く直前に数え直した内容が同じかを見る印は、緩め方が変われば変わる
  const toAsk = accessWidening(withPolicies({ shell_run: 'block' }), withPolicies({ shell_run: 'ask' }));
  const toAllow = accessWidening(withPolicies({ shell_run: 'block' }), withPolicies({ shell_run: 'allow' }));
  assert.notEqual(accessKey(toAsk), accessKey(toAllow));
});

test('広がりの確かめの文: 道具ごとの方針を緩める行は、道具の名前と前後の方針（辞書の名前）を出す。en の辞書にある', () => {
  assert.equal(typeof en['access.toolPolicy'], 'function');
  assert.match(en['access.toolPolicy']('shell_run', en['ui.tools.block'], en['ui.tools.ask']), /shell_run.*"Block".*"Ask"/u);
  assert.match(en['access.outside'], /outside the allowed folders/u);
  assert.match(en['access.outside'], /outside_roots/u, '外す決まりの名前を出す');
  assert.doesNotMatch(en['mode.autoDesc'], /Ask for approval/u, 'Normal の説明も、Skills の行に無い古い方針の名前を使わない');
});

// ---- AU-6c: ブラウザ ----
const withBrowser = (patch: Record<string, unknown>): Config => {
  const c = structuredClone(base());
  (c.tools as Record<string, unknown>).browser = { enabled: false, headless: true, limits: { maxTabs: 3, maxMbPerMinute: 50, navigationTimeoutSec: 30 }, ...patch };
  return c;
};

// 操作してよいサイトは、許可の決まり browser_act(domain:…) の allow（古い tools.browser.sites は読むときにここへ移る）
const withSites = (...sites: string[]): Config => {
  const c = withBrowser({});
  c.tools.permissions.allow = [...c.tools.permissions.allow, ...sites.map(site => `browser_act(domain:${site})`)];
  return c;
};

test('広がりの検出（ブラウザ）: 有効にする・操作してよいサイトを足す・=example.com を example.com に広げる・上限を上げる', () => {
  // 無効 → 有効（設定が無かった状態からでも）
  assert.deepEqual(kinds(base(), withBrowser({ enabled: true })), ['browser-enabled']);
  assert.deepEqual(kinds(withBrowser({}), withBrowser({ enabled: true })), ['browser-enabled']);
  // サイトを足す（1 つにつき 1 行）
  const added = accessWidening(withSites(), withSites('example.com', '=mail.example.org'));
  assert.deepEqual(added, [
    { kind: 'rule-allow-added', rule: 'browser_act(domain:example.com)', runsCode: false },
    { kind: 'rule-allow-added', rule: 'browser_act(domain:=mail.example.org)', runsCode: false },
  ]);
  // 「そのホストだけ」を「サブドメインも」に広げる（外して足すので、足した決まりが 1 行出る）
  const widened = accessWidening(withSites('=example.com'), withSites('example.com'));
  assert.deepEqual(widened, [{ kind: 'rule-allow-added', rule: 'browser_act(domain:example.com)', runsCode: false }]);
  // 上限を上げる（tools.browser の limits）
  const raised = accessWidening(withBrowser({}), withBrowser({ limits: { maxTabs: 8, maxMbPerMinute: 50, navigationTimeoutSec: 30 } }));
  assert.deepEqual(raised, [{ kind: 'limit-raised', key: 'tools.browser.maxTabs', from: 3, to: 8 }]);
});

test('広がりの検出（ブラウザ）: 狭める変更（サイトを消す・無効にする・見えるブラウザにする・上限を下げる・サイトを =ホストだけ に狭める）は出ない。手元のモデルの設定（browser-local）も作らない', () => {
  const before = withBrowser({ enabled: true, headless: true, limits: { maxTabs: 5, maxMbPerMinute: 50, navigationTimeoutSec: 30 } });
  before.tools.permissions.allow.push('browser_act(domain:example.com)', 'browser_act(domain:b.example.net)');
  const after = withBrowser({ enabled: false, headless: false, limits: { maxTabs: 2, maxMbPerMinute: 10, navigationTimeoutSec: 30 } });
  after.tools.permissions.allow.push('browser_act(domain:=example.com)');
  // example.com → =example.com は狭まる。=example.com が増えるが、広がりではない
  assert.deepEqual(accessWidening(before, after), []);
  const enabled = withBrowser({ enabled: true });
  enabled.tools.permissions.allow.push('browser_act(domain:example.com)');
  assert.deepEqual(accessWidening(before, enabled), []);
  // 変えていなければ何も出ない
  assert.deepEqual(accessWidening(before, structuredClone(before)), []);
  // 手元のモデルでも使う、という設定は作らない（どんな名前でも browser-local は出ない）
  assert.ok(!accessWidening(base(), withBrowser({ enabled: true, localOk: true })).some(a => a.kind === ('browser-local' as string)));
});

test('広がりの検出（ブラウザの実行ファイル）: channel を path にする・executablePath を足す/変えると browser-executable。auto/chrome に戻す・path を空にするのは出ない', () => {
  const exe = ['browser-executable'];
  // auto → path
  assert.deepEqual(kinds(withBrowser({ channel: 'auto' }), withBrowser({ channel: 'path', executablePath: 'C:\\tools\\chrome.exe' })), exe);
  // 設定が無かった状態 → path
  assert.deepEqual(kinds(withBrowser({}), withBrowser({ channel: 'path', executablePath: 'C:\\tools\\chrome.exe' })), exe);
  // path のまま実行ファイルを変える
  assert.deepEqual(kinds(withBrowser({ channel: 'path', executablePath: 'C:\\a\\chrome.exe' }), withBrowser({ channel: 'path', executablePath: 'C:\\b\\chrome.exe' })), exe);
  // channel が auto のまま executablePath を足す・変える
  assert.deepEqual(kinds(withBrowser({ channel: 'auto' }), withBrowser({ channel: 'auto', executablePath: 'C:\\tools\\chrome.exe' })), exe);
  assert.deepEqual(kinds(withBrowser({ channel: 'chrome', executablePath: 'C:\\a\\chrome.exe' }), withBrowser({ channel: 'chrome', executablePath: 'C:\\b\\chrome.exe' })), exe);
  // 1 回の変更で 1 行（channel と executablePath を同時に変えても）
  assert.equal(accessWidening(withBrowser({}), withBrowser({ channel: 'path', executablePath: 'C:\\tools\\chrome.exe' })).filter(a => a.kind === 'browser-executable').length, 1);
  // 狭める・変えない: 出ない
  const path = withBrowser({ channel: 'path', executablePath: 'C:\\tools\\chrome.exe' });
  assert.deepEqual(kinds(path, withBrowser({ channel: 'auto', executablePath: 'C:\\tools\\chrome.exe' })), []);
  assert.deepEqual(kinds(path, withBrowser({ channel: 'chrome', executablePath: 'C:\\tools\\chrome.exe' })), []);
  assert.deepEqual(kinds(path, withBrowser({ channel: 'path' })), []);
  assert.deepEqual(kinds(path, withBrowser({ channel: 'auto' })), []);
  assert.deepEqual(kinds(path, structuredClone(path)), []);
  assert.deepEqual(kinds(withBrowser({ channel: 'auto' }), withBrowser({ channel: 'chrome' })), []);
});

test('辞書（ブラウザの実行ファイル）: access.browserExecutable は en にあり、Chrome 以外を起動しうることを言う', () => {
  assert.equal(typeof (en as Record<string, unknown>)['access.browserExecutable'], 'string');
  assert.ok(String(en['access.browserExecutable']).length > 10);
});

test('辞書（ブラウザ・許可の決まり）: 広がりの文は en にあり、決まりの文字をそのまま出す', () => {
  assert.ok((en as Record<string, unknown>)['access.browserEnabled']);
  assert.match(en['access.ruleAllow']('browser_act(domain:=mail.example.org)'), /browser_act\(domain:=mail\.example\.org\)/u);
  assert.match(en['access.ruleAsk']('shell_run(npm *)'), /shell_run\(npm \*\)/u);
  assert.match(en['access.ruleDeny']('file_read(~/.ssh)'), /file_read\(~\/\.ssh\)/u);
  for (const key of ['access.shellAllow', 'access.shellAllowCode', 'access.shellAsk', 'access.shellDeny', 'access.browserSiteAdded', 'access.browserSiteWidened']) assert.ok(!(key in en), `${key}: 古い鍵の文は無い`);
});
test('広がりの検出（検索先）: tools.web.engines に前に無かった先を足すと 1 つずつ。外す・並べ替えるだけなら無し。書いていない側は既定の先として比べる', () => {
  const before = base();
  before.tools.web.engines = ['duckduckgo-html', 'wikipedia'];
  const more = structuredClone(before);
  more.tools.web.engines = ['duckduckgo-html', 'bing', 'wikipedia', 'mojeek'];
  assert.deepEqual(accessWidening(before, more), [{ kind: 'web-search-engine-added', engine: 'bing' }, { kind: 'web-search-engine-added', engine: 'mojeek' }]);
  const fewer = structuredClone(before);
  fewer.tools.web.engines = ['wikipedia'];
  assert.deepEqual(kinds(before, fewer), []);
  const reordered = structuredClone(before);
  reordered.tools.web.engines = ['wikipedia', 'duckduckgo-html'];
  assert.deepEqual(kinds(before, reordered), []);
  const unset = base();
  const narrowed = structuredClone(unset);
  narrowed.tools.web.engines = ['bing'];
  assert.deepEqual(kinds(unset, narrowed), [], '既定の先から絞るのは広がりではない');
  assert.deepEqual(accessWidening(before, unset), DEFAULT_SEARCH_ENGINES.filter(id => !['duckduckgo-html', 'wikipedia'].includes(id)).map(engine => ({ kind: 'web-search-engine-added', engine })), '既定に戻すと、既定の先のうち無かったものが足される');
  assert.match((en as any)['access.webSearchEngine']('bing'), /search site "bing"/u);
});
