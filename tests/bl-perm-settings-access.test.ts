import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultConfig } from '../src/config/store.ts';
import { en } from '../web/src/i18n/en.ts';
import { accessWidening } from '../web/src/settings/access.ts';
import type { Config } from '../web/src/settings/model.ts';
import { DEFAULT_DENY, DEFAULT_DENY_RULES, denyFolderOf, foldersFromConfig } from '../web/src/skills-meta.ts';
import { planSave } from '../web/src/ui/settings/commit.ts';

// 許可の刷新 第 1 弾 手順 8: 画面の広がりの検出は、新しい許可の決まり（tools.permissions）を読む。
// 聞かずに通す決まりを足す・先に聞く決まりを外す・断る決まりを外す、を数える。古い鍵は、サーバーが読むときに決まりへ移すので、同じものとして数える

const base = (): Config => structuredClone(defaultConfig()) as unknown as Config;
const withPermissions = (patch: Partial<Record<'allow' | 'ask' | 'deny', string[]>>): Config => {
  const c = base();
  c.tools.permissions = { ...c.tools.permissions, ...patch };
  return c;
};

test('既定の設定は、触れないパス（~/.ssh・~/.aws・~/.gnupg）を file_read・file_write の決まりで持つ。画面の DEFAULT_DENY・DEFAULT_DENY_RULES と同じ', () => {
  assert.deepEqual(base().tools.permissions.deny, [...DEFAULT_DENY_RULES]);
  assert.deepEqual(foldersFromConfig(base()).deny, [...DEFAULT_DENY]);
  assert.deepEqual(accessWidening(base(), structuredClone(base())), []);
});

test('denyFolderOf: ワイルドカードの無い file_read・file_write のパスだけがフォルダの断り。シェル・ホスト・outside_roots・書けない行は違う', () => {
  assert.equal(denyFolderOf('file_read(~/.ssh)'), '~/.ssh');
  assert.equal(denyFolderOf('Write(C:\\keys)'), 'C:/keys', 'Claude Code の名前も、\\ は / に直して読む');
  for (const rule of ['file_read(~/.ssh/**)', 'file_read(a/*.pem)', 'shell_run(rm *)', 'web_fetch(domain:a.example)', 'outside_roots', 'file_read(', 'file_read', '']) assert.equal(denyFolderOf(rule), undefined, rule);
});

test('allow に足す: 1 つ足すごとに 1 行。シェルの決まりは「コードを確かめずに動かす」かを付け、重ねた同じ行は 1 つ。足していなければ無し', () => {
  const before = withPermissions({ allow: ['shell_run(git status *)'] });
  const after = withPermissions({ allow: ['shell_run(git status *)', 'shell_run(npm test *)', 'shell_run(npm test *)', 'file_write(~/notes/**)', 'web_fetch(domain:example.com)'] });
  assert.deepEqual(accessWidening(before, after), [
    { kind: 'rule-allow-added', rule: 'shell_run(npm test *)', runsCode: true },
    { kind: 'rule-allow-added', rule: 'file_write(~/notes/**)', runsCode: false },
    { kind: 'rule-allow-added', rule: 'web_fetch(domain:example.com)', runsCode: false },
  ]);
  assert.deepEqual(accessWidening(after, before), [], '外すのは狭くなる');
  assert.equal(planSave(before, c => ({ ...c, tools: { ...c.tools, permissions: { ...c.tools.permissions, allow: [...c.tools.permissions.allow, 'shell_run(make *)'] } } }), null).kind, 'confirm', '足す保存は確かめを出す');
});

test('ask・deny から外す: 外した行ごとに 1 行。足す・並べ替えるだけなら無し。初めから入っている断りには印', () => {
  const before = withPermissions({ ask: ['shell_run(npm publish *)', 'web_fetch(domain:a.example)'], deny: [...DEFAULT_DENY_RULES, 'shell_run(rm *)'] });
  const removedAsk = withPermissions({ ask: ['web_fetch(domain:a.example)'], deny: before.tools.permissions.deny });
  assert.deepEqual(accessWidening(before, removedAsk), [{ kind: 'rule-ask-removed', rule: 'shell_run(npm publish *)' }]);
  const removedDeny = withPermissions({ ask: before.tools.permissions.ask, deny: DEFAULT_DENY_RULES.filter(rule => rule !== 'file_read(~/.aws)') });
  assert.deepEqual(accessWidening(before, removedDeny), [
    { kind: 'rule-deny-removed', rule: 'file_read(~/.aws)', builtin: true },
    { kind: 'rule-deny-removed', rule: 'shell_run(rm *)', builtin: false },
  ], '読み書きの片方（file_read）だけ外したときは、フォルダの確かめではなく、外した決まりの行');
  const grown = withPermissions({ ask: [...before.tools.permissions.ask, 'shell_run(curl *)'], deny: [...before.tools.permissions.deny, 'shell_run(sudo *)'] });
  assert.deepEqual(accessWidening(before, grown), []);
  const reordered = withPermissions({ ask: [...before.tools.permissions.ask].reverse(), deny: [...before.tools.permissions.deny].reverse() });
  assert.deepEqual(accessWidening(before, reordered), []);
});

