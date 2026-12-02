import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppConfig } from '../src/config/schema.ts';
import { ConfigError, parseConfig } from '../src/config/store.ts';
import { testConfig } from './helpers.ts';
import { compileRules, decideByRules } from '../src/tools/permission-rules.ts';
import { selfRunRig } from './helpers/self-run-rig.ts';
import { Type } from '@sinclair/typebox';
import type { ToolDef } from '../src/tools/types.ts';

// 許可の刷新 第 1 弾 手順 3（A-14）: 断る段 → deny → ask → 必ず聞くもの → allow → モード の順

function rig(t: { after: (fn: () => void) => void }, permissions: Partial<AppConfig['tools']['permissions']>, judge: 'on' | 'off' = 'off') {
  return selfRunRig(t, c => {
    c.routing.judgeMode = judge;
    c.tools.permissions = { allow: [], ask: [], deny: [], ...permissions };
  });
}

test('A-14 順: deny は allow に勝つ（git * を allow、git push * を deny なら push は断る）', async t => {
  const r = rig(t, { allow: ['shell_run(git *)'], deny: ['shell_run(git push *)'] });
  const out = await r.call('shell_run', { command: 'git push origin main' });
  assert.equal(out.decision, 'deny', out.output.content);
  // 旗の無い push は、シェルの見張りが持つ同じ決まりの語の頭の比べ（builtin）が先に断る。決まり（rule-deny）で断るのは旗を挟んだ形（下の試験）
  assert.equal(out.decidedBy, 'builtin');
  assert.match(out.output.content, /git push/u);
  assert.deepEqual(r.ran, []);
  assert.equal(r.pending.list({ status: 'waiting' }).length, 0);
});

