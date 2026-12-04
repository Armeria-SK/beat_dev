import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { AppPaths } from '../paths.ts';
import { windowsHazard } from '../tools/hooks/scope.ts';
import { PROJECT_ID } from './store.ts';
import { removeTree } from './worktree.ts';

export type TrashDirs = Pick<AppPaths, 'data' | 'projects' | 'backups' | 'uploads'>;
export type TrashKind = 'projects' | 'mesh' | 'changes';
export interface TrashedFolder { kind: TrashKind; from: string; to: string }
export type MoveResult = { ok: true; moved: TrashedFolder[] } | { ok: false; reason: 'unsafe_place' | 'files_busy' };
export interface SweepResult { restored: string[]; removed: string[]; left: string[] }

const KINDS: readonly TrashKind[] = ['projects', 'mesh', 'changes'];
const ID = PROJECT_ID.source.slice(1, -1);
const FOLDER_NAME = new RegExp(`^(${ID})\\.(projects|mesh|changes)\\.[0-9a-f]{8}$`, 'u');
const LIST_NAME = new RegExp(`^(${ID})\\.files\\.[0-9a-f]{8}\\.json$`, 'u');
const WINDOWS = process.platform === 'win32';
const fold = (path: string): string => (WINDOWS ? path.toLowerCase() : path);

const lstatOf = (path: string): Stats | undefined | null => {
  try { return lstatSync(path); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null; }
};
const isFolder = (path: string): boolean => { const st = lstatOf(path); return Boolean(st && st.isDirectory() && !st.isSymbolicLink()); };
const suffix = (): string => randomBytes(4).toString('hex');

export const trashDir = (dataDir: string): string => join(dataDir, 'trash');

const parentOf = (dirs: TrashDirs, kind: TrashKind): string => (kind === 'projects' ? dirs.projects : join(dirs.backups, kind));

function sourceOf(dirs: TrashDirs, kind: TrashKind, projectId: string): string {
  if (!PROJECT_ID.test(projectId)) throw new Error('trash: bad product id');
  return join(parentOf(dirs, kind), projectId);
}

export function checkPlaces(dirs: TrashDirs): { ok: true } | { ok: false; reason: 'unsafe_place' } {
  for (const place of [trashDir(dirs.data), dirs.projects, dirs.backups, ...KINDS.filter(kind => kind !== 'projects').map(kind => parentOf(dirs, kind))]) {
    const st = lstatOf(place);
    if (st === undefined) continue;
    if (st === null || st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: 'unsafe_place' };
  }
  return { ok: true };
}

export function moveToTrash(dirs: TrashDirs, projectId: string, rename: (from: string, to: string) => void = renameSync): MoveResult {
  const sources = KINDS.map(kind => ({ kind, from: sourceOf(dirs, kind, projectId) }));
  if (!checkPlaces(dirs).ok) return { ok: false, reason: 'unsafe_place' };
  const trash = trashDir(dirs.data);
  try { mkdirSync(trash, { recursive: true }); } catch { return { ok: false, reason: 'unsafe_place' }; }
  if (!isFolder(trash)) return { ok: false, reason: 'unsafe_place' };
  const tail = suffix();
  const moved: TrashedFolder[] = [];
  for (const { kind, from } of sources) {
    const st = lstatOf(from);
    if (st === undefined) continue;
    const to = join(trash, `${projectId}.${kind}.${tail}`);
    try {
      if (st === null || lstatOf(to) !== undefined) throw new Error('busy');
      rename(from, to);
      moved.push({ kind, from, to });
    } catch {
      restoreFromTrash(moved);
      return { ok: false, reason: 'files_busy' };
    }
  }
  return { ok: true, moved };
}

export function restoreFromTrash(moved: readonly TrashedFolder[]): { restored: number; left: string[] } {
  const left: string[] = [];
  let restored = 0;
  for (const item of [...moved].reverse()) {
    try {
      if (lstatOf(item.from) !== undefined) throw new Error('occupied');
      renameSync(item.to, item.from);
      restored++;
    } catch { left.push(item.to); }
  }
  return { restored, left };
}

