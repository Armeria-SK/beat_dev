import { lstatSync, mkdirSync, realpathSync, rmdirSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import type { KV } from '../db/kv.ts';
import { findGitDir, inspectRepo, isGitDir } from '../tools/hooks/git-repo.ts';
import { buildTree, gitDirSafe, openGitSession, type Git, type TreeFilter } from './snapshot-before.ts';
import { BEAT_BRANCHES, HELD_GLOBS, heldPath, IN_PROGRESS } from './worktree.ts';

export const INIT_TIMEOUT_MS = 30_000;
export const FIRST_COMMIT_TIMEOUT_MS = 120_000;
export const BUILD_COMMIT_TIMEOUT_MS = 30_000;
export const MAX_COMMIT_FILE_BYTES = 50 * 1024 * 1024;
export const FIRST_COMMIT_MESSAGE = 'beat: first commit (repository created by beat)';
export const FIRST_GITIGNORE = `${['node_modules/', '.venv/', 'venv/', '__pycache__/', '.DS_Store', 'Thumbs.db', ...HELD_GLOBS].join('\n')}\n`;
const HEADS = 'refs/heads/';
const TITLE_MAX = 72;
const TASK_ID = /^[0-9A-Za-z-]{1,64}$/u;

export interface RepoMark { first: string | null }
export const repoMarkKey = (projectId: string): string => `repo-by-beat:${projectId}`;
export const repoMark = (kv: KV, projectId: string): RepoMark | undefined => {
  const mark = kv.getJson<RepoMark>(repoMarkKey(projectId));
  return mark && typeof mark === 'object' && (mark.first === null || typeof mark.first === 'string') ? mark : undefined;
};

export type FirstCommit = { kind: 'committed'; first: string; skipped: string[]; indexSynced: boolean } | { kind: 'no_commit'; reason: 'timeout' | 'failed' | 'unsafe' | 'unavailable' };
export type EnsureResult =
  | { kind: 'exists'; retried?: FirstCommit }
  | { kind: 'inside_repo'; above: string }
  | { kind: 'unavailable' }
  | { kind: 'created'; gitignore: boolean; first: string; skipped: string[]; indexSynced: boolean }
  | { kind: 'created_no_commit'; gitignore: boolean; reason: 'timeout' | 'failed' | 'unsafe' | 'unavailable' }
  | { kind: 'failed'; leftover: boolean };

export type BuildCommitSkip = 'not_by_beat' | 'no_first_commit' | 'unsafe' | 'unavailable' | 'in_progress' | 'detached' | 'beat_branch' | 'no_head' | 'foreign' | 'moved';
export type BuildCommitResult =
  | { kind: 'committed'; hash: string; branch: string; skipped: string[]; indexSynced: boolean }
  | { kind: 'unchanged' }
  | { kind: 'skipped'; reason: BuildCommitSkip }
  | { kind: 'timeout' }
  | { kind: 'failed' };

export interface EnsureInput {
  root: string;
  projectId: string;
  dataDir: string;
  kv: KV;
  deny?: readonly string[];
  nested?: boolean;
  onInit?: (info: { gitignore: boolean }) => void;
  initTimeoutMs?: number;
  firstCommitTimeoutMs?: number;
}

export interface BuildCommitInput {
  root: string;
  projectId: string;
  taskId: string;
  title: string;
  dataDir: string;
  kv: KV;
  deny?: readonly string[];
  timeoutMs?: number;
}

const FILTER: TreeFilter = { hold: heldPath, maxBytes: MAX_COMMIT_FILE_BYTES };

const lstatOf = (path: string): Stats | undefined | null => {
  try { return lstatSync(path, { throwIfNoEntry: false }); } catch { return null; }
};
const plainDir = (st: Stats | undefined | null): boolean => st !== undefined && st !== null && st.isDirectory() && !st.isSymbolicLink();
const plainFileOrNone = (path: string): boolean => {
  const st = lstatOf(path);
  return st === undefined || (st !== null && st.isFile());
};

const queues = new Map<string, Promise<unknown>>();
function queued<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(projectId) ?? Promise.resolve()).then(work, work);
  const settled = next.catch(() => undefined).then(() => { if (queues.get(projectId) === settled) queues.delete(projectId); });
  queues.set(projectId, settled);
  return next;
}

function repoSafe(real: string, gitDir: string, ref: string): boolean {
  if (!plainDir(lstatOf(gitDir)) || !gitDirSafe(gitDir, ref, false) || !plainFileOrNone(join(gitDir, 'index')) || !plainFileOrNone(join(gitDir, 'logs', 'HEAD'))) return false;
  const repo = inspectRepo(real);
  return repo.found && !repo.unreadable && repo.configOk;
}