test('触れないパスの断りが読み書きとも外れたら、フォルダの確かめ（deny-removed）の 1 行。ほかの断りと一緒に外しても、重ならない', () => {
  const before = withPermissions({ deny: [...DEFAULT_DENY_RULES, 'shell_run(rm *)', 'file_read(~/private/**)'] });
  const after = withPermissions({ deny: DEFAULT_DENY_RULES.filter(rule => !rule.endsWith('(~/.ssh)')) });
  assert.deepEqual(accessWidening(before, after), [
    { kind: 'deny-removed', path: '~/.ssh', builtin: true },
    { kind: 'rule-deny-removed', rule: 'shell_run(rm *)', builtin: false },
    { kind: 'rule-deny-removed', rule: 'file_read(~/private/**)', builtin: false },
  ]);
});

test('deny の outside_roots を外すと、外への行き先を断る代わりに聞く（outside-loosened）。足すのは狭くなる', () => {
  const strict = withPermissions({ deny: [...DEFAULT_DENY_RULES, 'outside_roots'] });
  const loose = withPermissions({ deny: [...DEFAULT_DENY_RULES] });
  assert.deepEqual(accessWidening(strict, loose), [{ kind: 'outside-loosened' }]);
  assert.deepEqual(accessWidening(loose, strict), []);
});

test('ブラウザのサイト: =ホストだけに狭めるのは広がりではない。ホストだけ → サブドメインも は 1 行', () => {
  const exact = withPermissions({ allow: ['browser_act(domain:=example.com)'] });
  const sub = withPermissions({ allow: ['browser_act(domain:example.com)'] });
  assert.deepEqual(accessWidening(sub, exact), []);
  assert.deepEqual(accessWidening(exact, sub), [{ kind: 'rule-allow-added', rule: 'browser_act(domain:example.com)', runsCode: false }]);
});

test('古い鍵（Advanced の生の編集で書いた tools.shell.allow・tools.browser.sites）も、サーバーが決まりへ移すので、同じ確かめを出す。狭める古い鍵（ask・deny・outsideRoots）は出ない', () => {
  const before = base();
  const raw = structuredClone(before) as Config & { tools: Record<string, any> };
  raw.tools.shell = { ...raw.tools.shell, allow: ['git status', 'make build', 'curl *', '*', ''], ask: ['npm publish'], deny: ['rm'] };
  raw.tools.browser = { ...raw.tools.browser, sites: ['example.com', '=b.example.org'] };
  raw.tools.outsideRoots = 'deny';
  raw.tools.deny = ['~/secret'];
  assert.deepEqual(accessWidening(before, raw), [
    { kind: 'rule-allow-added', rule: 'shell_run(git status *)', runsCode: false },
    { kind: 'rule-allow-added', rule: 'shell_run(make build *)', runsCode: true },
    { kind: 'rule-allow-added', rule: 'shell_run(curl *)', runsCode: true },
    { kind: 'rule-allow-added', rule: 'browser_act(domain:example.com)', runsCode: false },
    { kind: 'rule-allow-added', rule: 'browser_act(domain:=b.example.org)', runsCode: false },
  ]);
});

test('確かめの文: 足した決まり・外した決まりを書かれたままの文字で出し、コードを動かす決まりには注意、初めから入っている断りには印', () => {
  assert.equal(en['access.ruleAllow']('shell_run(npm test *)'), 'Allow without asking: shell_run(npm test *)');
  assert.equal(en['access.ruleAsk']('shell_run(npm publish *)'), 'Stop asking first: shell_run(npm publish *)');
  assert.equal(en['access.ruleDeny']('file_read(~/.ssh)'), 'Stop refusing: file_read(~/.ssh)');
  assert.match(en['access.ruleAllowCode'], /code that beat can also rewrite/u);
  assert.match(en['folders.confirm.denyBuiltin'], /secret keys/u);
});
