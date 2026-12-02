import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { insertChange, sha256 } from '../src/changes/record.ts';
import { selfRunRig, TRIAL_FILES } from './helpers/self-run-rig.ts';

// 許可の刷新 第 1 弾（plan.md 手順 1・A-11）: 毎日の Build で聞かれていた 4 種類のコマンドが、製品のフォルダの中で持ち主に聞かずに動く。
// 判定役が切のときは判定役も呼ばない（料金なし）。判定役がオンでも、コードで決められるものは持ち主に回らない

const WINDOWS = process.platform === 'win32';

const FILES: Readonly<Record<string, string>> = {
  ...TRIAL_FILES,
  'tests/helpers/tsx-loader.mjs': 'export {};\n',
  'tests/rooms.test.ts': "import { test } from 'node:test';\ntest('rooms', () => {});\n",
};

interface Case { name: string; command: string; windowsOnly?: boolean }

const CASES: readonly Case[] = [
  { name: 'commit の名前とメール', command: 'git -c user.name=beat -c user.email=beat@example.invalid commit -m "feat: rooms"' },
  { name: '自分で書いた試験', command: 'node --import ./tests/helpers/tsx-loader.mjs --test tests/rooms.test.ts' },
  { name: '読むだけの foreach', command: "foreach ($f in 'src/server.ts', 'src/cli.ts') { Select-String -Path $f -Pattern 'port' }", windowsOnly: true },
  { name: 'beat が変えたファイルの git restore', command: 'git restore src/server.ts' },
];

function rig(t: { after: (fn: () => void) => void }, judge: 'on' | 'off') {
  const r = selfRunRig(t, c => { c.routing.judgeMode = judge; }, FILES);
  // このタスクの実行で beat が src/server.ts を書き換えた記録（file_changes）
  insertChange(r.db, {
    project_id: 'p1', place: null, run_id: 'r1', conversation_id: 'c1', task_id: 't1', batch: null, path: 'src/server.ts', action: 'modify',
    before_hash: sha256('before'), after_hash: sha256(FILES['src/server.ts']!), size: 10, kept: 1, created_at: Date.now(),
  });
  // 実行のときと同じく、道具から DB（変えたファイルの記録）を読める
  (r.ctx as { services?: unknown }).services = { db: r.db };
  return r;
}

for (const judge of ['off', 'on'] as const) {
  for (const c of CASES) {
    test(`A-11 判定役 ${judge}: ${c.name}（${c.command}）は持ち主に聞かずに動く`, { skip: c.windowsOnly && !WINDOWS ? 'PowerShell の形' : false }, async t => {
      const r = rig(t, judge);
      r.judge.answer = '{"decision":"allow","reason":"fine"}';
      const out = await r.routeOf({ command: c.command });
      const keys = (out.pre.reasonKeys ?? []).join(',');
      assert.notEqual(out.route, 'owner', `${c.command} → ${out.route} (${out.detail}) keys=${keys}`);
      assert.notEqual(out.route, 'deny', `${c.command} → ${out.route} (${out.detail}) keys=${keys}`);
      assert.equal(r.pending.list({ status: 'waiting' }).length, 0, `${c.command} は Pending に積まれない (${out.detail}) keys=${keys}`);
      assert.deepEqual(r.ran, [c.command], '本当に動いた');
      if (judge === 'off') assert.equal(r.judge.calls, 0, '判定役が切なら判定役は呼ばれない');
    });
  }
}

test('A-11 判定役 off: beat が変えていないファイルの git restore は、聞かずには動かない', async t => {
  const r = rig(t, 'off');
  const out = await r.routeOf({ command: 'git restore src/cli.ts' });
  assert.equal(out.route, 'owner', `${out.route} (${out.detail})`);
  assert.deepEqual(r.ran, []);
  assert.equal(r.judge.calls, 0);
});

test('A-11 判定役 off: beat が書いたあとにほかで変わったファイルの git restore は、聞かずには動かない', async t => {
  const r = rig(t, 'off');
  writeFileSync(join(r.ws, 'src/server.ts'), 'export const by = "edited by the owner";\n');
  const out = await r.routeOf({ command: 'git restore src/server.ts' });
  assert.equal(out.route, 'owner', `${out.route} (${out.detail})`);
  assert.deepEqual(r.ran, []);
});

test('A-11 判定役 off: git restore --source=HEAD~3 は今どおり聞く', async t => {
  const r = rig(t, 'off');
  const out = await r.routeOf({ command: 'git restore --source=HEAD~3 src/server.ts' });
  assert.equal(out.route, 'owner', `${out.route} (${out.detail})`);
  assert.deepEqual(r.ran, []);
});

test('A-11 判定役 off: git restore . は今どおり聞く', async t => {
  const r = rig(t, 'off');
  const out = await r.routeOf({ command: 'git restore .' });
  assert.equal(out.route, 'owner', `${out.route} (${out.detail})`);
  assert.deepEqual(r.ran, []);
});
