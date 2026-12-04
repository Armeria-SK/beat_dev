import type { DatabaseSync } from 'node:sqlite';
import { TASK_KV_PREFIXES, TASK_SOFT_REFERENCES } from '../tasks/store.ts';
import { PROJECT_ID } from './store.ts';

export type ProductTableRule = 'erase' | 'tasks' | 'delete' | 'detach' | 'cascade';

export const PRODUCT_TABLES = {
  conversations: 'erase',
  tasks: 'tasks',
  acceptance_changes: 'delete',
  acceptance_versions: 'delete',
  questions: 'delete',
  pending_actions: 'delete',
  notifications: 'delete',
  research_runs: 'delete',
  memory_file_events: 'delete',
  worktrees: 'delete',
  file_changes: 'delete',
  judge_calls: 'detach',
  approval_rules: 'cascade',
} as const satisfies Record<string, ProductTableRule>;

export interface LinkedColumn {
  table: string;
  column: string;
  to: 'task' | 'conversation';
  then: 'null' | 'delete' | 'job' | 'erase';
}

export const LINKED_COLUMNS: readonly LinkedColumn[] = [
  ...TASK_SOFT_REFERENCES.map((ref): LinkedColumn => ({ table: ref.table, column: ref.column, to: 'task', then: ref.table === 'memory_jobs' ? 'job' : 'null' })),
  { table: 'tasks', column: 'parent_id', to: 'task', then: 'null' },
  { table: 'tasks', column: 'spawned_by', to: 'task', then: 'null' },
  { table: 'task_events', column: 'task_id', to: 'task', then: 'delete' },
  { table: 'tasks', column: 'conversation_id', to: 'conversation', then: 'null' },
  { table: 'acceptance_changes', column: 'conversation_id', to: 'conversation', then: 'null' },
  { table: 'questions', column: 'conversation_id', to: 'conversation', then: 'null' },
  { table: 'research_runs', column: 'conversation_id', to: 'conversation', then: 'null' },
  { table: 'file_changes', column: 'conversation_id', to: 'conversation', then: 'null' },
  { table: 'memory_jobs', column: 'review_conversation_id', to: 'conversation', then: 'null' },
  { table: 'messages', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'engine_runs', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'tool_calls', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'approvals', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'memories', column: 'source_conversation_id', to: 'conversation', then: 'erase' },
  { table: 'skill_drafts', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'memory_jobs', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'tasks', column: 'created_in_conversation', to: 'conversation', then: 'erase' },
  { table: 'memory_file_events', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'pending_actions', column: 'conversation_id', to: 'conversation', then: 'erase' },
  { table: 'research_runs', column: 'source_conversation_id', to: 'conversation', then: 'erase' },
  { table: 'conversations', column: 'source_conversation_id', to: 'conversation', then: 'erase' },
];

export const WORKTREE_KV_PREFIXES = ['worktree-held:', 'scout:prefix:'] as const;

export interface PurgeDeps {
  db: DatabaseSync;
  eraseConversations: (ids: readonly string[], files: string[]) => void;
}

export interface PurgedProduct {
  conversationIds: string[];
  taskIds: string[];
  worktrees: Array<{ id: string; path: string | null; branch: string | null }>;
  files: string[];
}

