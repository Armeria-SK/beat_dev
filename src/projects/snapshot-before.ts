import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { buildText } from '../shared/messages/build.ts';
import type { Task } from '../tasks/store.ts';
import { inspectRepo } from '../tools/hooks/git-repo.ts';
import { isInside, isSecretPath } from '../tools/hooks/scope.ts';
import { gitSupportsConfigOverride, prepareGitRun } from '../tools/shell/git-env.ts';
import { findExecutable, killTree, scrubEnv } from '../tools/shell/runner.ts';

export const SNAPSHOT_REF = 'refs/beat/snapshots/';
export const SNAPSHOT_EVENT = 'snapshot';
export const SNAPSHOT_TIMEOUT_MS = 30_000;
const TASK_ID = /^[0-9a-f-]{36}$/u;
const LINKED_GIT_FILES = ['commondir', 'gitdir'];
const WRITTEN_GIT_DIRS = ['objects', 'logs', 'reftable'];
const LISTED_GIT_DIRS = ['objects', 'reftable'];
const CHUNK = 500;

export type SnapshotResult =
  | { kind: 'taken'; hash: string; ref: string; root: string; archive: string }
  | { kind: 'not_git' }
  | { kind: 'unavailable' }
  | { kind: 'timeout' }
  | { kind: 'failed' };

export function needsSnapshot(db: DatabaseSync, task: Task): boolean {
  if (!task.project_id || task.acceptance_items === null || task.spawned_by !== null || task.parent_id !== null) return false;
  return !db.prepare('SELECT 1 FROM task_events WHERE task_id = ? AND kind = ? LIMIT 1').get(task.id, SNAPSHOT_EVENT);
}

const shown = (path: string): string => (process.platform === 'win32' ? path.replaceAll('\\', '/') : path);

export function snapshotLine(result: SnapshotResult): string {
  switch (result.kind) {
    case 'taken': return buildText('en', 'snapshot_taken', { hash: result.hash, ref: result.ref, root: shown(result.root), archive: shown(result.archive) });
    case 'not_git': return buildText('en', 'snapshot_not_git');
    case 'unavailable': return buildText('en', 'snapshot_unavailable');
    case 'timeout': return buildText('en', 'snapshot_timeout', { seconds: SNAPSHOT_TIMEOUT_MS / 1000 });
    case 'failed': return buildText('en', 'snapshot_failed');
  }
}

const dropIndex = (dir: string): void => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { return; }
};

const lstatOf = (path: string): Stats | undefined | null => {
  try { return lstatSync(path, { throwIfNoEntry: false }); } catch { return null; }
};

const plainDir = (path: string): boolean => {
  const st = lstatOf(path);
  return st === undefined || (st !== null && st.isDirectory() && !st.isSymbolicLink());
};

export function gitDirSafe(gitDir: string, ref: string, freshLog: boolean): boolean {
  const leaf = ref.split('/').filter(Boolean);
  const folders = leaf.slice(0, -1).map((_, i) => leaf.slice(0, i + 1).join('/'));
  if (LINKED_GIT_FILES.some(name => lstatOf(join(gitDir, name)) !== undefined)) return false;
  if (![...WRITTEN_GIT_DIRS, ...folders, ...folders.map(name => `logs/${name}`)].every(name => plainDir(join(gitDir, name)))) return false;
  for (const name of LISTED_GIT_DIRS) {
    let entries: string[] = [];
    try { entries = readdirSync(join(gitDir, name)); } catch { entries = []; }
    if (entries.some(entry => lstatOf(join(gitDir, name, entry))?.isSymbolicLink() !== false)) return false;
  }
  const log = lstatOf(join(gitDir, 'logs', ...leaf));
  return lstatOf(join(gitDir, ...leaf))?.isSymbolicLink() !== true && (freshLog ? log === undefined : log === undefined || (log !== null && log.isFile()));
}

function safePath(real: string, rel: string, seen: Map<string, boolean>): boolean {
  let path = real;
  for (const part of rel.split('/')) {
    path = join(path, part);
    let ok = seen.get(path);
    if (ok === undefined) {
      const st = lstatOf(path);
      if (st === undefined) return true;
      let inside = false;
      try { inside = st !== null && !st.isSymbolicLink() && isInside(real, realpathSync.native(path)); } catch { inside = false; }
      ok = inside;
      seen.set(path, ok);
    }
    if (!ok) return false;
  }
  return true;
}

export interface TreeFilter { hold?: (rel: string) => boolean; maxBytes?: number }

export async function stagingPlan(real: string, listed: readonly string[], deadline: number, deny: readonly string[] = [], filter: TreeFilter = {}): Promise<{ add: string[]; drop: string[]; large: string[] } | 'timeout'> {
  const seen = new Map<string, boolean>();
  const add: string[] = [];
  const drop: string[] = [];
  const large: string[] = [];
  for (let i = 0; i < listed.length; i++) {
    if (i % CHUNK === 0) {
      if (Date.now() >= deadline) return 'timeout';
      await new Promise(resolve => setImmediate(resolve));
    }
    const rel = listed[i]!.replace(/\/$/u, '');
    if (!rel) continue;
    const abs = join(real, ...rel.split('/'));
    const st = lstatOf(abs);
    const ownRepo = st?.isDirectory() === true && lstatOf(join(abs, '.git')) !== undefined;
    if (st === undefined || (!filter.hold && isSecretPath(rel)) || !safePath(real, rel, seen) || (st?.isDirectory() === true && !ownRepo) || deny.some(dir => isInside(dir, abs))) drop.push(rel);
    else if (filter.hold?.(rel) === true) continue;
    else if (filter.maxBytes !== undefined && st?.isFile() === true && st.size > filter.maxBytes) large.push(rel);
    else add.push(rel);
  }
  return { add, drop, large };
}

