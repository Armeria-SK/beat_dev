import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { findExecutable, preferGitBash, resolveShell, scrubEnv } from '../src/tools/shell/runner.ts';
import { tempDir } from './helpers.ts';

const skip = process.platform !== 'win32' && 'Windows only';

function fakeLayout(root: string): { git: string; system32: string; bin: string } {
  const git = join(root, 'Git');
  const system32 = join(root, 'system32');
  const bin = join(git, 'bin');
  const files = [join(git, 'cmd', 'git.exe'), join(git, 'mingw64', 'bin', 'git.exe'), join(bin, 'bash.exe'), join(bin, 'sh.exe'), join(bin, 'git.exe'),
    join(git, 'usr', 'bin', 'bash.exe'), join(git, 'usr', 'bin', 'grep.exe'), join(system32, 'bash.exe'), join(system32, 'tar.exe')];
  for (const file of files) { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, ''); }
  return { git, system32, bin };
}

test('preferGitBash: <Git>\\bin goes first, so bash is Git Bash and not the WSL launcher; no usr\\bin tools are added', { skip }, t => {
  const { git, system32, bin } = fakeLayout(tempDir(t));
  const path = preferGitBash([system32, join(git, 'cmd')].join(';'));
  assert.equal(path, [bin, system32, join(git, 'cmd')].join(';'));
  const env = { PATH: path, PATHEXT: '.EXE' };
  assert.equal(findExecutable('bash', env, system32, { windows: true }), join(bin, 'bash.exe'));
  assert.equal(findExecutable('sh', env, system32, { windows: true }), join(bin, 'sh.exe'));
  assert.equal(findExecutable('tar', env, system32, { windows: true }), join(system32, 'tar.exe'));
  assert.equal(findExecutable('grep', env, system32, { windows: true }), undefined);
});

test('preferGitBash: finds Git from mingw64\\bin or bin, and moves an existing <Git>\\bin entry to the front', { skip }, t => {
  const { git, system32, bin } = fakeLayout(tempDir(t));
  assert.equal(preferGitBash([system32, join(git, 'mingw64', 'bin'), `${bin}\\`].join(';')), [bin, system32, join(git, 'mingw64', 'bin')].join(';'));
  assert.equal(preferGitBash([system32, bin].join(';')), [bin, system32].join(';'));
});

test('preferGitBash: goes just before the first other bash, so a git placed earlier on PATH stays first; appended when no other bash; unchanged when Git bash is already first', { skip }, t => {
  const root = tempDir(t);
  const { git, system32, bin } = fakeLayout(root);
  const shim = join(root, 'shim');
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, 'git.cmd'), '');
  const path = preferGitBash([shim, system32, join(git, 'cmd')].join(';'));
  assert.equal(path, [shim, bin, system32, join(git, 'cmd')].join(';'));
  assert.equal(findExecutable('git', { PATH: path, PATHEXT: '.EXE;.CMD' }, system32, { windows: true }), join(shim, 'git.cmd'));
  assert.equal(preferGitBash(join(git, 'cmd')), [join(git, 'cmd'), bin].join(';'));
  const usrFirst = [join(git, 'usr', 'bin'), system32, join(git, 'cmd')].join(';');
  assert.equal(preferGitBash(usrFirst), usrFirst);
});

test('preferGitBash: leaves PATH as it was without a Git for Windows layout, or off Windows', { skip }, t => {
  const root = tempDir(t);
  const { git, system32 } = fakeLayout(root);
  const before = [system32, join(git, 'cmd')].join(';');
  assert.equal(preferGitBash(before, false), before, 'off Windows');
  assert.equal(preferGitBash(system32), system32, 'no git');
  const stray = join(root, 'stray', 'tools');
  for (const file of [join(stray, 'git.exe'), join(root, 'stray', 'bin', 'bash.exe'), join(root, 'stray', 'usr', 'bin', 'bash.exe')]) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '');
  }
  assert.equal(preferGitBash([system32, stray].join(';')), [system32, stray].join(';'), 'git.exe not in cmd / bin / mingw64\\bin');
  const noUsr = join(root, 'NoUsr');
  mkdirSync(join(noUsr, 'cmd'), { recursive: true });
  mkdirSync(join(noUsr, 'bin'), { recursive: true });
  writeFileSync(join(noUsr, 'cmd', 'git.exe'), '');
  writeFileSync(join(noUsr, 'bin', 'bash.exe'), '');
  assert.equal(preferGitBash([system32, join(noUsr, 'cmd')].join(';')), [system32, join(noUsr, 'cmd')].join(';'), 'no usr\\bin\\bash.exe');
});

test('scrubEnv: the child PATH puts <Git>\\bin first', { skip }, t => {
  const { git, system32, bin } = fakeLayout(tempDir(t));
  assert.equal(scrubEnv([], { PATH: [system32, join(git, 'cmd')].join(';') }).PATH, [bin, system32, join(git, 'cmd')].join(';'));
});

test('resolveShell: Settings bash / sh take Git Bash by the child PATH, not the WSL launcher found first on beat\'s own PATH', { skip }, t => {
  const { git, system32, bin } = fakeLayout(tempDir(t));
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  process.env.PATH = [system32, join(git, 'cmd')].join(';');
  assert.equal(resolveShell('bash').file, join(bin, 'bash.exe'));
  assert.equal(resolveShell('sh').file, join(bin, 'sh.exe'));
});