async function branchOf(git: Git): Promise<string | undefined> {
  const ref = (await git(['symbolic-ref', '-q', 'HEAD']))?.trim();
  return ref?.startsWith(HEADS) ? ref : undefined;
}

async function syncIndex(git: Git, gitDir: string, commit: string): Promise<boolean> {
  const own = { GIT_INDEX_FILE: join(gitDir, 'index') };
  if (await git(['read-tree', commit], undefined, own) === null) return false;
  await git(['update-index', '-q', '--refresh'], undefined, own);
  return true;
}

async function firstCommit(input: EnsureInput, real: string, gitDir: string): Promise<FirstCommit> {
  const deadline = Date.now() + (input.firstCommitTimeoutMs ?? FIRST_COMMIT_TIMEOUT_MS);
  const session = openGitSession(real, gitDir, input.dataDir, deadline);
  if (session === 'unavailable') return { kind: 'no_commit', reason: 'unavailable' };
  if (session === 'failed') return { kind: 'no_commit', reason: 'failed' };
  const { git } = session;
  const end = (): FirstCommit => ({ kind: 'no_commit', reason: session.timedOut() ? 'timeout' : 'failed' });
  try {
    if (!repoSafe(real, gitDir, `${HEADS}main`)) return { kind: 'no_commit', reason: 'unsafe' };
    const ref = await branchOf(git);
    if (!ref) return end();
    if (ref.startsWith(BEAT_BRANCHES) || !repoSafe(real, gitDir, ref)) return { kind: 'no_commit', reason: 'unsafe' };
    const built = await buildTree(git, real, undefined, deadline, input.deny ?? [], FILTER);
    if (built === 'timeout') return { kind: 'no_commit', reason: 'timeout' };
    if (!built) return end();
    const hash = (await git(['commit-tree', '--no-gpg-sign', built.tree, '-m', FIRST_COMMIT_MESSAGE]))?.trim();
    if (!hash) return end();
    if (await git(['update-ref', '--no-deref', '-m', FIRST_COMMIT_MESSAGE, ref, hash, '0'.repeat(hash.length)]) === null) return end();
    input.kv.setJson(repoMarkKey(input.projectId), { first: hash } satisfies RepoMark);
    return { kind: 'committed', first: hash, skipped: built.large, indexSynced: await syncIndex(git, gitDir, hash) };
  } catch {
    return end();
  } finally {
    session.close();
  }
}

async function headMissing(input: EnsureInput, real: string, gitDir: string): Promise<boolean> {
  const session = openGitSession(real, gitDir, input.dataDir, Date.now() + (input.initTimeoutMs ?? INIT_TIMEOUT_MS));
  if (typeof session === 'string') return false;
  try {
    if (!await branchOf(session.git)) return false;
    return await session.git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']) === null && !session.timedOut();
  } finally {
    session.close();
  }
}

async function ensure(input: EnsureInput): Promise<EnsureResult> {
  let real: string;
  try { real = realpathSync.native(input.root); } catch { return { kind: 'unavailable' }; }
  const gitDir = join(real, '.git');
  const dotGit = lstatOf(gitDir);
  if (dotGit !== undefined) {
    const mark = repoMark(input.kv, input.projectId);
    if (!mark || mark.first !== null || !plainDir(dotGit) || !repoSafe(real, gitDir, `${HEADS}main`) || !await headMissing(input, real, gitDir)) return { kind: 'exists' };
    return { kind: 'exists', retried: await firstCommit(input, real, gitDir) };
  }
  if (!input.nested) {
    if (isGitDir(real)) return { kind: 'inside_repo', above: real };
    const above = dirname(real) === real ? null : findGitDir(dirname(real));
    if (above) return { kind: 'inside_repo', above: above.gitDir };
  }
  const session = openGitSession(real, gitDir, input.dataDir, Date.now() + (input.initTimeoutMs ?? INIT_TIMEOUT_MS));
  if (session === 'unavailable') return { kind: 'unavailable' };
  if (session === 'failed') return { kind: 'failed', leftover: false };
  try {
    try { mkdirSync(gitDir); } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EEXIST' ? { kind: 'exists' } : { kind: 'failed', leftover: false };
    }
    const made = await session.git(['init', '-q', '--template=', '--initial-branch=main']);
    const found = made === null ? null : findGitDir(real);
    if (!found || found.broken || found.gitDir !== gitDir || !plainDir(lstatOf(gitDir)) || !repoSafe(real, gitDir, `${HEADS}main`)) {
      let leftover = true;
      try { rmdirSync(gitDir); leftover = false; } catch { leftover = lstatOf(gitDir) !== undefined; }
      return { kind: 'failed', leftover };
    }
  } finally {
    session.close();
  }
  let gitignore = false;
  try { writeFileSync(join(real, '.gitignore'), FIRST_GITIGNORE, { encoding: 'utf8', flag: 'wx' }); gitignore = true; } catch { gitignore = false; }
  input.kv.setJson(repoMarkKey(input.projectId), { first: null } satisfies RepoMark);
  try { input.onInit?.({ gitignore }); } catch { /* 呼ぶ側の失敗で最初のコミットを止めない */ }
  const first = await firstCommit(input, real, gitDir);
  return first.kind === 'committed' ? { kind: 'created', gitignore, first: first.first, skipped: first.skipped, indexSynced: first.indexSynced } : { kind: 'created_no_commit', gitignore, reason: first.reason };
}

