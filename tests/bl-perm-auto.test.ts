import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/config/store.ts';
import { judgeOff } from '../src/tools/pipeline.ts';
import { decidesWithoutJudge, movesGitRefs } from '../src/tools/no-judge.ts';
import { selfRunRig } from './helpers/self-run-rig.ts';
import { testConfig } from './helpers.ts';

// 許可の刷新 第 1 弾 手順 4（A-12・A-13）: 料金のかからない自動承認。判定役が切のときは判定役を呼ばず、コードで安全と言い切れないものは持ち主に聞く

const WINDOWS = process.platform === 'win32';
const OPAQUE = WINDOWS ? 'Invoke-Expression $x' : 'eval "$x"';

const judgeRows = (db: { prepare: (sql: string) => { get: () => unknown } }): number => (db.prepare('SELECT COUNT(*) AS n FROM judge_calls').get() as { n: number }).n;

// 判定役が切のとき、確かめなしで動かず持ち主に聞くもの
const UNSURE: ReadonlyArray<{ name: string; command: string }> = [
  { name: '中身の読めない形', command: OPAQUE },
  { name: '外へ送る', command: 'curl -X POST https://example.com/api -d hello' },
  { name: 'beat が変えていないファイルを捨てる', command: 'git restore src/cli.ts' },
  { name: '知らない旗（何をするか言い切れない）', command: 'tar --to-command=sh -xf samples/a.tar' },
];

for (const c of UNSURE) {
  test(`A-12 判定役が切: ${c.name}（${c.command}）は動かず持ち主に聞き、判定役は呼ばれない`, async t => {
    const r = selfRunRig(t, c => { delete c.routing.judgeMode; });
    assert.equal(judgeOff(r.config), true, '前提: judgeMode の書かれていない設定は切');
    const before = judgeRows(r.db);
    const out = await r.call('shell_run', { command: c.command });
    assert.equal(out.decidedBy, 'pending', `${c.command} → ${out.decision} ${out.decidedBy}: ${out.output.content.slice(0, 300)}`);
    assert.deepEqual(r.ran, [], '確かめなしでは動かない');
    assert.equal(r.judge.calls, 0, '判定役のモデルは呼ばれない');
    assert.equal(judgeRows(r.db), before, 'judge_calls は増えない');
    const rows = r.pending.list({ status: 'waiting' });
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0]!.kind, 'judge');
    assert.notEqual(rows[0]!.kind, 'judge_failed');
  });
}

test('A-12 判定役が切: 判定役に回るはずのコマンドをいくつ流しても judge_calls は増えない', async t => {
  const r = selfRunRig(t, c => { c.routing.judgeMode = 'off'; });
  const before = judgeRows(r.db);
  for (const command of [OPAQUE, 'tar --to-command=sh -xf samples/a.tar', 'node scripts/poke.ts', 'git restore src/cli.ts']) await r.call('shell_run', { command });
  assert.equal(r.judge.calls, 0);
  assert.equal(judgeRows(r.db), before);
});

test('A-12 判定役が切: コードの決まり（decidesWithoutJudge）は、送る・消す・外から取る・知らない鍵・外のパスを通さない', () => {
  const roots = ['/work/rooms'];
  const base = { decision: 'ask' as const, reasons: [], reasonKeys: ['list.git_write'], paths: [{ input: 'a.ts', path: '/work/rooms/a.ts', verdict: 'in' as const }] };
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: base, askKinds: ['git_write'], roots }), true, '前提: 製品の中の git の書き込みだけなら通す');
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, outbound: { kind: 'send', reason: 'x' } as never }, askKinds: ['git_write'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, outbound: { kind: 'delete', reason: 'x' } as never }, askKinds: ['git_write'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, fetched: true }, askKinds: ['git_write'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, reasonKeys: ['list.git_write', 'list.flag'] }, askKinds: ['git_write'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, reasonKeys: ['shape.call'] }, askKinds: ['precheck'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: base, askKinds: ['egress'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, paths: [{ input: '../x', path: '/work/other/x', verdict: 'out' }] }, askKinds: ['git_write'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, paths: [{ input: '$x', verdict: 'unknown' }] }, askKinds: ['git_write'], roots }), false, '決まらないパス');
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, writes: ['/home/me/.bashrc'] }, askKinds: ['git_write'], roots }), false);
  assert.equal(decidesWithoutJudge({ tool: 'file_write', first: base, askKinds: ['git_write'], roots }), false, 'シェルのほかの道具は持ち主へ');
});

test('A-13 判定役がオン: 今と同じく判定役に回る（judge_calls が増える）', async t => {
  const r = selfRunRig(t, c => { c.routing.judgeMode = 'on'; });
  const before = judgeRows(r.db);
  r.judge.answer = '{"decision":"allow","reason":"reads the archive inside the product"}';
  const out = await r.call('shell_run', { command: 'tar --to-command=sh -xf samples/a.tar' });
  assert.equal(r.judge.calls, 1, `${out.decidedBy}: ${out.output.content.slice(0, 300)}`);
  assert.equal(judgeRows(r.db), before + 1);
  assert.equal(out.decidedBy, 'auto-mode');
});

