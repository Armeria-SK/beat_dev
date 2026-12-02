import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config/schema.ts';
import type { RunWorktree } from '../projects/run.ts';
import { folderMissing, type ProjectStore } from '../projects/store.ts';
import type { Worktrees, WorktreeRow } from '../projects/worktree.ts';
import { isScoutRun, type Task, type TaskStore } from './store.ts';

export const OPEN_WORKTREES_MAX = 5;
const CHAIN_MAX = 20;
const LIVE = "('creating', 'active', 'branch')";

export type Placement =
  | { kind: 'main' }
  | { kind: 'worktree'; row: WorktreeRow }
  | { kind: 'wait' }
  | { kind: 'gone'; row: WorktreeRow };

// 作業コピーで並べられない理由（family は Build の家族・子で、決まりとして本体）
export type CopyBlock = 'off' | 'family' | 'runtime' | 'ran_main' | 'not_git' | 'cap';
// 置き場を使っているタスクと、その使い方（running: 動いている・build: 開いた Build・changes: 本体で動いて開いたまま）
export interface PlaceHold { by: Task; hold: 'running' | 'build' | 'changes'; copy: CopyBlock | null }

export interface PlaceDeps {
  db: DatabaseSync;
  tasks: Pick<TaskStore, 'get' | 'list' | 'openBuild' | 'family'>;
  projects: Pick<ProjectStore, 'get'>;
  worktrees: Pick<Worktrees, 'get' | 'createWorktree' | 'reactivate' | 'place'>;
  config: () => Pick<AppConfig, 'worker'>;
  // タスクが実行役の道へ行くか（engine.taskWantsRuntime）。行くなら作業コピーで並べない
  wantsRuntime?: (task: Task) => boolean;
}

const exists = (path: string): boolean => {
  try { return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true && lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isFile() === true; } catch { return false; }
};

// タスクの置き場（D-13）。作業コピーの行はタスク自身か、生んだタスク（spawned_by をたどる）の行を見る
export class TaskPlaces {
  readonly #d: PlaceDeps;
  constructor(deps: PlaceDeps) { this.#d = deps; }

  // タスク（か生んだタスク）の、片づいていない作業コピーの行。自分の行を先に見る
  rowOf(taskId: string): WorktreeRow | undefined {
    let id: string | null = taskId;
    for (let i = 0; id && i < CHAIN_MAX; i++) {
      const row = this.#d.db.prepare(`SELECT * FROM worktrees WHERE task_id = ? AND kind = 'task' AND state IN ${LIVE} ORDER BY created_at DESC, id DESC LIMIT 1`).get(id) as WorktreeRow | undefined;
      if (row) return row;
      id = this.#d.tasks.get(id)?.spawned_by ?? null;
    }
    return undefined;
  }

  // 実行が使う作業コピー（active の行だけ）
  runPlace(taskId: string): RunWorktree | undefined {
    const row = this.rowOf(taskId);
    if (!row || row.state !== 'active' || !row.path) return undefined;
    return { id: row.id, path: row.path, branch: row.branch, base: row.base, ceiling: dirname(dirname(row.path)) };
  }

  #onMain(task: Task): boolean {
    const row = this.rowOf(task.id);
    if (row && !this.#closedBefore(row, task)) return row.state === 'branch' && row.task_id === task.id;
    const inherited = this.#ancestorRow(task);
    return inherited === undefined || this.#closedBefore(inherited, task);
  }

  // 生んだタスクの行が、このタスクができる前にもう閉じて（branch）いた。生んだタスクはそのとき本体で動いていた（開き直せなかった）ので、子も引き継がない
  #closedBefore(row: WorktreeRow, task: Task): boolean {
    return row.task_id !== task.id && row.state === 'branch' && row.updated_at < task.created_at;
  }

