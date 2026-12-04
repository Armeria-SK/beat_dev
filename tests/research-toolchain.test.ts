import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkToolchain, VERSION_TIMEOUT_MS, type VersionRunner } from '../src/research/toolchain.ts';
import { tempDir } from './helpers.ts';

const BS = String.fromCharCode(92);

const spy = () => {
  const calls: Array<{ file: string; args: readonly string[]; options: unknown }> = [];
  const run: VersionRunner = async (file, args, options) => { calls.push({ file, args, options }); return 'tool 1.2.3\nmore'; };
  return { calls, run };
};

test('PC の道具の確かめ: 入っていない道具は 3 秒以内に missing を返し、何も動かさない', async t => {
  const empty = tempDir(t);
  const { calls, run } = spy();
  const started = Date.now();
  const [go, cargo] = await checkToolchain(['go', 'cargo'], { platform: 'win32', env: { PATH: empty, PATHEXT: '.EXE' }, run });
  assert.ok(Date.now() - started < VERSION_TIMEOUT_MS);
  assert.deepEqual([go!.state, cargo!.state, go!.path], ['missing', 'missing', null]);
  assert.equal(calls.length, 0);
});

test('PC の道具の確かめ: WindowsApps の別名（Store の python）は、動かしても Python の版が出なければ alias とする（本物かの判定は次の試験）', async t => {
  const root = tempDir(t);
  const apps = join(root, 'Microsoft', 'WindowsApps');
  mkdirSync(apps, { recursive: true });
  writeFileSync(join(apps, 'python.exe'), '');
  const { calls, run } = spy();
  const [python] = await checkToolchain(['python'], { platform: 'win32', env: { Path: apps, PATHEXT: '.COM;.EXE' }, run });
  assert.equal(python!.state, 'alias');
  assert.equal(python!.path, join(apps, 'python.exe'));
  assert.equal(calls.length, 1);
});

test('PC の道具の確かめ: WindowsApps の python は --version を動かし、Python の版が返れば本物の Store 版として installed、動かない・版が出ない（本物でない別名）なら alias。python 以外の別名は動かさない', async t => {
  const dir = tempDir(t);
  const apps = join(dir, 'Microsoft', 'WindowsApps');
  mkdirSync(apps, { recursive: true });
  for (const name of ['python', 'ruby']) writeFileSync(join(apps, `${name}.exe`), '');
  const env = { Path: apps, PATHEXT: '.EXE' };
  const calls: string[] = [];
  const real: VersionRunner = async file => { calls.push(file); return 'Python 3.12.1'; };
  const [python, ruby] = await checkToolchain(['python', 'ruby'], { platform: 'win32', env, run: real });
  assert.deepEqual([python!.state, python!.version, ruby!.state], ['installed', 'Python 3.12.1', 'alias']);
  assert.deepEqual(calls, [join(apps, 'python.exe')]);
  const stub: VersionRunner = async () => { throw Object.assign(new Error('Python was not found'), { code: 49 }); };
  assert.equal((await checkToolchain(['python'], { platform: 'win32', env, run: stub }))[0]!.state, 'alias');
  const noise: VersionRunner = async () => 'Python was not found; run without arguments to install from the Microsoft Store';
  assert.equal((await checkToolchain(['python'], { platform: 'win32', env, run: noise }))[0]!.state, 'alias');
});

