import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppConfig } from '../src/config/schema.ts';
import { selfRunRig } from './helpers/self-run-rig.ts';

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
  assert.equal(out.decidedBy, 'rule-deny');
  assert.match(out.output.content, /git push \*/u);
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