const IN_LIST = 'IN (SELECT value FROM json_each(?))';
const WORD_BREAK = /[:/#?&=]/u;

function words(text: string): string[] {
  return text.split(WORD_BREAK).flatMap(word => {
    try { const plain = decodeURIComponent(word); return plain === word ? [word] : [word, plain]; } catch { return [word]; }
  });
}

export function purgeProductRows(deps: PurgeDeps, projectId: string): PurgedProduct {
  const { db } = deps;
  if (!db.isTransaction) throw new Error('purgeProductRows must run inside a transaction');
  if (!PROJECT_ID.test(projectId)) throw new Error('purgeProductRows: bad product id');
  if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) throw new Error('purgeProductRows: no such product');
  const idsOf = (sql: string, ...args: string[]): string[] => (db.prepare(sql).all(...args) as Array<{ id: unknown }>).map(row => row.id).filter((id): id is string => typeof id === 'string');

  const tasks = new Set(idsOf('SELECT id FROM tasks WHERE project_id = ?', projectId));
  const taskList = JSON.stringify([...tasks]);
  const foreign = new Set(idsOf('SELECT id FROM conversations WHERE project_id IS NOT NULL AND project_id <> ?', projectId));
  const conversations = new Set<string>();
  const grow = (ids: string[]): boolean => {
    const before = conversations.size;
    for (const id of ids) if (!foreign.has(id)) conversations.add(id);
    return conversations.size > before;
  };
  grow(idsOf(`SELECT id FROM conversations WHERE project_id = ?
    UNION SELECT conversation_id FROM tasks WHERE project_id = ?
    UNION SELECT conversation_id FROM research_runs WHERE project_id = ?
    UNION SELECT json_extract(p.value, '$.conversationId') FROM research_runs r, json_each(CASE WHEN json_valid(r.parts) THEN r.parts ELSE '[]' END) p WHERE r.project_id = ?
    UNION SELECT review_conversation_id FROM memory_jobs WHERE task_id ${IN_LIST}
    UNION SELECT id FROM conversations WHERE source_task_id ${IN_LIST} AND kind = 'task'`, projectId, projectId, projectId, projectId, taskList, taskList));
  for (;;) {
    const list = JSON.stringify([...conversations]);
    const grew = grow(idsOf(`SELECT review_conversation_id AS id FROM memory_jobs WHERE conversation_id ${IN_LIST}
      UNION SELECT id FROM conversations WHERE source_conversation_id ${IN_LIST} AND kind = 'task'
      UNION SELECT c.id FROM conversations c JOIN engine_runs r ON c.parent_run_id = r.id WHERE r.conversation_id ${IN_LIST}`, list, list, list));
    if (!grew) break;
  }
  const worktrees = (db.prepare('SELECT id, path, branch FROM worktrees WHERE project_id = ?').all(projectId) as Array<{ id: string; path: string | null; branch: string | null }>).map(row => ({ id: row.id, path: row.path, branch: row.branch }));
  for (const id of [...tasks, ...conversations, ...worktrees.map(row => row.id)]) {
    if (id === '' || id.includes('%') || id.includes(':')) throw new Error('purgeProductRows: an id of this product has a shape that cannot be matched safely');
  }
  const conversationList = JSON.stringify([...conversations]);
  const listFor = (link: LinkedColumn): string => (link.to === 'task' ? taskList : conversationList);

  const files = idsOf(`SELECT full_ref AS id FROM pending_actions WHERE full_ref IS NOT NULL
    AND (project_id = ? OR (project_id IS NULL AND (conversation_id ${IN_LIST} OR task_id ${IN_LIST})))`, projectId, conversationList, taskList);

  for (const [table, rule] of Object.entries(PRODUCT_TABLES)) {
    if (rule !== 'delete') continue;
    const links = LINKED_COLUMNS.filter(link => link.table === table);
    const linked = links.length ? ` OR (project_id IS NULL AND (${links.map(link => `${link.column} ${IN_LIST}`).join(' OR ')}))` : '';
    db.prepare(`DELETE FROM ${table} WHERE project_id = ?${linked}`).run(projectId, ...links.map(listFor));
  }
  const named = new Set([projectId, ...tasks, ...conversations]);
  const mentions = (text: string | null): boolean => text !== null && words(text).some(word => named.has(word));
  const notices = (db.prepare('SELECT id, link, dedup_key FROM notifications WHERE project_id IS NULL').all() as Array<{ id: number; link: string | null; dedup_key: string | null }>)
    .filter(row => mentions(row.link) || mentions(row.dedup_key)).map(row => row.id);
  db.prepare(`DELETE FROM notifications WHERE id ${IN_LIST}`).run(JSON.stringify(notices));
  db.prepare('UPDATE judge_calls SET project_id = NULL, detail = NULL WHERE project_id = ?').run(projectId);

  deps.eraseConversations([...conversations], files);
  if (db.prepare(`SELECT 1 FROM conversations WHERE id ${IN_LIST} LIMIT 1`).get(conversationList)) throw new Error('purgeProductRows: eraseConversations left a conversation of this product');

  for (const link of LINKED_COLUMNS) {
    const list = listFor(link);
    if (link.then === 'job') {
      db.prepare(`DELETE FROM ${link.table} WHERE ${link.column} ${IN_LIST} AND status = 'pending'`).run(list);
      db.prepare(`UPDATE ${link.table} SET ${link.column} = NULL, review_conversation_id = NULL, note = NULL, dedup_key = 'deleted:' || id WHERE ${link.column} ${IN_LIST}`).run(list);
    } else if (link.then === 'null') {
      db.prepare(`UPDATE ${link.table} SET ${link.column} = NULL WHERE ${link.column} ${IN_LIST}`).run(list);
    } else if (link.then === 'delete') {
      db.prepare(`DELETE FROM ${link.table} WHERE ${link.column} ${IN_LIST}`).run(list);
    }
  }

  const exact = new Set<string>();
  for (const prefix of TASK_KV_PREFIXES) for (const id of tasks) exact.add(`${prefix}${id}`);
  for (const prefix of WORKTREE_KV_PREFIXES) for (const row of worktrees) exact.add(`${prefix}${row.id}`);
  const keys = (db.prepare('SELECT key FROM kv').all() as Array<{ key: string }>).map(row => row.key)
    .filter(key => exact.has(key) || key.split(':').slice(1).some(word => named.has(word)));
  db.prepare(`DELETE FROM kv WHERE key ${IN_LIST}`).run(JSON.stringify(keys));

  db.prepare(`DELETE FROM tasks WHERE id ${IN_LIST}`).run(taskList);
  db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  return { conversationIds: [...conversations], taskIds: [...tasks], worktrees, files };
}
