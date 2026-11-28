import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lexShell, type ShellKind } from '../src/tools/hooks/shell-lex.ts';
import { compileRules, decideByRules, denyPathsOf, parsePermissionRule, ruleErrors, RuleError, type CallFacts, type MatchEnv } from '../src/tools/permission-rules.ts';

// 許可の刷新 第 1 弾 手順 2（A-14）: 「道具(指定)」の書き方と Claude Code の別名を読み、道具の呼び出しと比べる

const ENV: MatchEnv = { windows: false, home: '/home/me', base: '/work/rooms' };
const WIN: MatchEnv = { windows: true, home: 'C:/Users/me', base: 'C:/work/rooms' };

const shell = (command: string, kind: ShellKind = 'bash'): CallFacts => {
  const lexed = lexShell(command, kind);
  return { tool: 'shell_run', statements: lexed.ok ? lexed.statements : null };
};

test('A-14 書き方: 道具(指定) と Claude Code の別名を読む', () => {
  assert.deepEqual([...parsePermissionRule('Bash(git commit *)').tools], ['shell_run']);
  assert.deepEqual([...parsePermissionRule('PowerShell(git status)').tools], ['shell_run']);
  assert.deepEqual([...parsePermissionRule('bash(ls)').tools], ['shell_run'], 'Claude Code の名前は大文字小文字を問わない');
  assert.ok(parsePermissionRule('Read(~/.ssh/**)').tools.has('file_read'));
  assert.ok(parsePermissionRule('Read(~/.ssh/**)').tools.has('file_search'), 'Read は読む道具全部（Claude Code と同じ）');
  assert.ok(parsePermissionRule('Edit(src/**)').tools.has('file_write'));
  assert.ok(parsePermissionRule('Write(src/**)').tools.has('file_edit'));
  assert.deepEqual([...parsePermissionRule('WebFetch(domain:example.com)').tools], ['web_fetch']);
  assert.deepEqual([...parsePermissionRule('browser_act(domain:example.com)').tools], ['browser_act']);
  const legacy = parsePermissionRule('Bash(npm run test:*)');
  assert.deepEqual(legacy.words, ['npm', 'run', 'test']);
  assert.equal(legacy.rest, true, 'Claude Code の古い :* も「残り全部」');
  assert.equal(parsePermissionRule('web_search').kind, 'any');
  assert.equal(parsePermissionRule('mcp__notes__write(*)').kind, 'any');
});

test('A-14 書き方: 書けない形は設定を読むときに断る', () => {
  for (const bad of ['', 'shell_run(git * main)', 'shell_run(echo $HOME)', 'shell_run(a; b)', 'shell_run(git "push")', 'file_read(../x)', 'web_fetch(example.com)', 'web_search(foo)', 'shell_run(git push', '9tool']) {
    assert.throws(() => parsePermissionRule(bad), RuleError, bad);
  }
  assert.equal(ruleErrors({ allow: ['shell_run(git status)'], deny: ['shell_run(a | b)'] }).length, 1);
});

test('A-14 比べ方: * は語の並びの残り全部で、文字の頭では比べない', () => {
  const set = compileRules({ allow: ['shell_run(git commit *)', 'shell_run(ls)'] });
  assert.equal(decideByRules(set, shell('git commit -m "x"'), ENV)?.list, 'allow');
  assert.equal(decideByRules(set, shell('git commit'), ENV)?.list, 'allow', '残りが無くても当たる');
  assert.equal(decideByRules(set, shell('git commitx'), ENV), undefined, '語の途中では当たらない');
  assert.equal(decideByRules(set, shell('ls'), ENV)?.list, 'allow');
  assert.equal(decideByRules(set, shell('ls -la'), ENV), undefined, '* の無い決まりは語の並びがちょうど同じときだけ');
  assert.equal(decideByRules(set, shell('lsof'), ENV), undefined);
});

test('A-14 比べ方: allow はつないだ文の全部を覆うときだけ。リダイレクト・変数の名前・コードの塊は覆わない', () => {
  const set = compileRules({ allow: ['shell_run(git status *)', 'shell_run(echo *)'] });
  assert.equal(decideByRules(set, shell('git status && echo done'), ENV)?.list, 'allow');
  assert.equal(decideByRules(set, shell('git status && rm -rf src'), ENV), undefined);
  assert.equal(decideByRules(set, shell('echo hi | sh'), ENV), undefined, 'パイプの先も覆う決まりが要る');
  assert.equal(decideByRules(set, shell('echo hi > ~/.bashrc'), ENV), undefined, 'リダイレクトのある文は allow で覆わない');
  assert.equal(decideByRules(set, shell('$CMD status'), ENV), undefined);
  assert.equal(decideByRules(set, shell('echo { Remove-Item x }', 'powershell'), ENV), undefined, 'スクリプトブロックは残り全部に入れない');
  assert.equal(decideByRules(set, { tool: 'shell_run', statements: null }, ENV), undefined, '読めないコマンドは allow に当てない');
});