export function ensureRepo(input: EnsureInput): Promise<EnsureResult> {
  return queued(input.projectId, () => ensure(input));
}

export function buildCommitMessage(title: string): string {
  const line = title.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, TITLE_MAX);
  return `beat: after Build "${line}"`;
}

async function commitBuild(input: BuildCommitInput): Promise<BuildCommitResult> {
  const skip = (reason: BuildCommitSkip): BuildCommitResult => ({ kind: 'skipped', reason });
  const mark = repoMark(input.kv, input.projectId);
  if (!mark) return skip('not_by_beat');
  if (mark.first === null || !/^[0-9a-f]{40,64}$/u.test(mark.first)) return skip('no_first_commit');
  let real: string;
  try { real = realpathSync.native(input.root); } catch { return skip('unavailable'); }
  const gitDir = join(real, '.git');
  if (!plainDir(lstatOf(gitDir))) return skip('unsafe');
  if (IN_PROGRESS.some(name => lstatOf(join(gitDir, name)) !== undefined)) return skip('in_progress');
  const deadline = Date.now() + (input.timeoutMs ?? BUILD_COMMIT_TIMEOUT_MS);
  const session = openGitSession(real, gitDir, input.dataDir, deadline);
  if (session === 'unavailable') return skip('unavailable');
  if (session === 'failed') return { kind: 'failed' };
  const { git } = session;
  const end = (): BuildCommitResult => ({ kind: session.timedOut() ? 'timeout' : 'failed' });
  try {
    if (!repoSafe(real, gitDir, `${HEADS}main`)) return skip('unsafe');
    const ref = await branchOf(git);
    if (session.timedOut()) return { kind: 'timeout' };
    if (!ref) return skip('detached');
    if (ref.startsWith(BEAT_BRANCHES)) return skip('beat_branch');
    if (!repoSafe(real, gitDir, ref)) return skip('unsafe');
    const head = (await git(['rev-parse', '--verify', '-q', 'HEAD^{commit}']))?.trim();
    if (session.timedOut()) return { kind: 'timeout' };
    if (!head) return skip('no_head');
    if (await git(['merge-base', '--is-ancestor', mark.first, head]) === null) return session.timedOut() ? { kind: 'timeout' } : skip('foreign');
    const built = await buildTree(git, real, head, deadline, input.deny ?? [], FILTER);
    if (built === 'timeout') return { kind: 'timeout' };
    if (!built) return end();
    const headTree = (await git(['rev-parse', '--verify', '-q', `${head}^{tree}`]))?.trim();
    if (!headTree) return end();
    if (headTree === built.tree) return { kind: 'unchanged' };
    const message = buildCommitMessage(input.title);
    const hash = (await git(['commit-tree', '--no-gpg-sign', built.tree, '-p', head, '-m', message, ...(TASK_ID.test(input.taskId) ? ['-m', `Beat-Task: ${input.taskId}`] : [])]))?.trim();
    if (!hash) return end();
    if (IN_PROGRESS.some(name => lstatOf(join(gitDir, name)) !== undefined)) return skip('in_progress');
    if (await branchOf(git) !== ref) return session.timedOut() ? { kind: 'timeout' } : skip('moved');
    if (await git(['update-ref', '--no-deref', '-m', message, ref, hash, head]) === null) {
      if (session.timedOut()) return { kind: 'timeout' };
      const now = (await git(['rev-parse', '--verify', '-q', `${ref}^{commit}`]))?.trim();
      return now === head ? end() : skip('moved');
    }
    const indexSynced = await syncIndex(git, gitDir, hash);
    return { kind: 'committed', hash, branch: ref.slice(HEADS.length), skipped: built.large, indexSynced };
  } catch {
    return end();
  } finally {
    session.close();
  }
}

export function commitAfterBuild(input: BuildCommitInput): Promise<BuildCommitResult> {
  return queued(input.projectId, () => commitBuild(input));
}
