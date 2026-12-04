import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { gitEntries } from '../src/changes/diff.ts';
import { defaultConfig } from '../src/config/store.ts';
import { openDatabase } from '../src/db/database.ts';
import { KV } from '../src/db/kv.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import {
  buildCommitMessage, commitAfterBuild, ensureRepo, FIRST_COMMIT_MESSAGE, FIRST_GITIGNORE, MAX_COMMIT_FILE_BYTES, repoMark, repoMarkKey, type EnsureResult,
} from '../src/projects/repo-init.ts';
import { snapshotBeforeBuild } from '../src/projects/snapshot-before.ts';
import { ProjectStore } from '../src/projects/store.ts';
import { rootKeyOf } from '../src/projects/work-folder.ts';
import { HELD_GLOBS, HELD_NAME, heldPath, Worktrees } from '../src/projects/worktree.ts';
import { inspectRepo } from '../src/tools/hooks/git-repo.ts';
import { removeDir, trackedTempDir } from './helpers.ts';

const gitAvailable = spawnSync('git', ['--version']).status === 0;
const WINDOWS = process.platform === 'win32';
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'owner', GIT_AUTHOR_EMAIL: 'o@o', GIT_COMMITTER_NAME: 'owner', GIT_COMMITTER_EMAIL: 'o@o' };
const TASK = 'aaaaaaaa-0000-4000-8000-00000000c0de';
const P = 'project-1';
type T = { after: (fn: () => void | Promise<void>) => void };

function rig(t: T) {
  const base = realpathSync.native(trackedTempDir());
  const data = join(base, 'data');
  const dir = join(base, 'product');
  mkdirSync(data);
  mkdirSync(dir);
  const db = openDatabase(':memory:', MIGRATIONS);
  t.after(async () => { db.close(); await removeDir(base); });
  const kv = new KV(db);
  const git = (...args: string[]): string => {
    const out = spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: GIT_ENV });
    if (out.status !== 0) throw new Error(`git ${args.join(' ')}: ${out.stderr}`);
    return out.stdout.trim();
  };
  const put = (name: string, content: string | Buffer = `${name}\n`): void => {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  };
  const ensure = (extra: Partial<Parameters<typeof ensureRepo>[0]> = {}): Promise<EnsureResult> => ensureRepo({ root: dir, projectId: P, dataDir: data, kv, ...extra });
  const commit = (extra: Partial<Parameters<typeof commitAfterBuild>[0]> = {}) => commitAfterBuild({ root: dir, projectId: P, taskId: TASK, title: 'Add the cart', dataDir: data, kv, ...extra });
  const tracked = (rev = 'HEAD'): string[] => git('ls-tree', '-r', '--name-only', rev).split('\n').filter(Boolean).sort();
  const count = (): number => Number(git('rev-list', '--count', 'HEAD'));
  return { base, data, dir, db, kv, git, put, ensure, commit, tracked, count };
}

function files(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else out[relative(root, abs).replaceAll('\\', '/')] = readFileSync(abs, 'latin1');
    }
  };
  walk(root);
  return out;
}

async function withEnv<R>(vars: Record<string, string | undefined>, run: () => Promise<R>): Promise<R> {
  const keys = Object.keys(vars).map(name => Object.keys(process.env).find(key => WINDOWS && key.toUpperCase() === name.toUpperCase()) ?? name);
  const before = keys.map(key => process.env[key]);
  Object.values(vars).forEach((value, i) => { if (value === undefined) delete process.env[keys[i]!]; else process.env[keys[i]!] = value; });
  try { return await run(); } finally {
    keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; });
  }
}

const hook = (marker: string, name: string): string => `#!/bin/sh\necho ${name} >> '${marker.replaceAll('\\', '/')}'\n`;