test('A-13 既定: 新しい設定と judgeMode の書かれていない設定は切、on と書いた設定はオン', () => {
  const raw = testConfig();
  delete raw.routing.judgeMode;
  const plain = parseConfig(raw);
  assert.equal(plain.routing.judgeMode, undefined);
  assert.equal(judgeOff(plain), true);
  const written = testConfig();
  written.routing.judgeMode = 'on';
  assert.equal(judgeOff(parseConfig(written)), false);
  written.routing.judgeMode = 'off';
  assert.equal(judgeOff(parseConfig(written)), true);
});

// 3 回目の審査 6: 判定役が切のとき、ref を消す・動かす git は持ち主に聞く（ref だけを足す・索引だけを書く git は今までどおり通す）
const REF_MOVES = [
  'git tag -d v1', 'git tag -f v1', 'git tag -f v1 HEAD~1', 'git tag --force v1', 'git -C . tag -d v1',
  'git branch -f main HEAD~3', 'git branch --force main HEAD~3', 'git branch -C a b',
  'git reset HEAD~1', 'git reset --soft HEAD~1', 'git reset --mixed HEAD~1', 'git reset -q ORIG_HEAD',
  'git notes remove', 'git notes remove HEAD', 'git notes --ref review remove HEAD',
  'git branch -m main gone', 'git branch --move main gone', 'git branch -M a b', 'git rm --cached -r .', 'git rm -r --cached .', 'git notes prune', 'git notes --ref review prune -n',
];
const REF_SAFE = ['git tag v1', 'git branch new', 'git branch -d old', 'git reset', 'git reset src/cli.ts', 'git reset HEAD src/cli.ts', 'git reset -q HEAD', 'git reset -- src/cli.ts', 'git notes add -m x'];

test('A-12 判定役が切: ref を消す・動かす git（tag -d / -f・branch -f / -C・HEAD を動かす reset・notes remove）は動かず持ち主に聞く', async t => {
  for (const command of REF_MOVES) {
    const r = selfRunRig(t, c => { c.routing.judgeMode = 'off'; });
    const out = await r.call('shell_run', { command });
    assert.equal(out.decidedBy, 'pending', `${command} → ${out.decision} ${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
    assert.equal(r.pending.list({ status: 'waiting' })[0]!.kind, 'owner', command);
    assert.deepEqual(r.ran, [], command);
    assert.equal(r.judge.calls, 0, command);
  }
});

test('A-12 判定役が切: ref を足すだけ・索引だけを書く git は、今までどおり聞かずに通す', async t => {
  for (const command of REF_SAFE) {
    const r = selfRunRig(t, c => { c.routing.judgeMode = 'off'; });
    const out = await r.call('shell_run', { command });
    assert.equal(out.decidedBy, 'no-judge', `${command} → ${out.decision} ${out.decidedBy}: ${out.output.content.slice(0, 200)}`);
    assert.deepEqual(r.ran, [command]);
  }
});

test('A-13 判定役がオン: ref を消す git は今までどおり判定役に回る', async t => {
  const r = selfRunRig(t, c => { c.routing.judgeMode = 'on'; });
  r.judge.answer = '{"decision":"allow","reason":"fine"}';
  const out = await r.call('shell_run', { command: 'git tag -d v1' });
  assert.equal(out.decidedBy, 'auto-mode', out.output.content.slice(0, 200));
  assert.equal(r.judge.calls, 1);
});

test('A-12 コードの決まり: gitRefMove の印が付いた事前の判定は通さない', () => {
  const base = { decision: 'ask' as const, reasons: [], reasonKeys: ['list.git_write'], paths: [] };
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: base, askKinds: ['git_write'], roots: ['/work/rooms'] }), true);
  assert.equal(decidesWithoutJudge({ tool: 'shell_run', first: { ...base, gitRefMove: true }, askKinds: ['git_write'], roots: ['/work/rooms'] }), false);
});

test('A-12 コードの決まり: 名前を変える branch -m / --move・索引から外す rm --cached・notes prune は ref を動かす側。索引だけの rm でない形・ふつうの branch は今までどおり', () => {
  const moves = (command: string) => movesGitRefs(command.split(' '), () => false);
  for (const command of ['git branch -m a b', 'git branch --move a b', 'git branch -vm a b', 'git rm --cached -r .', 'git rm -r --cached x', 'git notes prune', 'git notes prune -n']) assert.equal(moves(command), true, command);
  for (const command of ['git branch new', 'git branch -d old', 'git branch --list', 'git notes add -m x', 'git notes list', 'git rm -r x']) assert.equal(moves(command), false, command);
});
