// TEMPORARY: removed before this branch is done
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'diag-'));
const slash = p => p.split('\\').join('/');
const execPath = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
const realGit = join(execPath, '..', '..', 'bin', 'git.exe');
console.log('root', root, 'realGit', realGit, existsSync(realGit), 'path keys', Object.keys(process.env).filter(k => k.toUpperCase() === 'PATH'));
const home = join(root, 'home'), repo = join(root, 'repo'), fakeBin = join(root, 'bin'), marker = join(root, 'm-gpg');
for (const d of [home, repo, fakeBin]) mkdirSync(d);
writeFileSync(join(fakeBin, 'gpg'), `#!/bin/sh\necho ran > "${slash(marker)}"\nexit 1\n`, { mode: 0o755 });
writeFileSync(join(root, 'empty-global'), '');
const baseEnv = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-global'), GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e', PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}` };
const git = (args, env, input) => spawnSync(realGit, args, { cwd: repo, env, encoding: 'utf8', ...(input === undefined ? {} : { input }) });
git(['init', '-q'], baseEnv);
const tree = git(['write-tree'], baseEnv).stdout.trim();
const raw = `tree ${tree}\nauthor t <t@e> 1 +0000\ncommitter t <t@e> 1 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\nsigned\n`;
const commit = git(['hash-object', '-t', 'commit', '-w', '--stdin'], baseEnv, raw).stdout.trim();
git(['update-ref', 'HEAD', commit], baseEnv);
git(['config', 'log.showSignature', 'true'], baseEnv);
const variants = {
  'as the test': baseEnv,
  'USERPROFILE and HOME real': { ...baseEnv, HOME: process.env.HOME ?? '', USERPROFILE: process.env.USERPROFILE },
  'system config on': Object.fromEntries(Object.entries(baseEnv).filter(([k]) => k !== 'GIT_CONFIG_NOSYSTEM')),
};
for (const [name, env] of Object.entries(variants)) {
  rmSync(marker, { force: true });
  const r = git(['log', '-1'], { ...env, GIT_TRACE: '1' });
  console.log(`--- ${name}: status ${r.status}\n${(r.stderr + r.stdout).split('\n').slice(0, 25).join('\n')}\nMARKER ${existsSync(marker)}`);
}
const direct = spawnSync(realGit, ['-c', 'alias.x=!gpg --version', 'x'], { cwd: repo, env: baseEnv, encoding: 'utf8' });
console.log('--- alias !gpg --version:', (direct.stdout + direct.stderr).split('\n').slice(0, 3).join(' | '), 'MARKER', existsSync(marker));
for (const name of ['sh', 'gpg']) console.log('where', name, spawnSync('where.exe', [name], { env: baseEnv, encoding: 'utf8' }).stdout.trim().split(/\r?\n/).join(' | '));