export function writeFileList(dirs: TrashDirs, projectId: string, files: readonly string[]): string {
  if (!PROJECT_ID.test(projectId)) throw new Error('trash: bad product id');
  if (!checkPlaces(dirs).ok) throw new Error('trash: unsafe place');
  const trash = trashDir(dirs.data);
  mkdirSync(trash, { recursive: true });
  if (!isFolder(trash)) throw new Error('trash: unsafe place');
  const path = join(trash, `${projectId}.files.${suffix()}.json`);
  writeFileSync(path, JSON.stringify(files), { flag: 'wx', flush: true });
  return path;
}

export function readFileList(path: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch { return []; }
}

function realOf(path: string): string | undefined {
  try { return realpathSync.native(path); } catch { return undefined; }
}

function removeListed(dirs: TrashDirs, file: string): 'removed' | 'refused' | 'busy' {
  const abs = resolve(file);
  const name = basename(abs);
  if (windowsHazard(abs) || !name || name !== name.replace(/[. ]+$/u, '')) return 'refused';
  const homes = [join(dirs.data, 'tool_outputs'), dirs.uploads].filter(isFolder).map(realOf);
  const parent = realOf(dirname(abs));
  if (parent === undefined || !homes.some(home => home !== undefined && fold(home) === fold(parent))) return 'refused';
  const target = join(parent, name);
  const st = lstatOf(target);
  if (st === undefined) return 'removed';
  if (st === null) return 'busy';
  if (!st.isFile() && !st.isSymbolicLink()) return 'refused';
  try { unlinkSync(target); } catch { return 'busy'; }
  return lstatOf(target) === undefined ? 'removed' : 'busy';
}

function removeAllListed(dirs: TrashDirs, files: readonly string[]): { busy: string[]; refused: number } {
  const outcomes = files.map(file => ({ file, outcome: removeListed(dirs, file) }));
  return { busy: outcomes.filter(o => o.outcome === 'busy').map(o => o.file), refused: outcomes.filter(o => o.outcome === 'refused').length };
}

function removeList(path: string): boolean {
  const st = lstatOf(path);
  if (st === undefined) return true;
  if (!st || !st.isFile()) return false;
  try { unlinkSync(path); return true; } catch { return false; }
}

export async function purgeTrash(dirs: TrashDirs, moved: readonly TrashedFolder[], files: readonly string[], listPath?: string): Promise<{ left: string[]; refused: number }> {
  const trash = trashDir(dirs.data);
  const left: string[] = [];
  for (const item of moved) if (!(await removeTree(item.to, { under: trash })).ok) left.push(item.to);
  const { busy, refused } = removeAllListed(dirs, files);
  left.push(...busy);
  if (listPath !== undefined && !busy.length && !removeList(listPath)) left.push(listPath);
  return { left, refused };
}

export async function sweepTrash(dirs: TrashDirs, options: { productExists: (id: string) => boolean; log: (line: string) => void }): Promise<SweepResult> {
  const result: SweepResult = { restored: [], removed: [], left: [] };
  const trash = trashDir(dirs.data);
  if (lstatOf(trash) === undefined) return result;
  if (!checkPlaces(dirs).ok) {
    options.log('[WARN] The trash of deleted products was not tidied: one of its folders is a link or is not a folder');
    return result;
  }
  let names: string[];
  try { names = readdirSync(trash).sort(); } catch { return result; }
  for (const name of names) {
    const path = join(trash, name);
    const folder = FOLDER_NAME.exec(name);
    const list = folder ? null : LIST_NAME.exec(name);
    const id = folder?.[1] ?? list?.[1];
    if (id === undefined) continue;
    const st = lstatOf(path);
    if (!st || st.isSymbolicLink() || (folder ? !st.isDirectory() : !st.isFile())) { result.left.push(path); continue; }
    const exists = options.productExists(id);
    if (folder) {
      const from = join(parentOf(dirs, folder[2] as TrashKind), id);
      if (exists) {
        if (restoreFromTrash([{ kind: folder[2] as TrashKind, from, to: path }]).restored) result.restored.push(from); else result.left.push(path);
      } else if ((await removeTree(path, { under: trash })).ok) result.removed.push(path); else result.left.push(path);
    } else {
      const busy = exists ? [] : removeAllListed(dirs, readFileList(path)).busy;
      if (!busy.length && removeList(path)) result.removed.push(path); else result.left.push(path, ...busy);
    }
  }
  if (result.restored.length) options.log(`[WARN] A product delete did not finish; put back ${result.restored.length} folder(s) of the product`);
  if (result.left.length) options.log(`[WARN] ${result.left.length} item(s) in the trash of deleted products could not be tidied`);
  return result;
}