test('git-default: 空のフォルダに main のリポジトリと最初のコミットを作り、作者は beat、status は空、印を書く', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  const inits: Array<{ gitignore: boolean }> = [];
  const result = await r.ensure({ onInit: info => inits.push(info) });
  assert.equal(result.kind, 'created', JSON.stringify(result));
  if (result.kind !== 'created') return;
  assert.deepEqual(inits, [{ gitignore: true }]);
  assert.equal(result.gitignore, true);
  assert.equal(result.indexSynced, true);
  assert.equal(r.git('symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(r.count(), 1);
  assert.equal(r.git('rev-parse', 'HEAD'), result.first);
  assert.equal(r.git('log', '-1', '--format=%an <%ae>|%cn <%ce>|%s'), `beat <beat@localhost>|beat <beat@localhost>|${FIRST_COMMIT_MESSAGE}`);
  assert.equal(r.git('status', '--porcelain=v1', '--untracked-files=all'), '');
  assert.deepEqual(r.tracked(), ['.gitignore']);
  assert.equal(readFileSync(join(r.dir, '.gitignore'), 'utf8'), FIRST_GITIGNORE);
  assert.deepEqual(repoMark(r.kv, P), { first: result.first });
  assert.equal(existsSync(join(r.dir, '.git', 'hooks')), false, 'ひな形を写さない');
  assert.equal(existsSync(join(r.dir, '.git', 'info')), false, 'ひな形を写さない');
  const repo = inspectRepo(r.dir);
  assert.equal(repo.found && !repo.unreadable && repo.configOk, true, JSON.stringify(repo));
  assert.doesNotMatch(readFileSync(join(r.dir, '.git', 'config'), 'utf8'), /worktree|\[user|\[remote/iu);
});

test('git-default: 最初の .gitignore は HELD_NAME と同じ名前を止める', () => {
  for (const name of ['.env', '.env.local', 'foo.env', 'a.pem', 'a.key', 'credentials.json', 'secrets.yml', 'service-account-x.json']) {
    assert.equal(HELD_NAME.test(name), true, name);
    assert.equal(heldPath(`sub/${name}`), true, name);
  }
  for (const glob of HELD_GLOBS) assert.equal(FIRST_GITIGNORE.split('\n').includes(glob), true, glob);
  assert.equal(HELD_GLOBS.every(glob => HELD_NAME.test(glob.replaceAll('*', 'x'))), true);
  assert.equal(heldPath('src/secret-santa.ts'), false);
  assert.equal(FIRST_GITIGNORE.includes('!'), false, '止める名前を外す行は書かない');
});

test('git-default: もうある .gitignore（秘密の行なし）は 1 バイトも変えず、秘密らしい名前のファイルは最初のコミットに入れない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  const ignore = '# mine\r\nlogs/\r\n';
  r.put('.gitignore', ignore);
  const secrets = ['credentials.json', 'secrets.yml', 'service-account-x.json', 'foo.env', '.env', 'a.pem', 'deep/credentials.json', 'deep/id_rsa', 'deep/.env.local'];
  for (const name of secrets) r.put(name, 'token=1\n');
  r.put('src/app.ts', 'export {};\n');
  r.put('logs/x.log');
  const result = await r.ensure();
  assert.equal(result.kind, 'created', JSON.stringify(result));
  if (result.kind !== 'created') return;
  assert.equal(result.gitignore, false);
  assert.equal(readFileSync(join(r.dir, '.gitignore'), 'latin1'), ignore);
  assert.deepEqual(r.tracked(), ['.gitignore', 'src/app.ts']);
  for (const name of secrets) assert.equal(readFileSync(join(r.dir, name), 'utf8'), 'token=1\n', '作業の木には残る');
  assert.equal(r.git('rev-list', '--all', '--objects').includes('credentials.json'), false);
});

for (const kind of ['dir', 'file', 'link'] as const) {
  test(`git-default: 直下に .git がもうある（${kind}）なら exists で、何も書かない`, { skip: !gitAvailable }, async t => {
    const r = rig(t);
    r.put('a.txt');
    if (kind === 'dir') mkdirSync(join(r.dir, '.git'));
    else if (kind === 'file') writeFileSync(join(r.dir, '.git'), 'gitdir: ../elsewhere\n');
    else { mkdirSync(join(r.base, 'target')); symlinkSync(join(r.base, 'target'), join(r.dir, '.git'), WINDOWS ? 'junction' : 'dir'); }
    const before = files(r.dir);
    assert.deepEqual(await r.ensure(), { kind: 'exists' });
    assert.deepEqual(files(r.dir), before);
    assert.deepEqual(readdirSync(join(r.base, kind === 'link' ? 'target' : 'data')).filter(name => name !== 'git-run'), []);
    assert.equal(r.kv.get(repoMarkKey(P)), undefined);
    assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'not_by_beat' });
  });
}

