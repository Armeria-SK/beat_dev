import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { resolvePaths, type AppPaths } from '../src/paths.ts';
import { checkPlaces, moveToTrash, purgeTrash, readFileList, restoreFromTrash, sweepTrash, trashDir, writeFileList } from '../src/projects/trash.ts';
import { resolveConfigPath } from '../src/tools/hooks/scope.ts';
import { buildPolicy } from '../src/tools/policy.ts';
import { tempDir, testConfig } from './helpers.ts';

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = 'product_two';
const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';

function put(path: string, content = 'x'): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const root = tempDir(t);
  const paths: AppPaths = resolvePaths(join(root, 'data'));
  const outside = join(root, 'outside');
  mkdirSync(outside, { recursive: true });
  const places = (id: string) => ({ projects: join(paths.projects, id), mesh: join(paths.backups, 'mesh', id), changes: join(paths.backups, 'changes', id) });
  const fill = (id: string) => {
    const at = places(id);
    put(join(at.projects, 'memory', 'note.md'), `projects of ${id}`);
    put(join(at.mesh, 'plan.md'), `mesh of ${id}`);
    put(join(at.changes, 'b1', 'file'), `changes of ${id}`);
    return at;
  };
  const read = (id: string) => { const at = places(id); return [join(at.projects, 'memory', 'note.md'), join(at.mesh, 'plan.md'), join(at.changes, 'b1', 'file')].map(file => (existsSync(file) ? readFileSync(file, 'utf8') : null)); };
  const whole = (id: string) => [`projects of ${id}`, `mesh of ${id}`, `changes of ${id}`];
  const trash = trashDir(paths.data);
  const inTrash = () => (existsSync(trash) ? readdirSync(trash).sort() : []);
  return { root, paths, outside, places, fill, read, whole, trash, inTrash };
}

test('退避と戻し: 3 つのフォルダを、あるものだけ data/trash へ動かし、元の場所へ元の中身で戻せる。ほかの製品のフォルダは動かない', t => {
  const s = setup(t);
  s.fill(ID);
  s.fill(OTHER);
  const moved = moveToTrash(s.paths, ID);
  assert.ok(moved.ok);
  assert.deepEqual(moved.moved.map(m => m.kind), ['projects', 'mesh', 'changes']);
  assert.deepEqual(s.read(ID), [null, null, null]);
  assert.equal(existsSync(s.places(ID).projects), false);
  assert.equal(s.inTrash().length, 3);
  for (const name of s.inTrash()) assert.match(name, new RegExp(`^${ID}\\.(projects|mesh|changes)\\.[0-9a-f]{8}$`, 'u'));
  assert.equal(new Set(s.inTrash().map(name => name.split('.')[2])).size, 1);
  for (const m of moved.moved) assert.equal(dirname(m.to), s.trash);
  assert.deepEqual(s.read(OTHER), s.whole(OTHER));

  assert.deepEqual(restoreFromTrash(moved.moved), { restored: 3, left: [] });
  assert.deepEqual(s.read(ID), s.whole(ID));
  assert.deepEqual(s.inTrash(), []);

  const only = '22222222-2222-4222-8222-222222222222';
  put(join(s.paths.projects, only, 'a.txt'));
  const one = moveToTrash(s.paths, only);
  assert.ok(one.ok);
  assert.deepEqual(one.moved.map(m => m.kind), ['projects']);
  assert.throws(() => moveToTrash(s.paths, '..'), /bad product id/u);
  assert.throws(() => moveToTrash(s.paths, `${ID}/../${OTHER}`), /bad product id/u);
  assert.deepEqual(s.read(OTHER), s.whole(OTHER));
});

for (const failAt of [2, 3]) {
  test(`${failAt} つ目の rename が失敗したら、済んだ分を元へ戻して files_busy を返す`, t => {
    const s = setup(t);
    s.fill(ID);
    let calls = 0;
    const result = moveToTrash(s.paths, ID, (from, to) => { if (++calls === failAt) throw new Error('EBUSY'); renameSync(from, to); });
    assert.deepEqual(result, { ok: false, reason: 'files_busy' });
    assert.equal(calls, failAt);
    assert.deepEqual(s.read(ID), s.whole(ID));
    assert.deepEqual(s.inTrash(), []);
  });
}