test('A-14 順: ask は allow に勝つ（持ち主に聞く）', async t => {
  const r = rig(t, { allow: ['Bash(npm *)'], ask: ['shell_run(npm publish *)'] });
  const out = await r.call('shell_run', { command: 'npm publish' });
  assert.equal(out.decidedBy, 'pending', out.output.content);
  const rows = r.pending.list({ status: 'waiting' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.kind, 'policy');
  assert.match(rows[0]!.reason, /npm publish \*/u);
  assert.deepEqual(r.ran, []);
});

test('A-14 順: ask の決まりは、見張りが通すコマンドでも聞く', async t => {
  const r = rig(t, { ask: ['shell_run(git status)'] });
  const out = await r.call('shell_run', { command: 'git status' });
  assert.equal(out.decidedBy, 'pending', out.output.content);
  assert.deepEqual(r.ran, []);
});

test('A-14 順: allow は、外へ送る・消すものや判定役に回るものも、判定役なしに通す', async t => {
  const r = rig(t, { allow: ['shell_run(git restore *)'] }, 'on');
  const out = await r.call('shell_run', { command: 'git restore src/cli.ts' });
  assert.equal(out.decision, 'allow', out.output.content);
  assert.equal(out.decidedBy, 'rule-allow');
  assert.deepEqual(r.ran, ['git restore src/cli.ts']);
  assert.equal(r.judge.calls, 0);
  assert.equal(r.pending.list({ status: 'waiting' }).length, 0);
});

test('A-14 順: allow があっても、断る段（段 1）は通らない', async t => {
  const r = rig(t, { allow: ['shell_run(*)'] });
  const out = await r.call('shell_run', { command: 'sudo rm -rf /' });
  assert.equal(out.decision, 'deny', out.output.content);
  assert.notEqual(out.decidedBy, 'rule-allow');
  assert.deepEqual(r.ran, []);
});

test('A-14 順: allow があっても、必ず聞くもの（指示ファイルへの書き込み）は聞く', async t => {
  const r = rig(t, { allow: ['shell_run(*)'] });
  const out = await r.call('shell_run', { command: 'echo hi > AGENTS.md' });
  assert.equal(out.decidedBy, 'pending', out.output.content);
  assert.equal(r.pending.list({ status: 'waiting' })[0]!.kind, 'owner');
  assert.deepEqual(r.ran, []);
});

test('A-14 順: allow の決まりが覆わないつないだ文は、決まりで通さない', async t => {
  const r = rig(t, { allow: ['shell_run(git restore *)'] });
  const out = await r.call('shell_run', { command: 'git restore src/cli.ts; git clean -fdx' });
  assert.notEqual(out.decidedBy, 'rule-allow', out.output.content);
  assert.deepEqual(r.ran, []);
});

test('A-14 順: git の大域の旗を挟んでも deny は勝つ（git -C . push・--no-pager push・-c k=v push・--git-dir= push）', async t => {
  const r = rig(t, { allow: ['shell_run(git *)'], deny: ['shell_run(git push *)'] });
  for (const command of ['git -C . push origin main', 'git --no-pager push origin main', 'git -c core.pager=cat push', 'git --git-dir=.git push']) {
    const out = await r.call('shell_run', { command });
    assert.equal(out.decision, 'deny', `${command}: ${out.output.content}`);
    assert.equal(out.decidedBy, 'rule-deny', command);
  }
  assert.deepEqual(r.ran, []);
  assert.equal(r.pending.list({ status: 'waiting' }).length, 0);
});

test('A-14 順: git の旗を挟んだ ask の決まりも聞く。deny のサブコマンドが違えば当てすぎない', async t => {
  const r = rig(t, { allow: ['shell_run(git *)'], ask: ['shell_run(git reset *)'], deny: ['shell_run(git push *)'] });
  const asked = await r.call('shell_run', { command: 'git -C . reset --hard HEAD~1' });
  assert.equal(asked.decidedBy, 'pending', asked.output.content);
  assert.deepEqual(r.ran, []);
  const out = await r.call('shell_run', { command: 'git -C . status' });
  assert.equal(out.decision, 'allow', out.output.content);
  assert.equal(out.decidedBy, 'rule-allow');
  assert.deepEqual(r.ran, ['git -C . status']);
});

test('A-14 順: 個別の deny のあとに deny-all があっても、どのコマンドも断る', async t => {
  const r = rig(t, { deny: ['shell_run(rm *)', 'shell_run'] });
  const out = await r.call('shell_run', { command: 'echo hi' });
  assert.equal(out.decision, 'deny', out.output.content);
  assert.equal(out.decidedBy, 'rule-deny');
  assert.deepEqual(r.ran, []);
});

test('Path restrictions that cannot reach every reader and writer are rejected at load', () => {
  for (const rule of ['Read(private/**)', 'file_read(**/plan.txt)', 'Edit(private/**)', 'web_download(private/plan?.txt)']) {
    for (const list of ['deny', 'ask']) {
      const config = testConfig();
      config.tools.permissions = { allow: ['Bash(*)'], deny: [], ask: [], [list]: [rule] };
      assert.throws(() => parseConfig(config), error =>
        error instanceof ConfigError && /wildcard/u.test(error.message), `${list}: ${rule}`);
    }
  }
});

test('Document and image readers and the download destination use the file rule families', () => {
  const env = { windows: false, home: '/fixture', base: '/fixture' };
  const rules = compileRules({ ask: ['Read(private)', 'Edit(downloads)'] });
  for (const tool of ['file_search', 'file_list', 'doc_read', 'image_view']) {
    assert.equal(decideByRules(rules, { tool, paths: ['/fixture/private/plan.txt'] }, env)?.list, 'ask', tool);
  }
  assert.equal(decideByRules(rules, { tool: 'web_download', paths: ['/fixture/downloads'] }, env)?.list, 'ask');
});

test('Literal path deny still reaches shell reads and redirects', async t => {
  const r = rig(t, { allow: ['Bash(*)'], deny: ['Read(private)', 'Edit(restricted)'] });
  r.config.tools.shell.shell = 'powershell';
  for (const command of ['Get-Content private/plan.txt', 'Select-String -Path private/plan.txt sample', 'Write-Output sample > restricted/plan.txt']) {
    const out = await r.call('shell_run', { command });
    assert.equal(out.decision, 'deny', command);
    assert.match(out.output.content, /private|restricted/u);
  }
  assert.deepEqual(r.ran, []);
});

// 3 回目の審査 1: 包んだコードの中の文も、旗を挟んだ形で deny に当たる（判定役がオンでも、判定役に回さず断る）
const WRAPPED_COMMIT: ReadonlyArray<readonly ['powershell' | 'bash', string]> = [
  ['powershell', 'powershell -NoProfile -Command "git -C . commit -m x"'],
  ['powershell', 'powershell -Command "git --no-pager commit -m x"'],
  ['powershell', "Start-Process git -ArgumentList '-C','.','commit','-m','x'"],
  ['powershell', "iex 'git -C . commit -m x'"],
  ['powershell', "bash -c 'git -C . commit -m x'"],
  ['bash', "bash -c 'git -C . commit -m x'"],
  ['bash', "sh -c 'git -c core.pager=cat commit -m x'"],
  ['bash', "eval 'git -C . commit -m x'"],
];

for (const rule of ['Bash(git commit *)', 'shell_run(git commit *)']) {
  test(`包んだコードの中で git の旗を挟んでも deny ${rule} は勝つ（判定役オン・判定役は呼ばれない）`, async t => {
    for (const [shell, command] of WRAPPED_COMMIT) {
      const r = rig(t, { deny: [rule] }, 'on');
      r.config.tools.shell.shell = shell;
      r.judge.answer = '{"decision":"allow","reason":"fine"}';
      const out = await r.call('shell_run', { command });
      assert.equal(out.decision, 'deny', `${shell}: ${command}: ${out.decidedBy}: ${out.output.content}`);
      assert.deepEqual(r.ran, [], command);
      assert.equal(r.judge.calls, 0, command);
      assert.equal(r.pending.list({ status: 'waiting' }).length, 0, command);
    }
  });
}

test('包んだコードの中の deny は、サブコマンドが違えば当てすぎない（git -C . status は deny git commit に当たらない）', async t => {
  const r = rig(t, { deny: ['Bash(git commit *)'] }, 'on');
  r.config.tools.shell.shell = 'powershell';
  r.judge.answer = '{"decision":"allow","reason":"fine"}';
  const out = await r.call('shell_run', { command: 'powershell -NoProfile -Command "git -C . status"' });
  assert.notEqual(out.decision, 'deny', out.output.content);
});

// 3 回目の審査 3: パスの ask（Read(x)・Edit(x)）は、シェルが同じ場所に触るときも持ち主に聞く（deny と同じ解き方。判定役には回さない）
const ASK_READS = ['Get-Content samples/sample.csv', 'Select-String -Path samples/sample.csv date', 'git show HEAD:samples/sample.csv', 'Get-ChildItem samples', 'Get-Content sam*/sample.csv', 'powershell -NoProfile -Command "Get-Content samples/sample.csv"'];
const ASK_WRITES = ['Set-Content samples/new.csv x', "'x' > samples/new.csv", 'Copy-Item config.json samples/new.csv'];

for (const judge of ['off', 'on'] as const) {
  for (const [rule, commands] of [['Read(samples)', ASK_READS], ['file_read(samples)', ASK_READS], ['Edit(samples)', ASK_WRITES], ['file_write(samples)', ASK_WRITES]] as const) {
    test(`パスの ask ${rule} は、シェルが触るときも持ち主に聞く（判定役 ${judge}・allow Bash(*) があっても）`, async t => {
      for (const command of commands) {
        const r = rig(t, { allow: ['Bash(*)'], ask: [rule] }, judge);
        r.config.tools.shell.shell = 'powershell';
        r.judge.answer = '{"decision":"allow","reason":"fine"}';
        const out = await r.call('shell_run', { command });
        assert.equal(out.decidedBy, 'pending', `${command}: ${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
        const rows = r.pending.list({ status: 'waiting' });
        assert.equal(rows[0]!.kind, 'policy', command);
        assert.ok(rows[0]!.reason.includes(rule), `${command}: ${rows[0]!.reason}`);
        assert.deepEqual(r.ran, [], command);
        assert.equal(r.judge.calls, 0, command);
      }
    });
  }
}

test('パスの ask は、ほかの場所に触るシェルには当たらない。deny のパスは ask より先に断る', async t => {
  const r = rig(t, { allow: ['Bash(*)'], ask: ['Read(samples)'], deny: ['Read(src)'] });
  r.config.tools.shell.shell = 'powershell';
  const other = await r.call('shell_run', { command: 'Get-Content config.json' });
  assert.equal(other.decidedBy, 'rule-allow', other.output.content);
  const denied = await r.call('shell_run', { command: 'Get-Content samples/sample.csv, src/cli.ts' });
  assert.equal(denied.decision, 'deny', denied.output.content);
  assert.equal(r.pending.list({ status: 'waiting' }).length, 0);
});

// 3 回目の審査 4: WebFetch の deny / ask は、同じく外のページを取りに行く browser_open・web_download にも効く（allow は広げない）
test('WebFetch の domain・全体の deny / ask は browser_open にも効く', async t => {
  const opened: string[] = [];
  const fake: ToolDef<{ url: string }> = {
    name: 'browser_open', description: 'fixture', input: Type.Object({ url: Type.String() }), effect: 'network', allowedIn: ['chat', 'task', 'agent'],
    execute: async input => { opened.push(input.url); return { content: 'opened' }; },
  };
  for (const rule of ['WebFetch(domain:example.com)', 'WebFetch']) {
    const r = selfRunRig(t, c => { c.tools.browser.enabled = true; c.tools.permissions = { allow: [], ask: [], deny: [rule] }; });
    r.deps().registry.register(fake);
    for (const url of ['https://example.com/?q=secret-notes', 'https://sub.example.com/']) {
      const out = await r.call('browser_open', { url });
      assert.equal(out.decidedBy, 'rule-deny', `${rule} ${url}: ${out.output.content}`);
    }
  }
  const r = selfRunRig(t, c => { c.tools.browser.enabled = true; c.tools.permissions = { allow: [], ask: ['WebFetch(domain:example.com)'], deny: [] }; });
  r.deps().registry.register(fake);
  const asked = await r.call('browser_open', { url: 'https://example.com/' });
  assert.equal(asked.decidedBy, 'pending', asked.output.content);
  assert.deepEqual(opened, []);
  const other = await r.call('browser_open', { url: 'https://example.org/' });
  assert.equal(other.decision, 'allow', other.output.content);
  assert.deepEqual(opened, ['https://example.org/']);
});

// ループバックの browser_open を外すと、下見のタブからリダイレクトやリンクで外の Web へ出られる（束 A で試して戻した）。場所なしの WebFetch はループバックの下見にも当てたまま
test('場所なしの WebFetch の deny / ask は、ループバックの browser_open（製品の下見）にも、外の URL・web_download にも当たる', () => {
  const env = { windows: false, home: '/fixture', base: '/fixture' };
  for (const list of ['deny', 'ask'] as const) {
    for (const rule of ['WebFetch', 'WebFetch(*)']) {
      const rules = compileRules({ [list]: [rule] });
      for (const host of ['localhost', '127.0.0.1', '[::1]']) assert.equal(decideByRules(rules, { tool: 'browser_open', hosts: [host] }, env)?.list, list, `${list} ${rule} ${host}`);
      assert.equal(decideByRules(rules, { tool: 'browser_open', hosts: ['example.com'] }, env)?.list, list, rule);
      assert.equal(decideByRules(rules, { tool: 'browser_open', hosts: ['\0'] }, env)?.list, list, rule);
      assert.equal(decideByRules(rules, { tool: 'browser_open', hosts: [] }, env)?.list, list, rule);
      assert.equal(decideByRules(rules, { tool: 'web_download', paths: ['/fixture/downloads'], hosts: ['localhost'] }, env)?.list, list, rule);
      assert.equal(decideByRules(rules, { tool: 'web_fetch', hosts: ['localhost'] }, env)?.list, list, rule);
    }
    assert.equal(decideByRules(compileRules({ [list]: ['WebFetch(domain:example.com)'] }), { tool: 'browser_open', hosts: ['example.com'] }, env)?.list, list);
    assert.equal(decideByRules(compileRules({ [list]: ['browser_open'] }), { tool: 'browser_open', hosts: ['localhost'] }, env)?.list, list);
  }
});

test('WebFetch の allow は web_download・browser_open を通す決まりにならない（広げるのは deny・ask だけ）', () => {
  const env = { windows: false, home: '/fixture', base: '/fixture' };
  for (const allow of ['WebFetch', 'WebFetch(domain:example.com)']) {
    const rules = compileRules({ allow: [allow] });
    assert.equal(decideByRules(rules, { tool: 'web_fetch', hosts: ['example.com'] }, env)?.list, 'allow', allow);
    assert.equal(decideByRules(rules, { tool: 'web_download', paths: ['/fixture/downloads'], hosts: ['example.com'] }, env), undefined, allow);
    assert.equal(decideByRules(rules, { tool: 'browser_open', hosts: ['example.com'] }, env), undefined, allow);
  }
});

test('包んだコードの中で git の旗を挟んでも ask Bash(git commit *) は持ち主に聞く（判定役オン・判定役は呼ばれない）', async t => {
  for (const command of ['powershell -NoProfile -Command "git -C . commit -m x"', "Start-Process git -ArgumentList '-C','.','commit','-m','x' -Wait", "iex 'git -C . commit -m x'"]) {
    const r = rig(t, { ask: ['Bash(git commit *)'] }, 'on');
    r.config.tools.shell.shell = 'powershell';
    r.judge.answer = '{"decision":"allow","reason":"fine"}';
    const out = await r.call('shell_run', { command });
    assert.equal(out.decidedBy, 'pending', `${command}: ${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
    const rows = r.pending.list({ status: 'waiting' });
    assert.equal(rows.length, 1, command);
    assert.notEqual(rows[0]!.kind, 'judge', command);
    assert.notEqual(rows[0]!.kind, 'judge_failed', command);
    assert.deepEqual(r.ran, [], command);
    assert.equal(r.judge.calls, 0, command);
  }
});