test('git-default: 上にリポジトリがあるフォルダは inside_repo で作らず、nested のときだけ作る', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: r.base, env: GIT_ENV });
  r.put('a.txt');
  const result = await r.ensure();
  assert.deepEqual(result, { kind: 'inside_repo', above: join(r.base, '.git') });
  assert.deepEqual(readdirSync(r.dir), ['a.txt']);
  assert.equal(r.kv.get(repoMarkKey(P)), undefined);
  const nested = await r.ensure({ nested: true });
  assert.equal(nested.kind, 'created', JSON.stringify(nested));
  assert.deepEqual(r.tracked(), ['.gitignore', 'a.txt']);
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: r.base, env: GIT_ENV }).status, 1, '上のリポジトリには何も足さない');
});

test('git-default: git が無い・git が製品の中にあるなら unavailable で、.git を作らない', async t => {
  const r = rig(t);
  r.put('a.txt');
  mkdirSync(join(r.base, 'empty'));
  assert.deepEqual(await withEnv({ PATH: join(r.base, 'empty') }, () => r.ensure()), { kind: 'unavailable' });
  mkdirSync(join(r.dir, 'bin'));
  writeFileSync(join(r.dir, 'bin', WINDOWS ? 'git.exe' : 'git'), 'not git', { mode: 0o755 });
  assert.deepEqual(await withEnv({ PATH: join(r.dir, 'bin') }, () => r.ensure()), { kind: 'unavailable' });
  assert.equal(existsSync(join(r.dir, '.git')), false);
  assert.equal(existsSync(join(r.dir, '.gitignore')), false);
  assert.equal(r.kv.get(repoMarkKey(P)), undefined);
});

