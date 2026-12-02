import assert from 'node:assert/strict';
import { test } from 'node:test';
import { insertChange, sha256 } from '../src/changes/record.ts';
import { lexShell } from '../src/tools/hooks/shell-lex.ts';
import { selfRunRig, TRIAL_FILES } from './helpers/self-run-rig.ts';

// 許可の刷新 第 1 弾 手順 5（A-11）の細部: 判定役が切のとき、読むだけの foreach と beat が変えたファイルの git restore は通し、
// それ以外の形（書く・消す・読めない並び・外・秘密・指示ファイル・ほかの git の動き）は今までどおり持ち主に聞く・断る

const WINDOWS = process.platform === 'win32';
const FILES: Readonly<Record<string, string>> = { ...TRIAL_FILES, 'AGENTS.md': 'rules\n', 'src/other.ts': 'export const o = 1;\n' };

function rig(t: { after: (fn: () => void) => void }, judge: 'on' | 'off', changed: readonly string[] = ['src/server.ts']) {
  const r = selfRunRig(t, c => { c.routing.judgeMode = judge; }, FILES);
  for (const path of changed) {
    insertChange(r.db, {
      project_id: 'p1', place: null, run_id: 'r1', conversation_id: 'c1', task_id: 't1', batch: null, path, action: 'modify',
      before_hash: sha256('before'), after_hash: sha256(FILES[path]!), size: 10, kept: 1, created_at: Date.now(),
    });
  }
  (r.ctx as { services?: unknown }).services = { db: r.db };
  return r;
}

test('A-11 foreach: 決まった文字の並びを回る読むだけの本体は、値ごとに書き下した文になる（どの語も決まった値）', () => {
  const lexed = lexShell("foreach ($f in 'src/server.ts', 'src/cli.ts') { Select-String -Path $f -Pattern 'port' }", 'powershell');
  assert.equal(lexed.ok, true);
  if (!lexed.ok) return;
  const copies = lexed.statements.filter(st => st.fromLoop === true);
  assert.deepEqual(copies.map(st => st.words.map(w => w.text)), [['Select-String', '-Path', 'src/server.ts', '-Pattern', 'port'], ['Select-String', '-Path', 'src/cli.ts', '-Pattern', 'port']]);
  assert.equal(copies.some(st => st.words.some(w => w.dynamic)), false);
  assert.equal(copies.every(st => st.reentry === undefined && st.nested === true), true);
});

test('A-11 foreach: 書く・消す・パイプ・変数の別の使い方・読めない並び・引用符つきの変数・ワイルドカードは書き下さない（今までの読み）', () => {
  const kept = [
    "foreach ($f in 'a', 'b') { Remove-Item $f }",
    "foreach ($f in 'a', 'b') { Get-Content $f; Set-Content $f x }",
    "foreach ($f in 'a', 'b') { Get-Content $f > out.txt }",
    "foreach ($f in 'a', 'b') { Get-Content $f | Select-Object -First 1 }",
    "foreach ($f in 'a', 'b') { Get-Content $f.Name }",
    "foreach ($f in 'a', 'b') { Get-Content \"$f\" }",
    "foreach ($f in 'a', 'b') { Get-Content $g }",
    "foreach ($f in 'a', 'b') { Get-Content $f; $f = 'c' }",
    'foreach ($f in Get-ChildItem) { Select-String -Path $f -Pattern x }',
    'foreach ($f in $list) { Select-String -Path $f -Pattern x }',
    "foreach ($f in 'a*', 'b') { Get-Content $f }",
    "foreach ($f in '~/x', 'b') { Get-Content $f }",
    "foreach ($f in '-x', 'b') { Get-Content $f }",
    "foreach ($f in 'a', $x) { Get-Content $f }",
    "foreach ($f in 'a', \"b$x\") { Get-Content $f }",
    "foreach ($f in 'a', 'b') { Unknown-Tool $f }",
    "foreach ($f in 'a', 'b') { & $f }",
    "foreach ($f in 'a', 'b') { Get-Content { $f } }",
  ];
  for (const command of kept) {
    const lexed = lexShell(command, 'powershell');
    if (!lexed.ok) continue;
    assert.equal(lexed.statements.some(st => st.fromLoop === true), false, command);
  }
});

const route = async (t: { after: (fn: () => void) => void }, command: string, judge: 'on' | 'off' = 'off', changed?: readonly string[]) => {
  const r = rig(t, judge, changed);
  r.judge.answer = '{"decision":"ask","reason":"not sure"}';
  const out = await r.routeOf({ command });
  return { r, out };
};