test('リンクの先は消さない: 製品のフォルダの中のリンク・ジャンクションも、製品のフォルダ自体がジャンクションでも、消えるのはリンクだけ', async t => {
  const s = setup(t);
  const at = s.fill(ID);
  const marker = put(join(s.outside, 'owner', 'marker.txt'), 'owner file');
  symlinkSync(join(s.outside, 'owner'), join(at.projects, 'linked-folder'), DIR_LINK);
  try { symlinkSync(marker, join(at.projects, 'linked-file'), 'file'); } catch { /* ファイルのリンクは、権限が無いと作れない（Windows） */ }
  const moved = moveToTrash(s.paths, ID);
  assert.ok(moved.ok);
  assert.deepEqual(await purgeTrash(s.paths, moved.moved, []), { left: [], refused: 0 });
  assert.deepEqual(s.inTrash(), []);
  assert.equal(readFileSync(marker, 'utf8'), 'owner file');

  const linked = '33333333-3333-4333-8333-333333333333';
  mkdirSync(s.paths.projects, { recursive: true });
  symlinkSync(join(s.outside, 'owner'), join(s.paths.projects, linked), DIR_LINK);
  const second = moveToTrash(s.paths, linked);
  assert.ok(second.ok);
  assert.equal(existsSync(join(s.paths.projects, linked)), false, 'リンクそのものが動く');
  assert.equal(readFileSync(marker, 'utf8'), 'owner file');
  assert.deepEqual(await purgeTrash(s.paths, second.moved, []), { left: [], refused: 0 });
  assert.deepEqual(s.inTrash(), []);
  assert.equal(readFileSync(marker, 'utf8'), 'owner file');
});

test('置き場がリンク・ジャンクション・フォルダでないものなら unsafe_place で、何も動かない', async t => {
  for (const place of ['trash', 'projects', 'backups', 'mesh', 'changes'] as const) {
    const s = setup(t);
    const target = { trash: s.trash, projects: s.paths.projects, backups: s.paths.backups, mesh: join(s.paths.backups, 'mesh'), changes: join(s.paths.backups, 'changes') }[place];
    assert.deepEqual(checkPlaces(s.paths), { ok: true }, 'まだ無い置き場は問題にしない');
    const elsewhere = join(s.outside, place);
    mkdirSync(elsewhere, { recursive: true });
    if (place === 'trash') s.fill(ID);
    if (place === 'mesh' || place === 'changes') put(join(s.paths.projects, ID, 'memory', 'note.md'), `projects of ${ID}`);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(elsewhere, target, DIR_LINK);
    if (place === 'backups' || place === 'projects') put(join(elsewhere, ID, 'kept.txt'));
    const before = s.read(ID);
    assert.deepEqual(checkPlaces(s.paths), { ok: false, reason: 'unsafe_place' }, place);
    assert.deepEqual(moveToTrash(s.paths, ID), { ok: false, reason: 'unsafe_place' }, place);
    assert.deepEqual(s.read(ID), before, place);
    assert.throws(() => writeFileList(s.paths, ID, []), /unsafe place/u, place);
    const logs: string[] = [];
    assert.deepEqual(await sweepTrash(s.paths, { productExists: () => false, log: line => logs.push(line) }), { restored: [], removed: [], left: [] }, place);
    assert.deepEqual(readdirSync(elsewhere).filter(name => name !== ID), [], place);
    assert.equal(existsSync(join(elsewhere, ID, 'kept.txt')), place === 'backups' || place === 'projects', place);
  }
  const s = setup(t);
  s.fill(ID);
  put(s.trash, 'a file where the trash folder should be');
  assert.deepEqual(moveToTrash(s.paths, ID), { ok: false, reason: 'unsafe_place' });
  assert.deepEqual(s.read(ID), s.whole(ID));
});

test('起動時の片づけ: 製品の行があれば元の場所へ元の中身で戻し、一覧は消すだけ（一覧のファイルは消さない）', async t => {
  const s = setup(t);
  s.fill(ID);
  const output = put(join(s.paths.data, 'tool_outputs', 'shell-1.txt'));
  const moved = moveToTrash(s.paths, ID);
  assert.ok(moved.ok);
  const list = writeFileList(s.paths, ID, [output]);
  assert.match(list.slice(s.trash.length + 1), new RegExp(`^${ID}\\.files\\.[0-9a-f]{8}\\.json$`, 'u'));
  assert.deepEqual(readFileList(list), [output]);
  const logs: string[] = [];

  const swept = await sweepTrash(s.paths, { productExists: id => id === ID, log: line => logs.push(line) });

  assert.deepEqual(s.read(ID), s.whole(ID));
  assert.deepEqual(s.inTrash(), []);
  assert.equal(existsSync(output), true);
  assert.equal(swept.restored.length, 3);
  assert.deepEqual(swept.left, []);
  assert.equal(logs.length, 1);
  assert.equal(logs.join('\n').includes(ID), false);
});

test('起動時の片づけ: 製品の行が無ければ、ゴミ箱のフォルダと、一覧のファイル（tool_outputs・uploads の直下だけ）を消す', async t => {
  const s = setup(t);
  s.fill(ID);
  s.fill(OTHER);
  const output = put(join(s.paths.data, 'tool_outputs', 'shell-1.txt'));
  const upload = put(join(s.paths.uploads, 'upload-1'));
  const keptOutput = put(join(s.paths.data, 'tool_outputs', 'shell-other.txt'));
  const config = put(join(s.paths.data, 'config.json'), '{}');
  const moved = moveToTrash(s.paths, ID);
  assert.ok(moved.ok);
  writeFileList(s.paths, ID, [output, upload, config, join(s.paths.projects, OTHER, 'memory', 'note.md')]);

  const swept = await sweepTrash(s.paths, { productExists: id => id === OTHER, log: () => undefined });

  assert.deepEqual(s.inTrash(), []);
  assert.deepEqual(swept.left, []);
  assert.equal(swept.removed.length, 4);
  assert.deepEqual([output, upload, keptOutput, config].map(file => existsSync(file)), [false, false, true, true]);
  assert.deepEqual(s.read(ID), [null, null, null]);
  assert.deepEqual(s.read(OTHER), s.whole(OTHER));
});