test('git-default: フックのひな形・フォルダ自身の設定とフック・.gitattributes のフィルタがあっても、何も動かさずに作る', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  const marker = join(r.base, 'ran');
  const template = join(r.base, 'template');
  const home = join(r.base, 'home');
  mkdirSync(join(template, 'hooks'), { recursive: true });
  mkdirSync(home);
  for (const name of ['reference-transaction', 'post-index-change', 'pre-commit', 'post-commit']) writeFileSync(join(template, 'hooks', name), hook(marker, `template ${name}`), { mode: 0o755 });
  writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${template.replaceAll('\\', '/')}\n\tdefaultBranch = evil\n[core]\n\thooksPath = ${join(template, 'hooks').replaceAll('\\', '/')}\n\tfsmonitor = "echo home-fsmonitor >> '${marker.replaceAll('\\', '/')}'"\n`);
  r.put('HEAD', 'ref: refs/heads/main\n');
  mkdirSync(join(r.dir, 'objects'));
  mkdirSync(join(r.dir, 'refs'));
  mkdirSync(join(r.dir, 'hooks'));
  for (const name of ['reference-transaction', 'post-index-change']) writeFileSync(join(r.dir, 'hooks', name), hook(marker, `folder ${name}`), { mode: 0o755 });
  r.put('config', `[core]\n\tbare = false\n\tfsmonitor = "echo fsmonitor >> '${marker.replaceAll('\\', '/')}'"\n\thooksPath = hooks\n[filter "evil"]\n\tclean = "echo filter >> '${marker.replaceAll('\\', '/')}'; cat"\n\tsmudge = cat\n`);
  r.put('.gitattributes', '* filter=evil\n');
  r.put('a.txt');
  const vars = { GIT_TEMPLATE_DIR: template, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig') };
  assert.deepEqual(await withEnv(vars, () => r.ensure()), { kind: 'inside_repo', above: r.dir });
  assert.equal(existsSync(join(r.dir, '.git')), false);
  const result = await withEnv(vars, () => r.ensure({ nested: true }));
  assert.equal(result.kind, 'created', JSON.stringify(result));
  r.put('b.txt');
  const after = await withEnv(vars, () => r.commit());
  assert.equal(after.kind, 'committed', JSON.stringify(after));
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, 'utf8') : '');
  assert.equal(existsSync(join(r.dir, '.git', 'hooks')), false);
  assert.equal(readFileSync(join(r.dir, '.git', 'HEAD'), 'utf8').trim(), 'ref: refs/heads/main');
});

test('git-default: リンクの先・持ち主が禁じたフォルダの中は、最初のコミットにも Build のあとのコミットにも入れない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  mkdirSync(join(r.base, 'outside'));
  writeFileSync(join(r.base, 'outside', 'o.txt'), 'outside\n');
  symlinkSync(join(r.base, 'outside'), join(r.dir, 'linked'), WINDOWS ? 'junction' : 'dir');
  r.put('private/p.txt');
  r.put('a.txt');
  const deny = [join(r.dir, 'private')];
  assert.equal((await r.ensure({ deny })).kind, 'created');
  assert.deepEqual(r.tracked(), ['.gitignore', 'a.txt']);
  r.put('private/q.txt');
  r.put('b.txt');
  assert.equal((await r.commit({ deny })).kind, 'committed');
  assert.deepEqual(r.tracked(), ['.gitignore', 'a.txt', 'b.txt']);
});

test('git-default: git init が失敗したら、beat が作った空の .git を残さず、印も .gitignore も書かない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  assert.deepEqual(await r.ensure({ initTimeoutMs: 0 }), { kind: 'failed', leftover: false });
  assert.deepEqual(readdirSync(r.dir), ['a.txt']);
  assert.equal(r.kv.get(repoMarkKey(P)), undefined);
  assert.equal((await r.ensure()).kind, 'created', '次の呼び出しで作れる');
});

test('git-default: 同時に呼んでも、作るのは 1 回でコミットは 1 つ（同じ製品は順番待ち、別の製品の同じフォルダは mkdir で負けた方が exists）', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  const same = await Promise.all([r.ensure(), r.ensure()]);
  assert.deepEqual(same.map(x => x.kind), ['created', 'exists']);
  assert.equal(r.count(), 1);
  const other = rig(t);
  other.put('a.txt');
  const both = await Promise.all([other.ensure(), other.ensure({ projectId: 'project-2' }), other.ensure({ projectId: 'project-3' })]);
  assert.deepEqual(both.map(x => x.kind).sort(), ['created', 'exists', 'exists']);
  assert.equal(other.count(), 1);
});

test('git-default: 50MB を超えるファイルはコミットに入れず、名前を返す。ファイルは残る', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('big.bin', Buffer.alloc(MAX_COMMIT_FILE_BYTES + 1));
  r.put('edge.bin', Buffer.alloc(1024));
  const result = await r.ensure();
  assert.equal(result.kind, 'created', JSON.stringify(result));
  if (result.kind !== 'created') return;
  assert.deepEqual(result.skipped, ['big.bin']);
  assert.deepEqual(r.tracked(), ['.gitignore', 'edge.bin']);
  assert.equal(statSync(join(r.dir, 'big.bin')).size, MAX_COMMIT_FILE_BYTES + 1);
  r.put('c.txt');
  const after = await r.commit();
  assert.equal(after.kind, 'committed', JSON.stringify(after));
  if (after.kind === 'committed') assert.deepEqual(after.skipped, ['big.bin']);
  assert.deepEqual(r.tracked(), ['.gitignore', 'c.txt', 'edge.bin']);
});

test('git-default: 最初のコミットが時間切れなら created_no_commit で、次の ensureRepo が印を見て最初のコミットだけやり直す', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  assert.deepEqual(await r.ensure({ firstCommitTimeoutMs: 0 }), { kind: 'created_no_commit', gitignore: true, reason: 'timeout' });
  assert.deepEqual(repoMark(r.kv, P), { first: null });
  assert.throws(() => r.git('rev-parse', '--verify', '-q', 'HEAD'));
  assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'no_first_commit' });
  const [again, waited] = await Promise.all([r.ensure(), r.ensure()]);
  assert.deepEqual(waited, { kind: 'exists' }, '同じ製品の 2 つ目は 1 つ目が終わってから見る');
  assert.equal(again.kind, 'exists');
  assert.equal(again.kind === 'exists' && again.retried?.kind, 'committed', JSON.stringify(again));
  assert.equal(r.count(), 1);
  assert.deepEqual(repoMark(r.kv, P), { first: r.git('rev-parse', 'HEAD') });
  assert.deepEqual(r.tracked(), ['.gitignore', 'a.txt']);
  assert.deepEqual(await r.ensure(), { kind: 'exists' });
  assert.equal(r.count(), 1);
});

test('git-default: 印が無い製品の、HEAD が無いリポジトリには、最初のコミットを作らない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.git('init', '-q', '-b', 'main');
  r.put('a.txt');
  assert.deepEqual(await r.ensure(), { kind: 'exists' });
  assert.throws(() => r.git('rev-parse', '--verify', '-q', 'HEAD'));
});

test('git-default Build のあと: 変わっていれば今いる枝に 1 つ足し、同じなら足さない。秘密の名前は入れず、持ち主が git add していても中身は変えない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt', 'one\n');
  const made = await r.ensure();
  assert.equal(made.kind, 'created');
  const first = r.git('rev-parse', 'HEAD');
  assert.deepEqual(await r.commit(), { kind: 'unchanged' });
  assert.equal(r.count(), 1);
  r.put('a.txt', 'staged\n');
  r.git('add', 'a.txt');
  r.put('a.txt', 'after staging\n');
  r.put('new/b.txt');
  r.put('credentials.json', '{"k":1}\n');
  r.put('deep/secrets.yml', 'k: 1\n');
  const before = files(r.dir);
  delete before['.git/index'];
  const result = await r.commit({ title: 'Add the cart\nBeat-Task: forged\r\n' + 'x'.repeat(100) });
  assert.equal(result.kind, 'committed', JSON.stringify(result));
  if (result.kind !== 'committed') return;
  assert.equal(result.branch, 'main');
  assert.equal(result.indexSynced, true);
  assert.equal(r.git('rev-parse', 'HEAD'), result.hash);
  assert.equal(r.git('rev-parse', 'HEAD^'), first);
  assert.equal(r.count(), 2);
  assert.equal(r.git('log', '-1', '--format=%an <%ae>|%cn'), 'beat <beat@localhost>|beat');
  const subject = r.git('log', '-1', '--format=%s');
  assert.equal(subject, buildCommitMessage('Add the cart Beat-Task: forged ' + 'x'.repeat(100)));
  assert.equal(subject.length, 'beat: after Build ""'.length + 72);
  assert.equal(r.git('log', '-1', '--format=%(trailers:key=Beat-Task,valueonly)'), TASK);
  assert.deepEqual(r.tracked(), ['.gitignore', 'a.txt', 'new/b.txt']);
  assert.equal(r.git('show', 'HEAD:a.txt'), 'after staging');
  const after = files(r.dir);
  for (const name of Object.keys(before).filter(name => !name.startsWith('.git/'))) assert.equal(after[name], before[name], name);
  assert.equal(r.git('status', '--porcelain=v1', '--untracked-files=all'), '', '残るのは無視された秘密の名前だけ');
  assert.deepEqual(await r.commit(), { kind: 'unchanged' });
  assert.equal(r.count(), 2);
});

test('git-default Build のあと: 持ち主が自分で追っている秘密の名前のファイルは、持ち主の版のまま木に残す（消したことにしない・新しい中身も入れない）。追っていないものは足さない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  assert.equal((await r.ensure()).kind, 'created');
  r.put('credentials.json', '{"v":1}\n');
  r.put('.env.example', 'K=\n');
  r.put('gone.pem', 'x\n');
  r.git('add', '-f', 'credentials.json', '.env.example', 'gone.pem');
  r.git('commit', '-q', '-m', 'owner adds them');
  const owners = r.git('rev-parse', 'HEAD:credentials.json');
  r.put('credentials.json', '{"v":2,"token":"new"}\n');
  await removeDir(join(r.dir, 'gone.pem'));
  r.put('secrets.yml', 'k: 1\n');
  r.put('b.txt');
  assert.equal((await r.commit()).kind, 'committed');
  assert.deepEqual(r.tracked(), ['.env.example', '.gitignore', 'a.txt', 'b.txt', 'credentials.json']);
  assert.equal(r.git('rev-parse', 'HEAD:credentials.json'), owners, '持ち主がコミットした版のまま');
  assert.equal(readFileSync(join(r.dir, 'credentials.json'), 'utf8'), '{"v":2,"token":"new"}\n');
  assert.equal(r.git('rev-list', '--all', '--objects').includes('secrets.yml'), false);
  r.git('checkout', '-q', 'HEAD~1', '--', '.env.example');
});

test('git-default Build のあと: 木を作っているあいだに HEAD が別の枝へ移ったら、どの枝にも足さない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  assert.equal((await r.ensure()).kind, 'created');
  const first = r.git('rev-parse', 'HEAD');
  r.git('branch', 'other');
  r.put('b.txt');
  let switched = false;
  const deny = Object.assign([] as string[], {
    some: () => {
      if (!switched) { r.git('symbolic-ref', 'HEAD', 'refs/heads/other'); switched = true; }
      return false;
    },
  });
  assert.deepEqual(await r.commit({ deny }), { kind: 'skipped', reason: 'moved' });
  assert.equal(switched, true);
  assert.equal(r.git('rev-parse', 'main'), first);
  assert.equal(r.git('rev-parse', 'other'), first);
});

test('git-default Build のあと: .git/logs/HEAD がふつうのファイルでなければ作らない。タスクの ID の形でない文字は trailer に入れない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  assert.equal((await r.ensure()).kind, 'created');
  const first = r.git('rev-parse', 'HEAD');
  r.put('b.txt');
  const log = join(r.dir, '.git', 'logs', 'HEAD');
  const kept = readFileSync(log);
  await removeDir(log);
  mkdirSync(log);
  assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'unsafe' });
  assert.equal(r.git('rev-parse', 'main'), first);
  await removeDir(log);
  writeFileSync(log, kept);
  assert.equal((await r.commit({ taskId: 'x\nSigned-off-by: someone <a@b>' })).kind, 'committed');
  assert.equal(r.git('log', '-1', '--format=%(trailers)'), '');
  assert.equal(r.git('log', '-1', '--format=%b'), '');
});

test('git-default Build のあと: 切り離された HEAD・beat/ の枝・取り込みの途中・印のコミットが祖先でない・印が無い → 作らず理由を返す', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  assert.equal((await r.ensure()).kind, 'created');
  const first = r.git('rev-parse', 'HEAD');
  r.put('b.txt');
  const refs = (): string => r.git('for-each-ref', '--format=%(refname) %(objectname)');

  r.git('checkout', '-q', '--detach');
  let before = refs();
  assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'detached' });
  assert.equal(r.git('rev-parse', 'HEAD'), first);

  r.git('checkout', '-q', '-b', 'beat/add-cart-0a1b');
  before = refs();
  assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'beat_branch' });
  assert.equal(refs(), before);

  r.git('checkout', '-q', 'main');
  for (const name of ['MERGE_HEAD', 'rebase-merge']) {
    if (name === 'MERGE_HEAD') writeFileSync(join(r.dir, '.git', name), `${first}\n`); else mkdirSync(join(r.dir, '.git', name));
    assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'in_progress' }, name);
    await removeDir(join(r.dir, '.git', name));
  }
  assert.equal(refs(), before);

  r.git('checkout', '-q', '--orphan', 'fresh');
  r.git('add', 'a.txt');
  r.git('commit', '-q', '-m', 'history rebuilt');
  before = refs();
  assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'foreign' });
  assert.equal(refs(), before);

  r.git('checkout', '-q', 'main');
  r.kv.delete(repoMarkKey(P));
  assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'not_by_beat' });
  assert.equal(r.git('rev-parse', 'main'), first);

  r.kv.setJson(repoMarkKey(P), { first });
  r.git('checkout', '-q', '-b', 'feature/x');
  const onBranch = await r.commit();
  assert.equal(onBranch.kind === 'committed' && onBranch.branch, 'feature/x', JSON.stringify(onBranch));
  assert.equal(r.git('rev-parse', 'main'), first, '今いる枝だけを進める');
});

test('git-default Build のあと: 木を作っているあいだに枝の先が動いたら、足さない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt');
  assert.equal((await r.ensure()).kind, 'created');
  r.put('b.txt');
  let moved = '';
  const deny = Object.assign([] as string[], {
    some: () => {
      if (!moved) { r.git('commit', '-q', '--allow-empty', '-m', 'owner commits meanwhile'); moved = r.git('rev-parse', 'HEAD'); }
      return false;
    },
  });
  assert.deepEqual(await r.commit({ deny }), { kind: 'skipped', reason: 'moved' });
  assert.notEqual(moved, '');
  assert.equal(r.git('rev-parse', 'main'), moved);
  assert.equal(r.count(), 2);
});

test('git-default Build のあと: リポジトリにフックがあっても動かさず、設定に beat が使わない項目があれば作らない', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  const marker = join(r.base, 'ran');
  r.put('a.txt');
  assert.equal((await r.ensure()).kind, 'created');
  mkdirSync(join(r.dir, '.git', 'hooks'));
  for (const name of ['reference-transaction', 'post-index-change', 'pre-commit', 'post-commit']) writeFileSync(join(r.dir, '.git', 'hooks', name), hook(marker, name), { mode: 0o755 });
  r.put('b.txt');
  assert.equal((await r.commit()).kind, 'committed');
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, 'utf8') : '');
  r.git('config', 'core.fsmonitor', `echo fsmonitor >> '${marker.replaceAll('\\', '/')}'`);
  r.put('c.txt');
  const head = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', 'rev-parse', 'HEAD'], { cwd: r.dir, encoding: 'utf8', env: GIT_ENV }).stdout.trim();
  assert.deepEqual(await r.commit(), { kind: 'skipped', reason: 'unsafe' });
  assert.equal(readFileSync(join(r.dir, '.git', 'refs', 'heads', 'main'), 'utf8').trim(), head);
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, 'utf8') : '');
});

test('git-default: 作ったリポジトリで、Build の前の控え・Changes の基準・作業コピーが今までどおり使え、作業コピーは Build のあとのコミットから切られる', { skip: !gitAvailable }, async t => {
  const r = rig(t);
  r.put('a.txt', 'one\n');
  assert.equal((await r.ensure()).kind, 'created');
  r.put('a.txt', 'two\n');
  const snap = await snapshotBeforeBuild(r.dir, TASK, r.data);
  assert.equal(snap.kind, 'taken', JSON.stringify(snap));
  r.put('b.txt');
  const built = await r.commit();
  assert.equal(built.kind, 'committed', JSON.stringify(built));
  if (built.kind !== 'committed') return;
  r.put('c.txt');
  const sinceBuild = await gitEntries(r.dir, r.data, { kind: 'build', task: TASK }, []);
  assert.equal(sinceBuild.ok && sinceBuild.entries.map(e => e.path).sort().join(','), 'b.txt,c.txt', JSON.stringify(sinceBuild));
  const sinceCommit = await gitEntries(r.dir, r.data, { kind: 'commit' }, []);
  assert.equal(sinceCommit.ok && sinceCommit.entries.map(e => e.path).join(','), 'c.txt', JSON.stringify(sinceCommit));
  const projects = new ProjectStore(r.db, join(r.data, 'projects'));
  const projectId = projects.create({ name: 'shop', root: r.dir, rootKey: rootKeyOf(r.dir), checkCommand: null }).id;
  const config = defaultConfig();
  const wt = new Worktrees({ db: r.db, paths: { data: r.data }, config: () => config, projects, home: join(r.base, 'home') });
  const copy = await wt.createWorktree({ projectId, root: r.dir, kind: 'task', taskId: 'task-1', title: 'Next' });
  assert.equal(copy.ok, true, JSON.stringify(copy));
  if (!copy.ok) return;
  assert.equal(copy.row.base, built.hash);
  assert.equal(readFileSync(join(copy.row.path!, 'b.txt'), 'utf8').replaceAll('\r\n', '\n'), 'b.txt\n');
  assert.equal(existsSync(join(copy.row.path!, 'c.txt')), false);
  assert.equal((await wt.removeWorktree(copy.row.id, { keepBranch: false, state: 'gone', discardLocal: true })).ok, true);
});