test('PC の道具の確かめ: 見つけた .exe は シェルなし・3 秒・--version で動かし、最初の行を版にする。.cmd は動かさず found', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'go.exe'), '');
  writeFileSync(join(dir, 'ruby.exe'), '');
  writeFileSync(join(dir, 'npm.cmd'), '@echo off');
  const { calls, run } = spy();
  const [go, ruby, npm] = await checkToolchain(['go', 'ruby', 'npm'], { platform: 'win32', env: { PATH: `relative;${dir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:/Users/me', GOTOOLCHAIN: 'auto' }, run });
  assert.deepEqual([go!.state, go!.version, ruby!.state], ['installed', 'tool 1.2.3', 'installed']);
  assert.deepEqual([npm!.state, npm!.version], ['found', null]);
  assert.deepEqual(calls, [
    { file: join(dir, 'go.exe'), args: ['version'], options: { timeout: VERSION_TIMEOUT_MS, shell: false, windowsHide: true, cwd: homedir(), env: { PATH: `relative;${dir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:/Users/me', GOTOOLCHAIN: 'local' } } },
    { file: join(dir, 'ruby.exe'), args: ['--version'], options: { timeout: VERSION_TIMEOUT_MS, shell: false, windowsHide: true, cwd: homedir(), env: { PATH: `relative;${dir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD', USERPROFILE: 'C:/Users/me', GOTOOLCHAIN: 'local' } } },
  ]);
  assert.equal(VERSION_TIMEOUT_MS, 3000);
});

test('PC の道具の確かめ: 決まった形でない名前（パスの区切りなど）は探さない', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'go.exe'), '');
  const { calls, run } = spy();
  const [bad] = await checkToolchain(['..\\go'], { platform: 'win32', env: { PATH: join(dir, 'sub'), PATHEXT: '.EXE' }, run });
  assert.equal(bad!.state, 'missing');
  assert.equal(calls.length, 0);
});

test('PC の道具の確かめ: 本物の node を execFile で動かすと版が取れる', async () => {
  const [node] = await checkToolchain(['node'], { env: { PATH: dirname(process.execPath), PATHEXT: '.EXE' } });
  assert.equal(node!.state, 'installed');
  assert.equal(node!.version, process.version);
});

test('PC の道具の確かめ: 今のフォルダも相対のフォルダも探さない（PATH が . や sub でも、そこにある go.exe は missing）', async t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'go.exe'), '');
  writeFileSync(join(dir, 'sub', 'go.exe'), '');
  const before = process.cwd();
  const { calls, run } = spy();
  process.chdir(dir);
  try {
    const [go] = await checkToolchain(['go'], { platform: 'win32', env: { PATH: '.;sub;..', PATHEXT: '.EXE' }, run, readlink: () => null });
    assert.deepEqual([go!.state, go!.path], ['missing', null]);
  } finally { process.chdir(before); }
  assert.equal(calls.length, 0);
});

test('PC の道具の確かめ: リンクの先が WindowsApps の下なら（8.3 の名前などでパスに出なくても）alias とし（python は版を確かめに動かすが、版が出なければ alias のまま）、ほかの先のリンクは動かす', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'python.exe'), '');
  writeFileSync(join(dir, 'ruby.exe'), '');
  const { calls, run } = spy();
  const targets: Record<string, string> = {
    [join(dir, 'python.exe')]: 'C:/Program Files/WindowsApps/Microsoft.DesktopAppInstaller_1.0_x64__8wekyb3d8bbwe/AppInstallerPythonRedirector.exe',
    [join(dir, 'ruby.exe')]: 'C:/Ruby/bin/ruby.exe',
  };
  const [python, ruby] = await checkToolchain(['python', 'ruby'], { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE' }, run, readlink: file => targets[file] ?? null });
  assert.deepEqual([python!.state, ruby!.state], ['alias', 'installed']);
  assert.deepEqual(calls.map(c => c.file), [join(dir, 'python.exe'), join(dir, 'ruby.exe')]);
});

test('PC の道具の確かめ: リンクを 8 段までたどり（相対の先はリンクのフォルダから）、先が WindowsApps なら alias。くり返し・上限を超えるリンクも alias（python 以外は動かさない）', async t => {
  const dir = tempDir(t);
  for (const name of ['python', 'ruby', 'php', 'deno', 'bun']) writeFileSync(join(dir, `${name}.exe`), '');
  const apps = ['C:', 'Program Files', 'WindowsApps', 'Microsoft.DesktopAppInstaller_1.0_x64__8wekyb3d8bbwe', 'AppInstallerPythonRedirector.exe'].join(BS);
  const hop = (n: number) => join(dir, 'hops', `h${n}.exe`);
  const links = new Map<string, string>([
    [join(dir, 'python.exe'), ['hops', 'h1.exe'].join(BS)],
    [hop(1), ['..', 'hops', 'h2.exe'].join(BS)],
    [hop(2), apps],
    [join(dir, 'ruby.exe'), join(dir, 'loop-a.exe')],
    [join(dir, 'loop-a.exe'), join(dir, 'LOOP-B.exe')],
    [join(dir, 'loop-b.exe'), join(dir, 'loop-a.exe')],
    [join(dir, 'php.exe'), join(dir, 'deep', 'd1.exe')],
    ...Array.from({ length: 9 }, (_, i) => [join(dir, 'deep', `d${i + 1}.exe`), join(dir, 'deep', `d${i + 2}.exe`)] as [string, string]),
    [join(dir, 'deno.exe'), join(dir, 'chain', 'c1.exe')],
    ...Array.from({ length: 7 }, (_, i) => [join(dir, 'chain', `c${i + 1}.exe`), join(dir, 'chain', `c${i + 2}.exe`)] as [string, string]),
  ]);
  let loopReads = 0;
  const lower = new Map([...links].map(([k, v]) => [k.toLowerCase(), v]));
  const { calls, run } = spy();
  const result = await checkToolchain(['python', 'ruby', 'php', 'deno', 'bun'], { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE' }, run, readlink: file => { if (/loop-/iu.test(file)) loopReads++; return lower.get(file.toLowerCase()) ?? null; } });
  assert.deepEqual(result.map(r => [r.name, r.state]), [['python', 'alias'], ['ruby', 'alias'], ['php', 'alias'], ['deno', 'installed'], ['bun', 'installed']]);
  assert.deepEqual(calls.map(c => c.file), [join(dir, 'python.exe'), join(dir, 'deno.exe'), join(dir, 'bun.exe')]);
  assert.ok(loopReads <= 2, `the loop is read ${loopReads} times`);
});

test('PC の道具の確かめ: 動かす前に本当のパス（realpath）を見て、WindowsApps の下か、見られないときは alias とする（python 以外は動かさない）', async t => {
  const dir = tempDir(t);
  for (const name of ['python', 'ruby', 'php', 'go']) writeFileSync(join(dir, `${name}.exe`), '');
  const apps = ['C:', 'Program Files', 'WindowsApps', 'Pkg_1.0_x64__abc', 'python.exe'].join(BS);
  const { calls, run } = spy();
  const realpath = (file: string): string => {
    if (file.endsWith('python.exe') || file.endsWith('php.exe')) return apps;
    if (file.endsWith('ruby.exe')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return file;
  };
  const result = await checkToolchain(['python', 'ruby', 'php', 'go'], { platform: 'win32', env: { PATH: dir, PATHEXT: '.EXE' }, run, readlink: () => null, realpath });
  assert.deepEqual(result.map(r => [r.name, r.state]), [['python', 'alias'], ['ruby', 'alias'], ['php', 'alias'], ['go', 'installed']]);
  assert.deepEqual(calls.map(c => c.file), [join(dir, 'python.exe'), join(dir, 'go.exe')]);
});