test('起動時の片づけ: 戻し先に既に何かあれば上書きしない。形の合わない名前・リンクには触らない', async t => {
  const s = setup(t);
  s.fill(ID);
  const moved = moveToTrash(s.paths, ID);
  assert.ok(moved.ok);
  put(join(s.places(ID).projects, 'memory', 'note.md'), 'made after the move');
  const marker = put(join(s.outside, 'owner', 'marker.txt'), 'owner file');
  const odd = ['random', `${ID}.projects.XYZ`, `${ID}.other.0123abcd`, 'abc.projects.0123abcd', `${ID}.projects.0123abcd.bak`, `${ID}.files.0123abcd.txt`];
  for (const name of odd) put(join(s.trash, name, 'inside.txt'));
  const linkName = `${OTHER}.projects.0123abcd`;
  symlinkSync(join(s.outside, 'owner'), join(s.trash, linkName), DIR_LINK);
  const wrongKind = `${OTHER}.files.0123abcd.json`;
  mkdirSync(join(s.trash, wrongKind));
  const logs: string[] = [];

  const swept = await sweepTrash(s.paths, { productExists: id => id === ID, log: line => logs.push(line) });

  const projectsEntry = moved.moved.find(m => m.kind === 'projects')!.to;
  assert.equal(readFileSync(join(s.places(ID).projects, 'memory', 'note.md'), 'utf8'), 'made after the move');
  assert.equal(readFileSync(join(projectsEntry, 'memory', 'note.md'), 'utf8'), `projects of ${ID}`, '上書きせず、ゴミ箱にも残す');
  assert.deepEqual(s.read(ID).slice(1), s.whole(ID).slice(1), 'ほかの 2 つは戻る');
  assert.deepEqual(s.inTrash(), [...odd, linkName, wrongKind, projectsEntry.slice(s.trash.length + 1)].sort());
  for (const name of odd) assert.equal(existsSync(join(s.trash, name, 'inside.txt')), true, name);
  assert.equal(readFileSync(marker, 'utf8'), 'owner file');
  assert.deepEqual([...swept.left].sort(), [projectsEntry, join(s.trash, linkName), join(s.trash, wrongKind)].sort());
  assert.equal(logs.length, 2);
});

test('一覧のファイル: tool_outputs・uploads の直下の普通のファイルだけ消す。外・下のフォルダ・ジャンクション越し・フォルダは消さない', async t => {
  const s = setup(t);
  const outputs = join(s.paths.data, 'tool_outputs');
  const output = put(join(outputs, 'shell-1.txt'));
  const upload = put(join(s.paths.uploads, 'upload-1'));
  const nested = put(join(outputs, 'sub', 'deep.txt'));
  const folder = join(outputs, 'folder-entry');
  mkdirSync(folder);
  const workspace = put(join(s.paths.workspace, 'SOUL.md'));
  const database = put(s.paths.database);
  const ownerFile = put(join(s.outside, 'owner', 'marker.txt'), 'owner file');
  symlinkSync(join(s.outside, 'owner'), join(outputs, 'link'), DIR_LINK);
  const kept = [nested, folder, workspace, database, ownerFile];
  const list = writeFileList(s.paths, ID, []);
  const files = [output, upload, nested, folder, workspace, database, ownerFile, join(outputs, 'link', 'marker.txt'), join(outputs, '..', 'workspace', 'SOUL.md'), join(outputs, '..', 'beat.db'),
    `${join(s.paths.workspace, 'SOUL.md')}.`, join(outputs, 'missing.txt'), outputs, s.paths.uploads, s.paths.data, ''];

  assert.deepEqual(await purgeTrash(s.paths, [], files, list), { left: [], refused: files.length - 3 }, '消したのは 2 つ、もう無かったのが 1 つ。残りは断った数として返る');

  assert.deepEqual([output, upload].map(file => existsSync(file)), [false, false]);
  assert.deepEqual(kept.map(file => existsSync(file)), kept.map(() => true));
  assert.equal(existsSync(join(outputs, 'link')), true);
  assert.equal(existsSync(list), false);
  assert.deepEqual(s.inTrash(), []);
});

test('AI の道具の禁止パスに data/trash がある', t => {
  const paths = resolvePaths(tempDir(t));
  const policy = buildPolicy(testConfig(), paths);
  assert.ok(policy.deny.includes(resolveConfigPath(trashDir(paths.data), paths.data)));
  assert.equal(trashDir(paths.data), join(paths.data, 'trash'));
});
