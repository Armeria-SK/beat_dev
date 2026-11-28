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
