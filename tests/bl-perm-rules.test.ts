import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lexShell, type ShellKind } from '../src/tools/hooks/shell-lex.ts';
import { checkShellCommand } from '../src/tools/hooks/shell-guard.ts';
import { builtinTools } from '../src/app.ts';
import { BEAT_TOOL_NAMES, compileRules, decideByRules, denyPathsOf, parsePermissionRule, ruleErrors, RuleError, type CallFacts, type MatchEnv } from '../src/tools/permission-rules.ts';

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
  assert.deepEqual([...parsePermissionRule('browser_act(domain:example.com)').tools], ['browser_act', 'browser_click', 'browser_type']);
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
  const both = compileRules({ allow: ['file_read'], deny: ['Read(~/.ssh)'] });
  assert.equal(decideByRules(both, { tool: 'file_read', paths: ['/home/me/.ssh/id_ed25519'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(both, { tool: 'file_read', paths: ['/work/rooms/README.md'] }, ENV)?.list, 'allow');
});

test('A-14 パス: ~・相対・** と *、フォルダを書けば中も当たる、Windows は大文字小文字を問わない', () => {
  const set = compileRules({ deny: ['file_read(~/.ssh)', 'Edit(secrets/a.json)'], allow: ['file_write(src/**/*.ts)'] });
  assert.equal(decideByRules(set, { tool: 'file_read', paths: ['/home/me/.ssh/config'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(set, { tool: 'file_list', paths: ['/home/me/.ssh'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(set, { tool: 'file_read', paths: ['/home/me/.sshx'] }, ENV), undefined);
  assert.equal(decideByRules(set, { tool: 'file_edit', paths: ['/work/rooms/secrets/a.json'] }, ENV)?.list, 'deny');
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/a/b/c.ts'] }, ENV)?.list, 'allow');
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/c.ts'] }, ENV)?.list, 'allow', '**/ は 0 個のフォルダにも当たる');
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/c.js'] }, ENV), undefined);
  assert.equal(decideByRules(set, { tool: 'file_write', paths: ['/work/rooms/src/a.ts', '/work/other/b.ts'] }, ENV), undefined, 'allow は全部のパスを覆うときだけ');
  const win = compileRules({ deny: ['file_read(~/.SSH)'] });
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
  const ask = compileRules({ ask: ['browser_act(domain:=asked.example.net)', 'WebFetch(domain:example.org)'] });
  for (const host of ['asked.example.net.', 'asked.example.net..', 'ASKED.example.net...']) assert.equal(decideByRules(ask, { tool: 'browser_act', hosts: [host] }, ENV)?.list, 'ask', host);
  assert.equal(decideByRules(ask, { tool: 'web_fetch', hosts: ['docs.example.org..'] }, ENV)?.list, 'ask');
});

// ── 項目 2: deny は、git の大域の旗がどこに挟まっていても勝つ。あとの deny-all が、読めないコマンドの ask に負けない ──

test('A-14 deny: git の大域の旗（-C・--no-pager・-c k=v・--git-dir=）が挟まっても git push の deny に当たる（allow の git * に抜けない）', () => {
  const set = compileRules({ allow: ['shell_run(git *)'], deny: ['shell_run(git push *)'] });
  for (const command of [
    'git push origin main', 'git -C . push origin main', 'git --no-pager push origin main', 'git -c user.name=x -c user.email=y push', 'git --git-dir=.git --work-tree=. push',
    'git -C ../other -c core.pager=cat push --force', 'git -P push', 'GIT_TRACE=1 git push', 'echo hi && git -C . push',
  ]) assert.equal(decideByRules(set, shell(command), ENV)?.list, 'deny', command);
  assert.equal(decideByRules(set, shell('/usr/bin/git -C . push', 'bash'), ENV)?.list, 'deny');
  assert.equal(decideByRules(set, shell('git.exe --no-pager push', 'powershell'), WIN)?.list, 'deny');
  // 当てすぎない: サブコマンドが違うもの・引数の中に push があるだけのものは当たらない
  for (const command of ['git status', 'git log --grep push', 'git commit -m push', 'git -C push status', 'git -C . pull', 'git pushx origin']) {
    const hit = decideByRules(set, shell(command), ENV);
    if (command === 'git -C push status') assert.equal(hit?.list, 'deny', '旗の値が push でも、聞く・断る側に倒す（当てすぎは許す）');
    else assert.equal(hit?.list, 'allow', command);
  }
});

test('A-14 deny: 旗の位置の寛容さは ask にも効き、* の無い決まりは語がちょうど同じとき（旗を飛ばしたあと）だけ', () => {
  const set = compileRules({ ask: ['shell_run(npm publish *)', 'shell_run(git status)'], deny: ['shell_run(rm -rf *)'] });
  assert.equal(decideByRules(set, shell('npm --prefix ./app publish --tag next'), ENV)?.list, 'ask');
  assert.equal(decideByRules(set, shell('git -C . status'), ENV)?.list, 'ask', '旗を飛ばしたあとにちょうど同じ');
  assert.equal(decideByRules(set, shell('git -C . status -s'), ENV), undefined, '* の無い決まりに、残りの語があれば当たらない');
  assert.equal(decideByRules(set, shell('rm -f -rf build'), ENV)?.list, 'deny');
  assert.equal(decideByRules(set, shell('rm build'), ENV), undefined);
});

test('A-14 順: 読めないコマンドの ask は、あとにある deny（deny-all を含む）や ask の決まりに負ける', () => {
  const unreadable: CallFacts = { tool: 'shell_run', statements: null };
  assert.equal(decideByRules(compileRules({ deny: ['Bash(rm *)', 'Bash'] }), unreadable, ENV)?.list, 'deny', '最初の shell の決まりで ask を返さず、あとの deny-all まで見る');
  assert.equal(decideByRules(compileRules({ deny: ['Bash(rm *)', 'Bash'] }), shell('ls'), ENV)?.list, 'deny');
  assert.equal(decideByRules(compileRules({ ask: ['Bash(npm publish *)'], deny: ['Bash'] }), unreadable, ENV)?.list, 'deny', 'ask の決まりの手前に deny-all があっても同じ');
  assert.equal(decideByRules(compileRules({ deny: ['Bash(rm *)'], ask: ['shell_run'] }), unreadable, ENV)?.list, 'ask');
  assert.equal(decideByRules(compileRules({ deny: ['Bash(rm *)'] }), unreadable, ENV)?.list, 'ask', '当たる決まりが読めない側にしか無いなら、今までどおり聞く');
  assert.equal(decideByRules(compileRules({ deny: ['Bash(rm *)'] }), unreadable, ENV)?.rule, 'Bash(rm *)');
  assert.equal(decideByRules(compileRules({ allow: ['Bash'], deny: ['file_read(~/.ssh)'] }), unreadable, ENV)?.list, 'allow', 'シェルの語の決まりが無ければ、読めなくても allow の *（道具ごと）は効く');
});

test('PowerShell command aliases share restrictive rules and shell guard prefixes', () => {
  const groups = [
    ['Remove-Item', 'rm', 'del', 'ri', 'erase', 'rd', 'rmdir'],
    ['Set-Content', 'sc'], ['Get-Content', 'gc', 'cat', 'type'],
    ['Invoke-WebRequest', 'iwr', 'curl', 'wget'],
  ];
  for (const [canonical, ...aliases] of groups) {
    for (const alias of aliases) {
      for (const [rule, command] of [[canonical, alias], [alias, canonical]]) {
        const prefix = `${rule} fixture.txt`;
        const input = `${command} fixture.txt`;
        const facts = { ...shell(input, 'powershell'), shell: 'powershell' as const };
        const rules = compileRules({ deny: [`PowerShell(${prefix} *)`], allow: ['Bash(*)'] });
        assert.equal(decideByRules(rules, facts, WIN)?.list, 'deny', `${rule} → ${command}`);
        const opts = { policy: { roots: [], deny: [] }, outsideRoots: 'ask' as const, shell: 'powershell' as const, deny: [prefix] };
        assert.ok(checkShellCommand(input, process.cwd(), opts).reasonKeys.includes('guard.config_denied'), input);
      }
    }
  }
});

test('Equivalent rm options share restrictive rules without broadening allow', () => {
  const rules = compileRules({ deny: ['Bash(rm -rf *)'], allow: ['Bash(rm *)'] });
  const allow = compileRules({ allow: ['Bash(rm -rf *)'] });
  for (const options of ['-fr', '-r -f', '-f -R', '--recursive --force']) {
    const input = `rm ${options} fixture.txt`;
    assert.equal(decideByRules(rules, shell(input), ENV)?.list, 'deny', options);
    assert.equal(decideByRules(allow, shell(input), ENV), undefined, options);
    const opts = { policy: { roots: [], deny: [] }, outsideRoots: 'ask' as const, shell: 'bash' as const, deny: ['rm -rf'] };
    assert.ok(checkShellCommand(input, process.cwd(), opts).reasonKeys.includes('guard.config_denied'), options);
  }
  assert.equal(decideByRules(rules, shell('rm -- -rf'), ENV)?.list, 'allow');
});

test('Unknown tool names in rules are rejected at load; built-in, Claude Code and MCP names and a bare deny outside_roots pass', () => {
  const typos = ['shell', 'Task', 'outside_roots(*)', 'Outside_Roots', 'shell_runn(git *)', 'Shell_Run', 'file_reed(~/x)', 'WebSearch2'];
  for (const bad of typos) assert.throws(() => parsePermissionRule(bad), RuleError, bad);
  assert.equal(ruleErrors({ deny: typos }).length, typos.length);
  assert.deepEqual(ruleErrors({ deny: ['outside_roots', 'shell_run(rm *)'] }), []);
  assert.equal(ruleErrors({ ask: ['outside_roots'] }).length, 1, 'outside_roots only means something in deny');
  assert.equal(ruleErrors({ allow: ['outside_roots'] }).length, 1);
  for (const good of ['Bash', 'PowerShell(git status)', 'Read(~/.ssh)', 'WebFetch(domain:example.com)', 'mcp_notes_write', 'mcp__notes__write(*)']) {
    assert.doesNotThrow(() => parsePermissionRule(good), good);
  }
  for (const name of builtinTools().map(tool => tool.name)) assert.doesNotThrow(() => parsePermissionRule(name), name);
  assert.deepEqual([...BEAT_TOOL_NAMES].sort(), builtinTools().map(tool => tool.name).sort(), 'the known-name list follows builtinTools()');
});

test('Every Windows PowerShell alias, parameter abbreviation and cmd /c builtin hits the same deny, in both directions', () => {
  const rows: Array<[string, string, string]> = [
    ['PowerShell(Copy-Item *)', 'cp a b', 'powershell'], ['PowerShell(Copy-Item *)', 'copy a b', 'powershell'], ['PowerShell(Copy-Item *)', 'cpi a b', 'powershell'],
    ['PowerShell(Move-Item *)', 'mv a b', 'powershell'], ['PowerShell(Move-Item *)', 'move a b', 'powershell'], ['PowerShell(Move-Item *)', 'mi a b', 'powershell'],
    ['PowerShell(Invoke-RestMethod *)', 'irm http://x.test', 'powershell'], ['PowerShell(Invoke-Expression *)', 'iex $c', 'powershell'],
    ['PowerShell(Start-Process *)', 'start calc', 'powershell'], ['PowerShell(Start-Process *)', 'saps calc', 'powershell'],
    ['PowerShell(Stop-Process *)', 'kill 12', 'powershell'], ['PowerShell(Stop-Process *)', 'spps 12', 'powershell'],
    ['PowerShell(Get-ChildItem *)', 'ls', 'powershell'], ['PowerShell(Get-ChildItem *)', 'dir', 'powershell'], ['PowerShell(Get-ChildItem *)', 'gci', 'powershell'],
    ['PowerShell(New-Item *)', 'ni x', 'powershell'], ['PowerShell(Add-Content *)', 'ac x y', 'powershell'],
    ['PowerShell(Rename-Item *)', 'ren a b', 'powershell'], ['PowerShell(Rename-Item *)', 'rni a b', 'powershell'],
    ['PowerShell(Remove-Item -Recurse *)', 'Remove-Item -r x', 'powershell'], ['PowerShell(Remove-Item -Recurse *)', 'Remove-Item -Rec x', 'powershell'],
    ['PowerShell(Remove-Item -Recurse *)', 'Remove-Item x -Recurse', 'powershell'], ['PowerShell(Remove-Item -Recurse *)', 'rm x -RECURSE', 'powershell'],
    ['PowerShell(Remove-Item *)', 'cmd /c del x', 'powershell'], ['PowerShell(Remove-Item *)', 'cmd /c rd /s /q x', 'powershell'],
    ['PowerShell(Remove-Item -Recurse *)', 'cmd /c rd /s /q x', 'powershell'],
    ['Bash(rm *)', 'cmd /c del x', 'bash'], ['Bash(rm *)', 'cmd /c rd /s /q x', 'bash'], ['Bash(rm -rf *)', 'cmd /c rd /s /q x', 'bash'],
    ['Bash(cp *)', 'cmd /c copy a b', 'bash'], ['Bash(mv *)', 'cmd /c move a b', 'bash'], ['Bash(mv *)', 'cmd /c ren a b', 'bash'], ['Bash(cat *)', 'cmd /c type a', 'bash'],
    ['Bash(rm -rf *)', 'rm --recur --forc x', 'bash'],
  ];
  for (const [rule, command, kind] of rows) {
    const facts = { ...shell(command, kind as ShellKind), shell: kind as ShellKind };
    const rules = compileRules({ deny: [rule], allow: ['Bash(*)'] });
    assert.equal(decideByRules(rules, facts, WIN)?.list, 'deny', `${rule} <- ${command}`);
  }
  for (const [rule, command] of [['Copy-Item', 'cp a b'], ['cpi', 'Copy-Item a b'], ['Get-ChildItem', 'ls'], ['gci', 'dir'], ['iex', 'Invoke-Expression $c'], ['kill', 'Stop-Process 1'], ['saps', 'Start-Process x']]) {
    const facts = { ...shell(command as string, 'powershell'), shell: 'powershell' as const };
    assert.equal(decideByRules(compileRules({ deny: [`PowerShell(${rule} *)`], allow: ['Bash(*)'] }), facts, WIN)?.list, 'deny', `${rule} <- ${command}`);
  }
  // 違う動きには当たらない
  const other = { ...shell('Remove-Item x', 'powershell'), shell: 'powershell' as const };
  assert.equal(decideByRules(compileRules({ deny: ['PowerShell(Remove-Item -Recurse *)'], allow: ['Bash(*)'] }), other, WIN)?.list, 'allow');
  // シェルの見張りの deny の頭も同じ
  const opts = { policy: { roots: [], deny: [] }, outsideRoots: 'ask' as const, shell: 'powershell' as const, deny: ['Remove-Item -Recurse'] };
  for (const input of ['Remove-Item -r x', 'Remove-Item x -Recurse', 'cmd /c rd /s /q x']) assert.ok(checkShellCommand(input, process.cwd(), opts).reasonKeys.includes('guard.config_denied'), input);
});

test('A path rule cannot carry a domain: specifier (it would silently match nothing)', () => {
  for (const bad of ['web_download(domain:evil.com)', 'Edit(domain:evil.com)', 'Read(domain:=x.example.com)', 'file_read(C:/a:b)']) assert.throws(() => parsePermissionRule(bad), RuleError, bad);
  for (const good of ['web_download(downloads)', 'file_read(C:/Users/me/x)', 'file_read(C:\\x)', 'Edit(~/notes)']) assert.doesNotThrow(() => parsePermissionRule(good), good);
});

// 3 回目の審査 5: browser_click(domain:…)・browser_type(domain:…) は、まとめ操作（browser_act）の中のクリック・入力を止めないので、読み込みで断って書き方を示す
test('browser_click・browser_type にホストの指定を書くと読み込みで断り、browser_act(domain:…) と書くよう示す。道具ごとの決まり（指定なし）は今までどおり', () => {
  for (const tool of ['browser_click', 'browser_type']) {
    for (const list of ['allow', 'ask', 'deny'] as const) {
      const errors = ruleErrors({ [list]: [`${tool}(domain:example.com)`] });
      assert.equal(errors.length, 1, `${list} ${tool}`);
      assert.match(errors[0]!, /browser_act\(domain:example\.com\)/u);
    }
    assert.throws(() => parsePermissionRule(`${tool}(domain:=pay.example.com)`), RuleError);
    assert.deepEqual([...parsePermissionRule(tool).tools], [tool]);
    assert.equal(parsePermissionRule(`${tool}(*)`).kind, 'any');
  }
});