test('A-11 foreach 判定役 off: 書く・消す・読めない並び・外・秘密・変数の別の使い方は、今までどおり持ち主に聞く・断る（動かない）', { skip: !WINDOWS && 'PowerShell の形' }, async t => {
  const cases: Array<[string, 'owner' | 'deny']> = [
    ["foreach ($f in 'src/server.ts') { Remove-Item $f }", 'owner'],
    ["foreach ($f in 'src/server.ts') { Get-Content $f; Set-Content $f x }", 'owner'],
    ['foreach ($f in Get-ChildItem) { Select-String -Path $f -Pattern port }', 'owner'],
    ["foreach ($f in 'src/server.ts') { Get-Content $f.Name }", 'owner'],
    ["foreach ($f in 'src/server.ts') { Get-Content $f | Select-Object -First 1 }", 'owner'],
    ["foreach ($f in '../../outside.txt') { Get-Content $f }", 'owner'],
    ["foreach ($f in '.env') { Get-Content $f }", 'deny'],
    ["foreach ($f in 'src/server.ts', '.env') { Select-String -Path $f -Pattern port }", 'deny'],
  ];
  for (const [command, want] of cases) {
    const { r, out } = await route(t, command);
    assert.equal(out.route, want, `${command} → ${out.route} (${out.detail})`);
    assert.deepEqual(r.ran, [], command);
    assert.equal(r.judge.calls, 0, command);
  }
});

test('A-11 foreach 判定役 off: 値ごとの読みは、1 つでも製品の外・秘密のパスがあれば通さない。製品の中の決まったファイルだけなら通す', { skip: !WINDOWS && 'PowerShell の形' }, async t => {
  const ok = await route(t, "foreach ($f in 'src/server.ts', 'src/cli.ts', 'package.json') { Select-String -Path $f -Pattern 'port' }");
  assert.equal(ok.out.route, 'allow', `${ok.out.route} (${ok.out.detail})`);
  assert.equal(ok.r.ran.length, 1);
  const bad = await route(t, "foreach ($f in 'src/server.ts', '../outside.txt') { Select-String -Path $f -Pattern 'port' }");
  assert.equal(bad.out.route, 'owner', `${bad.out.route} (${bad.out.detail})`);
  assert.deepEqual(bad.r.ran, []);
});

test('A-11 git restore 判定役 off: beat が変えたファイルを名指しで戻すだけの形は通す（-- 付き・複数・--worktree）', async t => {
  for (const command of ['git restore src/server.ts', 'git restore -- src/server.ts', 'git restore --worktree src/server.ts', 'git restore src/server.ts src/cli.ts']) {
    const { r, out } = await route(t, command, 'off', ['src/server.ts', 'src/cli.ts']);
    assert.notEqual(out.route, 'owner', `${command} → ${out.route} (${out.detail})`);
    assert.deepEqual(r.ran, [command], command);
    assert.equal(r.judge.calls, 0, command);
  }
});

test('A-11 git restore 判定役 off: 変えていないファイルが混じる・. ・ワイルドカード・--source・--staged・指示ファイル・つないだほかの動きは、聞く', async t => {
  const cases = [
    'git restore src/server.ts src/other.ts', 'git restore .', 'git restore src', 'git restore src/*.ts', 'git restore --source=HEAD~1 src/server.ts', 'git restore --staged src/server.ts',
    'git restore src/server.ts; git clean -fd', 'git restore src/server.ts; git checkout main', 'git -C . restore src/server.ts', 'git restore $f',
  ];
  for (const command of cases) {
    const { r, out } = await route(t, command, 'off', ['src/server.ts']);
    assert.equal(out.route, 'owner', `${command} → ${out.route} (${out.detail})`);
    assert.deepEqual(r.ran, [], command);
    assert.equal(r.judge.calls, 0, command);
  }
  // beat が書いた指示ファイルも、戻す操作は持ち主へ（指示ファイルは必ず聞くもの）
  const own = await route(t, 'git restore AGENTS.md', 'off', ['AGENTS.md']);
  assert.equal(own.out.route, 'owner', `${own.out.route} (${own.out.detail})`);
  assert.deepEqual(own.r.ran, []);
});

test('A-11 git restore 判定役 off: 種類 code を通すのは beat 自身の restore だけで、ほかの git の作業ツリーを書き換える動き（checkout・merge・reset・stash pop）は聞く', async t => {
  for (const command of ['git checkout main', 'git merge feature', 'git stash pop', 'git switch main', 'git checkout -- src/server.ts', 'git reset --hard']) {
    const { r, out } = await route(t, command, 'off', ['src/server.ts']);
    assert.notEqual(out.route, 'allow', `${command} → ${out.route} (${out.detail})`);
    assert.notEqual(out.route, 'step4', `${command} → ${out.route} (${out.detail})`);
    assert.deepEqual(r.ran, [], command);
  }
});
