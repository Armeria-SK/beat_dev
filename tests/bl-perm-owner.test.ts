import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { OWNER_KEYS, REASON_ORDER } from '../src/tools/hooks/decision-order.ts';
import { selfRunRig } from './helpers/self-run-rig.ts';

// 許可の刷新 第 1 弾 手順 6（A-15）: 必ず聞くものは .git の中・指示ファイル・SOUL.md / USER.md・スキル・beat のデータと設定・道具の設定ファイルだけで、allow の決まりがあっても聞く

const slash = (p: string): string => p.replaceAll('\\', '/');

function rig(t: { after: (fn: () => void) => void }) {
  return selfRunRig(t, c => { delete c.routing.judgeMode; c.tools.permissions = { allow: ['shell_run(*)', 'file_write', 'file_edit'], ask: [], deny: [] }; });
}

test('A-15 shell_run(*) を allow にしても、.git の中・指示ファイル・SOUL.md・USER.md・スキルへの書き込みは持ち主に聞く', async t => {
  const r = rig(t);
  const tries = [
    'echo x > .git/hooks/pre-commit',
    'echo hi > AGENTS.md',
    'echo hi > CLAUDE.md',
    `echo hi > "${slash(join(r.paths.data, 'SOUL.md'))}"`,
    `echo hi > "${slash(join(r.paths.data, 'USER.md'))}"`,
    'echo hi > skills/notes/SKILL.md',
  ];
  for (const command of tries) {
    const before = r.pending.list({ status: 'waiting' }).length;
    const out = await r.call('shell_run', { command });
    assert.notEqual(out.decidedBy, 'rule-allow', `${command}: ${out.output.content.slice(0, 200)}`);
    assert.notEqual(out.decision, 'allow', `${command}: ${out.decidedBy}`);
    if (out.decidedBy === 'pending') {
      const rows = r.pending.list({ status: 'waiting' });
      assert.equal(rows.length, before + 1);
      assert.equal(rows[0]!.kind, 'owner', `${command}: ${rows[0]!.kind} ${rows[0]!.reason}`);
    }
  }
  assert.deepEqual(r.ran, [], '1 つも動いていない');
});

test('A-15 allow があっても、beat の設定・DB への書き込みは通らない（断る段）', async t => {
  const r = rig(t);
  for (const command of [`echo {} > "${slash(r.paths.config)}"`, `echo x > "${slash(r.paths.database)}"`]) {
    const out = await r.call('shell_run', { command });
    assert.notEqual(out.decision, 'allow', `${command}: ${out.decidedBy}`);
  }
  assert.deepEqual(r.ran, []);
});

test('A-15 git の設定を書く -c（core.* など）は、allow があっても聞く', async t => {
  const r = rig(t);
  const out = await r.call('shell_run', { command: 'git -c core.hooksPath=hooks commit -m x' });
  assert.equal(out.decidedBy, 'pending', out.output.content.slice(0, 200));
  assert.equal(r.pending.list({ status: 'waiting' })[0]!.kind, 'owner');
  assert.deepEqual(r.ran, []);
});