test('A-14 比べ方: deny・ask は引用符・パス・拡張子を外して比べ、変数の語は当たりにする（断る・聞く側に倒す）', () => {
  const set = compileRules({ deny: ['shell_run(git push *)'], ask: ['shell_run(npm publish *)'] });
  assert.equal(decideByRules(set, shell('git "push" origin main'), ENV)?.list, 'deny');
  assert.equal(decideByRules(set, shell('/usr/bin/git push'), ENV)?.list, 'deny');
  assert.equal(decideByRules(set, shell('git $SUB origin'), ENV)?.list, 'deny');
  assert.equal(decideByRules(set, shell('echo x && git push'), ENV)?.list, 'deny', 'つないだ文のどれか 1 つで当たる');
  assert.equal(decideByRules(set, shell('git.exe push', 'powershell'), WIN)?.list, 'deny');
  assert.equal(decideByRules(set, shell('GIT push', 'powershell'), WIN)?.list, 'deny', 'Windows ではコマンドの名前の大文字小文字を問わない');
  assert.equal(decideByRules(set, shell('npm publish --tag next'), ENV)?.list, 'ask');
  assert.equal(decideByRules(set, { tool: 'shell_run', statements: null }, ENV)?.list, 'ask', '読めないコマンドは deny・ask に当たるかもしれないので聞く');
  assert.equal(decideByRules(set, shell('git status'), ENV), undefined);
});

test('A-14 順: deny は allow に勝ち、ask は allow に勝つ', () => {
  const set = compileRules({ allow: ['shell_run(git *)', 'Bash(npm *)'], ask: ['shell_run(npm publish *)'], deny: ['shell_run(git push *)'] });
  assert.equal(decideByRules(set, shell('git push origin main'), ENV)?.list, 'deny');
  assert.equal(decideByRules(set, shell('git log'), ENV)?.list, 'allow');
  assert.equal(decideByRules(set, shell('npm publish'), ENV)?.list, 'ask');
  assert.equal(decideByRules(set, shell('npm test'), ENV)?.list, 'allow');
  const both = compileRules({ allow: ['file_read'], deny: ['Read(~/.ssh/**)'] });
  assert.equal(decideByRules(both, { tool: 'file_read', paths: ['/home/me/.ssh/id_ed25519'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(both, { tool: 'file_read', paths: ['/work/rooms/README.md'] }, ENV)?.list, 'allow');
});

test('A-14 パス: ~・相対・** と *、フォルダを書けば中も当たる、Windows は大文字小文字を問わない', () => {
  const set = compileRules({ deny: ['file_read(~/.ssh)', 'Edit(secrets/*.json)'], allow: ['file_write(src/**/*.ts)'] });
  assert.equal(decideByRules(set, { tool: 'file_read', paths: ['/home/me/.ssh/config'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(set, { tool: 'file_list', paths: ['/home/me/.ssh'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(set, { tool: 'file_read', paths: ['/home/me/.sshx'] }, ENV), undefined);
  assert.equal(decideByRules(set, { tool: 'file_edit', paths: ['/work/rooms/secrets/a.json'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/a/b/c.ts'] }, ENV)?.list, 'allow');
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/c.ts'] }, ENV)?.list, 'allow', '**/ は 0 個のフォルダにも当たる');
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/c.js'] }, ENV), undefined);
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/a.ts', '/work/other/b.ts'] }, ENV), undefined, 'allow は全部のパスを覆うときだけ');
  const win = compileRules({ deny: ['file_read(~/.SSH/**)'] });
  assert.equal(decideByRules(win, { tool: 'file_read', paths: ['C:\\Users\\me\\.ssh\\id_rsa'] }, WIN)?.list, 'deny');
  assert.deepEqual(denyPathsOf(compileRules({ deny: ['file_read(~/.ssh)', 'file_write(~/.ssh)', 'shell_run(rm *)'] })), ['~/.ssh']);
});

test('A-14 ホスト: domain: はサブドメインも、domain:= はそのホストだけ', () => {
  const set = compileRules({ allow: ['browser_act(domain:example.com)', 'WebFetch(domain:=docs.example.org)'] });
  assert.equal(decideByRules(set, { tool: 'browser_act', hosts: ['shop.example.com'] }, ENV)?.list, 'allow');
  assert.equal(decideByRules(set, { tool: 'browser_act', hosts: ['example.com'] }, ENV)?.list, 'allow');
  assert.equal(decideByRules(set, { tool: 'browser_act', hosts: ['badexample.com'] }, ENV), undefined);
  assert.equal(decideByRules(set, { tool: 'web_fetch', hosts: ['docs.example.org'] }, ENV)?.list, 'allow');
  assert.equal(decideByRules(set, { tool: 'web_fetch', hosts: ['api.docs.example.org'] }, ENV), undefined);
});