  // 生んだタスク（spawned_by をたどる。自分は含めない）の作業コピーのうち、このタスクができたときに開いていた行。
  // いまは片づいていても、子が本体へ移らない印になる。子ができる前に閉じた行は見ない
  #ancestorRow(task: Task): WorktreeRow | undefined {
    let id: string | null = task.spawned_by;
    for (let i = 0; id && i < CHAIN_MAX; i++) {
      const row = this.#d.db.prepare(`SELECT * FROM worktrees WHERE task_id = ? AND kind = 'task' AND created_at <= ? AND (state IN ${LIVE} OR updated_at >= ?)
        ORDER BY created_at DESC, id DESC LIMIT 1`).get(id, task.created_at, task.created_at) as WorktreeRow | undefined;
      if (row) return row;
      id = this.#d.tasks.get(id)?.spawned_by ?? null;
    }
    return undefined;
  }

  // 作業コピーの置き場（Pending の再実行が、積んだ場所が作業コピーかを見分けるのに使う）
  placeRoot(): string | undefined {
    const place = this.#d.worktrees.place();
    return place.ok ? place.root : undefined;
  }

  // 本体に置いたタスクのうち、ほかに動いているもの
  mainHolder(task: Task): Task | undefined {
    if (!task.project_id) return undefined;
    return this.#d.tasks.list({ statuses: ['running'], project: task.project_id }).find(other => other.id !== task.id && !isScoutRun(other) && this.#onMain(other));
  }

  mainBusy(task: Task): boolean {
    return this.mainHolder(task) !== undefined;
  }

  #openBuild(projectId: string | null): { id: string; family: string[] } | undefined {
    const id = projectId ? this.#d.tasks.openBuild(projectId) : null;
    return id === null ? undefined : { id, family: this.#d.tasks.family(id) };
  }

  // build-wait P7（持ち主の Q1 = A）: 同じ製品で Build が開いている間（ready・running・waiting）、本体はその Build の家族のもの。家族でないタスクにはその Build を返す。
  // Build が始まる前に本体を先に取ったタスクとその子（#holdsMain）には返さない（Build のほうが待つ）
  openBuildFor(task: Task): Task | undefined {
    const build = this.#openBuild(task.project_id);
    if (!build || build.family.includes(task.id) || (!this.#started(build) && this.#holdsMain(task))) return undefined;
    return this.#d.tasks.get(build.id);
  }

  // 持ち主の答え（2026-12-02「Build が待つ」）: 本体で動いたことがあり（作業コピーなし）、まだ開いているタスクは本体を先に取っている
  #mainClaim(task: Task): boolean {
    return this.#ranBefore(task) && !this.#hadWorktree(task) && this.#onMain(task);
  }

  // 自分か、開いている生んだタスクが本体を先に取っている（子は親の場所で動く。D-13）
  #holdsMain(task: Task): boolean {
    if (this.#mainClaim(task)) return true;
    const seen = new Set<string>([task.id]);
    let id = task.spawned_by;
    while (id && !seen.has(id)) {
      seen.add(id);
      const parent = this.#d.tasks.get(id);
      if (!parent) return false;
      if ((parent.status === 'ready' || parent.status === 'running' || parent.status === 'waiting') && this.#mainClaim(parent)) return true;
      id = parent.spawned_by;
    }
    return false;
  }

  // Build の家族のどれかが、根が最後に開き直された（reopened・uncancelled）あとにもう動いた（そのあとは本体の先取りを認めない）
  #started(build: { id: string; family: readonly string[] }): boolean {
    const since = this.#d.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM task_events WHERE task_id = ? AND kind IN ('reopened', 'uncancelled')").get(build.id) as { id: number };
    return this.#d.db.prepare(`SELECT 1 FROM task_events WHERE kind = 'run' AND id > ? AND task_id IN (${build.family.map(() => '?').join(', ')}) LIMIT 1`).get(since.id, ...build.family) !== undefined;
  }

  // Build の家族のタスクにとって、本体を先に取っている家族でないタスク（ready・waiting）。Build が始まる前だけ
  #claimant(task: Task): Task | undefined {
    const build = this.#openBuild(task.project_id);
    if (!build || !build.family.includes(task.id) || this.#started(build)) return undefined;
    return this.#d.tasks.list({ statuses: ['ready', 'waiting'], project: task.project_id }).find(other => !build.family.includes(other.id) && !isScoutRun(other) && this.#mainClaim(other));
  }

  #ranBefore(task: Task): boolean {
    return this.#d.db.prepare("SELECT 1 FROM task_events WHERE task_id = ? AND kind = 'run' LIMIT 1").get(task.id) !== undefined;
  }

  #hadWorktree(task: Task): boolean {
    return this.#d.db.prepare("SELECT 1 FROM worktrees WHERE task_id = ? AND kind = 'task' LIMIT 1").get(task.id) !== undefined;
  }

  // 本体が埋まっていても、新しい作業コピーで並べられるか（git の製品・Build の家族でない・まだ本体で動いていない・設定・開いた作業コピーの数）
  branchable(task: Task): boolean {
    return this.#copyBlock(task) === null;
  }

  #copyBlock(task: Task): CopyBlock | null {
    const c = this.#d.config();
    if (!task.project_id || task.spawned_by !== null || task.acceptance_items !== null) return 'family';
    if (c.worker.worktrees === false) return 'off';
    if (this.#d.wantsRuntime?.(task)) return 'runtime';
    if (this.#ranBefore(task) && !this.#hadWorktree(task)) return 'ran_main';
    const project = this.#d.projects.get(task.project_id);
    if (!project || folderMissing(project)) return 'not_git';
    try {
      const dotGit = lstatSync(join(project.root, '.git'), { throwIfNoEntry: false });
      if (!dotGit || dotGit.isSymbolicLink() || !dotGit.isDirectory()) return 'not_git';
    } catch { return 'not_git'; }
    const open = this.#d.db.prepare(`SELECT COUNT(*) AS n FROM worktrees WHERE project_id = ? AND kind = 'task' AND state IN ${LIVE}`).get(task.project_id) as { n: number };
    return open.n < OPEN_WORKTREES_MAX ? null : 'cap';
  }

  // 選べないときの、置き場を使っているタスク
  holder(task: Task): Task | undefined {
    return this.hold(task)?.by;
  }

  hold(task: Task): PlaceHold | undefined {
    const row = this.rowOf(task.id);
    if (row && row.state !== 'branch') {
      const by = this.#d.tasks.list({ statuses: ['running'], project: task.project_id }).find(other => other.id !== task.id && this.rowOf(other.id)?.id === row.id);
      return by && { by, hold: 'running', copy: null };
    }
    const running = this.mainHolder(task);
    const build = running ? undefined : this.openBuildFor(task);
    const claimant = running || build ? undefined : this.#claimant(task);
    const by = running ?? build ?? claimant;
    if (!by) return undefined;
    const copy = claimant ? 'family' : this.#copyBlock(task);
    if (copy === null) return undefined;
    return { by, hold: running ? 'running' : build ? 'build' : 'changes', copy };
  }

  // 動かす直前（claim のあと）に置き場を決める。作業コピーが要れば作る
  async decide(task: Task): Promise<Placement> {
    const row = this.rowOf(task.id);
    if (row?.state === 'active') return row.path && exists(row.path) ? { kind: 'worktree', row } : { kind: 'gone', row };
    if (row?.state === 'creating') return { kind: 'wait' };
    // 生んだタスクの作業コピーを引き継ぐ子は、その作業コピーが閉じた（branch・片づいた）なら本体へ移らない
    const inherited = row && row.task_id !== task.id ? row : this.#ancestorRow(task);
    if (inherited && !this.#closedBefore(inherited, task)) return { kind: 'gone', row: inherited };
    if (row?.state === 'branch' && row.task_id === task.id) {
      const back = await this.#d.worktrees.reactivate(row.id);
      if (back.ok) return { kind: 'worktree', row: back.row };
    }
    if (!this.mainBusy(task) && !this.openBuildFor(task) && !this.#claimant(task)) return { kind: 'main' };
    if (!this.branchable(task) || !task.project_id) return { kind: 'wait' };
    const project = this.#d.projects.get(task.project_id);
    if (!project) return { kind: 'wait' };
    const made = await this.#d.worktrees.createWorktree({ projectId: project.id, root: project.root, kind: 'task', taskId: task.id, title: task.title });
    return made.ok ? { kind: 'worktree', row: made.row } : { kind: 'wait' };
  }
}