export type Git = (args: string[], input?: string, env?: Record<string, string>) => Promise<string | null>;
export interface GitSession { git: Git; timedOut: () => boolean; close: () => void }

export function openGitSession(real: string, gitDir: string, dataDir: string, deadline: number): GitSession | 'unavailable' | 'failed' {
  const env = scrubEnv([]);
  const exe = findExecutable('git', env, real);
  if (!exe || isInside(real, exe) || !gitSupportsConfigOverride(exe)) return 'unavailable';
  const run = prepareGitRun({ dataDir, env, gitExe: exe });
  const indexDir = join(dataDir, 'git-run', `index-${randomUUID()}`);
  const close = (): void => { run.cleanup(); dropIndex(indexDir); };
  try { mkdirSync(indexDir, { recursive: true }); } catch { close(); return 'failed'; }
  let timedOut = false;
  const childEnv = {
    ...env, ...run.env, GIT_DIR: gitDir, GIT_WORK_TREE: real, GIT_INDEX_FILE: join(indexDir, 'index'), GIT_CEILING_DIRECTORIES: dirname(real), GIT_OPTIONAL_LOCKS: '0',
    GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'beat', GIT_AUTHOR_EMAIL: 'beat@localhost', GIT_COMMITTER_NAME: 'beat', GIT_COMMITTER_EMAIL: 'beat@localhost',
  };
  const git: Git = (args, input, extra) => new Promise(done => {
    const left = deadline - Date.now();
    if (left <= 0) { timedOut = true; done(null); return; }
    const child = execFile(exe, args, { cwd: real, env: extra ? { ...childEnv, ...extra } : childEnv, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      clearTimeout(timer);
      if (error && (killed || Date.now() >= deadline)) timedOut = true;
      done(error ? null : stdout);
    });
    let killed = false;
    const timer = setTimeout(() => { killed = true; killTree(child); }, left);
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input ?? '');
  });
  return { git, timedOut: () => timedOut, close };
}

export async function buildTree(git: Git, real: string, head: string | undefined, deadline: number, deny: readonly string[] = [], filter: TreeFilter = {}): Promise<{ tree: string; large: string[] } | 'timeout' | null> {
  if (head && await git(['read-tree', head]) === null) return null;
  const listed = await git(['ls-files', '-z', '-c', '-o', '-d', '--exclude-standard']);
  if (listed === null) return null;
  const plan = await stagingPlan(real, [...new Set(listed.split('\0').filter(Boolean))], deadline, deny, filter);
  if (plan === 'timeout') return 'timeout';
  const stdin = (paths: readonly string[]): string => paths.map(path => `${path}\0`).join('');
  if (plan.drop.length && await git(['update-index', '--force-remove', '-z', '--stdin'], stdin(plan.drop)) === null) return null;
  if (plan.add.length && await git(['update-index', '--add', '--replace', '-z', '--stdin'], stdin(plan.add)) === null) return null;
  const tree = (await git(['write-tree']))?.trim();
  return tree ? { tree, large: plan.large } : null;
}

export async function snapshotBeforeBuild(root: string, taskId: string, dataDir: string, deny: readonly string[] = [], timeoutMs = SNAPSHOT_TIMEOUT_MS): Promise<SnapshotResult> {
  const deadline = Date.now() + timeoutMs;
  let real: string;
  try { real = realpathSync.native(root); } catch { return { kind: 'unavailable' }; }
  const gitDir = join(real, '.git');
  const dotGit = lstatOf(gitDir);
  if (dotGit === undefined) return { kind: 'not_git' };
  if (dotGit === null || !dotGit.isDirectory() || !TASK_ID.test(taskId) || !gitDirSafe(gitDir, `${SNAPSHOT_REF}${taskId}`, true)) return { kind: 'unavailable' };
  const repo = inspectRepo(real);
  if (!repo.found || repo.unreadable || !repo.configOk) return { kind: 'unavailable' };
  const session = openGitSession(real, gitDir, dataDir, deadline);
  if (typeof session === 'string') return { kind: session };
  const { git } = session;
  try {
    mkdirSync(join(dataDir, 'snapshots'), { recursive: true });
    if (!plainDir(join(dataDir, 'snapshots'))) return { kind: 'unavailable' };
    const end = (): SnapshotResult => ({ kind: session.timedOut() ? 'timeout' : 'failed' });
    const head = (await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.trim();
    if (session.timedOut()) return { kind: 'timeout' };
    const built = await buildTree(git, real, head, deadline, deny);
    if (built === 'timeout') return { kind: 'timeout' };
    if (!built) return end();
    const ref = `${SNAPSHOT_REF}${taskId}`;
    const hash = (await git(['commit-tree', '--no-gpg-sign', built.tree, ...(head ? ['-p', head] : []), '-m', `beat: snapshot before Build (task ${taskId})`]))?.trim();
    if (!hash) return end();
    if (await git(['update-ref', '--no-deref', '-m', 'beat: snapshot before Build', ref, hash, '0'.repeat(hash.length)]) === null) return end();
    return { kind: 'taken', hash, ref, root: real, archive: join(dataDir, 'snapshots', `${taskId}-${hash.slice(0, 12)}.zip`) };
  } catch {
    return { kind: 'failed' };
  } finally {
    session.close();
  }
}
