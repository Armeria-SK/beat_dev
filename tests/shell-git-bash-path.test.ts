import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { findExecutable, preferGitUsrBin, scrubEnv } from '../src/tools/shell/runner.ts';
import { tempDir } from './helpers.ts';

const WINDOWS = process.platform === 'win32';
const skip = !WINDOWS && 'Windows only';

function fakeLayout(root: string): { git: string; system32: string; usrBin: string } {
  const git = join(root, 'Git');
  const system32 = join(root, 'system32');
  const usrBin = join(git, 'usr', 'bin');
  for (const dir of [join(git, 'cmd'), join(git, 'mingw64', 'bin'), usrBin, system32]) mkdirSync(dir, { recursive: true });
  for (const file of [join(git, 'cmd', 'git.exe'), join(git, 'mingw64', 'bin', 'git.exe'), join(usrBin, 'bash.exe'), join(usrBin, 'grep.exe'), join(system32, 'bash.exe')]) writeFileSync(file, '');
  return { git, system32, usrBin };
}

test('preferGitUsrBin: Git usr\\bin goes first, so bash is Git Bash and not the WSL launcher', { skip }, t => {
  const { git, system32, usrBin } = fakeLayout(tempDir(t));
  const path = preferGitUsrBin([system32, join(git, 'cmd')].join(';'));
  assert.equal(path, [usrBin, system32, join(git, 'cmd')].join(';'));
  const env = { PATH: path, PATHEXT: '.EXE' };
  assert.equal(findExecutable('bash', env, system32, { windows: true }), join(usrBin, 'bash.exe'));
  assert.equal(findExecutable('grep', env, system32, { windows: true }), join(usrBin, 'grep.exe'));
  assert.equal(findExecutable('git', env, system32, { windows: true }), join(git, 'cmd', 'git.exe'));
});

test('preferGitUsrBin: finds Git from mingw64\\bin and moves an existing usr\\bin entry to the front', { skip }, t => {
  const { git, system32, usrBin } = fakeLayout(tempDir(t));
  assert.equal(preferGitUsrBin([system32, join(git, 'mingw64', 'bin'), `${usrBin}\\`].join(';')), [usrBin, system32, join(git, 'mingw64', 'bin')].join(';'));
});

test('preferGitUsrBin: no Git Bash (no git, or git without usr\\bin\\bash.exe) leaves PATH as it was', { skip }, t => {
  const root = tempDir(t);
  const { system32 } = fakeLayout(root);
  const lone = join(root, 'other', 'bin');
  mkdirSync(lone, { recursive: true });
  writeFileSync(join(lone, 'git.exe'), '');
  assert.equal(preferGitUsrBin(system32), system32);
  assert.equal(preferGitUsrBin([system32, lone].join(';')), [system32, lone].join(';'));
  assert.equal(preferGitUsrBin('C:\\a;C:\\b', false), 'C:\\a;C:\\b');
});

test('scrubEnv: the child PATH puts Git usr\\bin first', { skip }, t => {
  const { git, system32, usrBin } = fakeLayout(tempDir(t));
  assert.equal(scrubEnv([], { PATH: [system32, join(git, 'cmd')].join(';') }).PATH, [usrBin, system32, join(git, 'cmd')].join(';'));
});