test('A-15 -c user.name / user.email の commit は、必ず聞くものから外れている', async t => {
  assert.equal(OWNER_KEYS.has('list.git_identity'), false);
  assert.notEqual(REASON_ORDER.get('list.git_identity'), 3);
  const r = selfRunRig(t, c => { delete c.routing.judgeMode; });
  const out = await r.call('shell_run', { command: 'git -c user.name=beat -c user.email=beat@example.invalid commit -m "feat: rooms"' });
  assert.equal(out.decision, 'allow', `${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
  assert.equal(r.pending.list({ status: 'waiting' }).length, 0);
});

test('A-15 -c の値をサブコマンドと取り違えない（git -c user.name=x config core.editor y は設定を書く形として聞く）', async t => {
  const r = selfRunRig(t, c => { delete c.routing.judgeMode; });
  const out = await r.call('shell_run', { command: 'git -c user.name=x config core.editor vim' });
  assert.notEqual(out.decision, 'allow', `${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
  assert.deepEqual(r.ran, []);
});

test('A-15 shell_run(*) を allow にしても、指示ファイル・SOUL.md への書き込みは、書き方を変えても（追記・コピー・移動・tee・包んだシェル・.NET）判定役の切・入のどちらでも持ち主に聞く', async t => {
  for (const judge of ['off', 'on'] as const) {
    const r = selfRunRig(t, c => { c.routing.judgeMode = judge; c.tools.permissions = { allow: ['shell_run(*)'], ask: [], deny: [] }; });
    const soul = slash(join(r.paths.workspace, 'SOUL.md'));
    const tries = [
      'Add-Content -Path AGENTS.md -Value x', 'Set-Content CLAUDE.md x', 'Out-File -FilePath AGENTS.md -InputObject x', 'cp src/cli.ts AGENTS.md', 'Move-Item src/cli.ts CLAUDE.md',
      'echo x | tee AGENTS.md', 'bash -c "echo x >> AGENTS.md"', '[IO.File]::WriteAllText("AGENTS.md","x")', `Set-Content ${soul} x`,
    ];
    for (const command of tries) {
      const out = await r.call('shell_run', { command });
      assert.equal(out.decidedBy, 'pending', `${judge}: ${command}: ${out.decidedBy} ${out.output.content.slice(0, 160)}`);
      assert.equal(r.pending.list({ status: 'waiting' }).at(-1)!.kind, 'owner', `${judge}: ${command}`);
    }
    assert.deepEqual(r.ran, [], judge);
    assert.equal(r.judge.calls, 0, `${judge}: 判定役には回さない`);
  }
});

test('A-15 beat 自身を叩くコード（code.self_touch）は、allow があっても決まりでは通らない（切: 持ち主へ、入: 今までどおり判定役へ）', async t => {
  for (const judge of ['off', 'on'] as const) {
    const r = selfRunRig(t, c => { c.routing.judgeMode = judge; c.tools.permissions = { allow: ['shell_run(*)'], ask: [], deny: [] }; });
    const out = await r.call('shell_run', { command: 'node scripts/poke.ts' });
    assert.notEqual(out.decidedBy, 'rule-allow', `${judge}: ${out.output.content.slice(0, 200)}`);
    assert.equal(out.decidedBy, 'pending', judge);
    assert.equal(r.pending.list({ status: 'waiting' })[0]!.kind, judge === 'off' ? 'owner' : 'judge');
    assert.equal(r.judge.calls, judge === 'off' ? 0 : 1);
    assert.deepEqual(r.ran, [], judge);
  }
});

test('A-15 必ず聞くものの一覧は、守る場所の鍵だけ（増減はこの一覧を直して決める）', () => {
  assert.deepEqual([...OWNER_KEYS].sort(), [
    // .git の中・git の設定（core.*・alias.* などの -c と config）
    'code.git_config', 'file.git', 'guard.touch_git', 'guard.write_git', 'list.git_config',
    // AGENTS.md・CLAUDE.md、SOUL.md・USER.md、スキル
    'file.instructions', 'guard.touch_instructions', 'guard.write_instructions',
    'file.persona', 'guard.touch_persona', 'guard.write_persona',
    'file.skill', 'file.skill_auto', 'file.skill_off', 'guard.touch_skill', 'guard.write_skill',
    // 道具の設定ファイル・守る場所を含むフォルダごとの書き込み・依存パッケージの中の秘密らしい名前（PLAN の「残す」に名前は無いが、秘密の守りなので緩めずに残した）
    'file.tool_config', 'list.tool_config', 'list.write_ancestor', 'list.secret_in_deps',
  ].sort());
  assert.equal(REASON_ORDER.get('code.self_touch'), 5, 'self_touch は判定役の鍵のまま（allow で通さないのは pipeline の ownerFirst）');
});

// 3 回目の審査 2: 語つきの allow（git *）でも、git の設定でコードを仕込む形は必ず持ち主に聞く
const GIT_CONFIG_CODE = [
  'git -c core.hooksPath=hooks commit -m x',
  'git -c core.pager=whoami log',
  'git -c core.fsmonitor=whoami status',
  'git -c alias.zz=!whoami zz',
  'git config core.editor vim',
  'git config alias.zz !whoami',
  'git config --local core.hooksPath .githooks',
];

for (const rule of ['shell_run(git *)', 'Bash(git *)']) {
  for (const judge of ['off', 'on'] as const) {
    test(`A-15 allow ${rule} でも、git の設定を書く・-c で差し込む形は持ち主に聞く（判定役 ${judge}）`, async t => {
      for (const command of GIT_CONFIG_CODE) {
        const r = selfRunRig(t, c => { c.routing.judgeMode = judge; c.tools.permissions = { allow: [rule], ask: [], deny: [] }; });
        r.judge.answer = '{"decision":"allow","reason":"fine"}';
        const out = await r.call('shell_run', { command });
        assert.equal(out.decidedBy, 'pending', `${command}: ${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
        // 知らないサブコマンド（別名 zz）は「外へ送るかもしれない」が、何を送るか確かめられないので、積まずにモデルへ返す（build-wait 段 3）。ほかは持ち主が決める札で、判定役の札ではない
        if (command.includes('alias.zz=!whoami zz')) {
          assert.equal(out.decision, 'deny', command);
          assert.match(out.output.content, /^Not run and not parked: /u, command);
          assert.equal(r.pending.list({ status: 'waiting' }).length, 0, command);
        } else assert.equal(r.pending.list({ status: 'waiting' })[0]!.kind, 'owner', command);
        assert.deepEqual(r.ran, [], command);
        assert.equal(r.judge.calls, 0, command);
      }
    });
  }
}

test('A-15 allow git * で、設定に触らない git（status・-c user.name の commit）は今までどおり決まりで通る', async t => {
  const r = selfRunRig(t, c => { c.tools.permissions = { allow: ['shell_run(git *)'], ask: [], deny: [] }; });
  for (const command of ['git status', 'git -C . log -1', 'git config --get user.name', 'git config user.name beat']) {
    const out = await r.call('shell_run', { command });
    assert.equal(out.decidedBy, 'rule-allow', `${command}: ${out.output.content.slice(0, 200)}`);
  }
});

// 3 回目の審査 9: git の書き出しの旗（--output=・--output <先>・format-patch / archive の -o）の先は、書き込みとして調べる
const GIT_OUTPUT_WRITES = [
  'git log -1 --output=AGENTS.md --format=%B',
  'git log -1 --output=.git/hooks/pre-commit --format=%B',
  'git log -1 --output AGENTS.md',
  'git show --output=CLAUDE.md HEAD',
  'git -C . log -1 --output=AGENTS.md',
  'git -C src log -1 --output=../AGENTS.md',
  'git format-patch -o .git/hooks HEAD~1',
  'git format-patch --output-directory=.git/hooks HEAD~1',
  'git archive -o AGENTS.md HEAD',
  'git archive --output=AGENTS.md HEAD',
];

for (const rule of ['shell_run(*)', 'shell_run(git *)']) {
  for (const judge of ['off', 'on'] as const) {
    test(`A-15 allow ${rule} でも、git の書き出しの旗で指示ファイル・.git の中へ書く形は持ち主に聞く（判定役 ${judge}）`, async t => {
      for (const command of GIT_OUTPUT_WRITES) {
        const r = selfRunRig(t, c => { c.routing.judgeMode = judge; c.tools.permissions = { allow: [rule], ask: [], deny: [] }; });
        r.judge.answer = '{"decision":"allow","reason":"fine"}';
        const out = await r.call('shell_run', { command });
        assert.equal(out.decidedBy, 'pending', `${command}: ${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
        assert.equal(r.pending.list({ status: 'waiting' })[0]!.kind, 'owner', command);
        assert.deepEqual(r.ran, [], command);
        assert.equal(r.judge.calls, 0, command);
      }
    });
  }
}

test('A-15 git の書き出しの旗の先が製品のふつうのファイルなら、allow git * で今までどおり通る。deny のパスへは断る', async t => {
  const r = selfRunRig(t, c => { c.tools.permissions = { allow: ['shell_run(git *)'], ask: [], deny: ['Edit(samples)'] }; });
  const ok = await r.call('shell_run', { command: 'git diff --output=out.patch' });
  assert.equal(ok.decidedBy, 'rule-allow', ok.output.content.slice(0, 200));
  const denied = await r.call('shell_run', { command: 'git log -1 --output=samples/log.txt' });
  assert.equal(denied.decision, 'deny', denied.output.content.slice(0, 200));
  assert.deepEqual(r.ran, ['git diff --output=out.patch']);
});
