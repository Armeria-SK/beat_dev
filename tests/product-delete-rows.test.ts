import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase, transaction } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { LINKED_COLUMNS, PRODUCT_TABLES, purgeProductRows } from '../src/projects/delete.ts';

const X = 'prod-x-000001';
const Y = 'prod-y-000002';
const WORKTREE = { x: 'aaaa1111', y: 'bbbb2222' } as const;
type Tag = 'x' | 'y';
const productOf = (tag: Tag): string => (tag === 'x' ? X : Y);

const X_CONVERSATIONS = ['x-chat', 'x-taskconv', 'x-review', 'x-review-task', 'x-jobreview', 'x-child', 'x-grandchild', 'x-research', 'x-part'];

function ins(db: DatabaseSync, table: string, row: Record<string, string | number | null>): number {
  const columns = Object.keys(row);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row)).lastInsertRowid);
}

function dump(db: DatabaseSync): Record<string, string[]> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '*_fts*' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
  return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row)).sort()]));
}

// 主キーが文字の表（製品・タスク・会話・実行の記録）。入れる順が、残る行の中身に響かない
function namedRows(db: DatabaseSync, tag: Tag, gone = false): void {
  const p = productOf(tag);
  // 消した製品の実行の記録は、数字だけの行として残る（会話との結び付きは、会話を消す決まりが外す）
  for (const [id, conversation] of [[`${tag}-run-main`, `${tag}-chat`], [`${tag}-run-sub`, `${tag}-child`]] as const) {
    ins(db, 'engine_runs', { id, kind: 'chat', conversation_id: gone ? null : conversation, started_at: 1, input_tokens: 100 });
  }
  if (gone) return;
  ins(db, 'projects', { id: p, name: `product ${tag}`, root: 'C:/shared/folder', root_key: 'c:/shared/folder', archived_at: tag === 'x' ? 5 : null, created_at: 1, updated_at: 1 });
  const conversation = (id: string, kind: string, extra: Record<string, string | null> = {}) => ins(db, 'conversations', { id: `${tag}-${id}`, kind, title: `title ${tag}`, created_at: 1, last_message_at: 1, ...extra });
  conversation('chat', 'chat', { project_id: p });
  conversation('taskconv', 'task');
  conversation('review', 'task', { source_conversation_id: `${tag}-chat` });
  conversation('review-task', 'task', { source_task_id: `${tag}-task1` });
  conversation('jobreview', 'task');
  conversation('child', 'task', { parent_run_id: `${tag}-run-main` });
  conversation('grandchild', 'task', { parent_run_id: `${tag}-run-sub` });
  conversation('research', 'task');
  conversation('part', 'task');
  const task = (id: string, extra: Record<string, string | null> = {}) => ins(db, 'tasks', { id: `${tag}-${id}`, title: `task ${tag}`, status: 'done', origin: 'self', project_id: p, created_at: 1, updated_at: 1, ...extra });
  task('task1', { conversation_id: `${tag}-taskconv` });
  task('task2', { parent_id: `${tag}-task1`, spawned_by: `${tag}-task1` });
}

// 主キーが番号の表。残る行の番号がずれないよう、消す製品の行はあとから入れる
function numberedRows(db: DatabaseSync, tag: Tag): void {
  const p = productOf(tag);
  const wt = WORKTREE[tag];
  for (const id of ['chat', 'taskconv', 'review', 'review-task', 'jobreview', 'child', 'grandchild', 'research', 'part']) {
    ins(db, 'messages', { conversation_id: `${tag}-${id}`, role: 'user', text: `text ${tag}`, parts: '{}', created_at: 1 });
  }
  for (const id of ['task1', 'task2']) ins(db, 'task_events', { task_id: `${tag}-${id}`, kind: 'context', actor: 'beat', content: `event ${tag}`, created_at: 1 });
  for (const key of [`task-split:${tag}-task1`, `created:task:${tag}-task2`, `task-notice:${tag}-task1`, `checklist:${tag}-chat`, `plan:${p}`, `plan-built:${p}:${tag}-chat`, `doc-language:${p}`, `scout:sleep:${p}`,
    `worktree-held:${wt}`, `scout:prefix:${wt}`, `scout:fix-tried:${tag}-task1`, `review:upto:${tag}-taskconv`]) {
    ins(db, 'kv', { key, value: `value ${tag}`, updated_at: 1 });
  }
  ins(db, 'acceptance_versions', { project_id: p, version: 1, hash: 'h', content: `content ${tag}`, source: 'build', build_task_id: `${tag}-task1`, created_at: 1 });
  ins(db, 'acceptance_changes', { id: `${tag}-change`, project_id: p, base_version: 1, ops: '[]', conversation_id: `${tag}-chat`, status: 'pending', created_at: 1 });
  ins(db, 'questions', { project_id: p, task_id: `${tag}-task1`, conversation_id: `${tag}-chat`, question: `question ${tag}`, created_at: 1 });
  ins(db, 'questions', { project_id: null, fix_task_id: `${tag}-task2`, question: `question without a product ${tag}`, created_at: 1 });
  const pending = { tool: 'shell_run', input: 'secret', shown: 'secret', kind: 'send', reason: 'why', run_id: `${tag}-run-main`, run_kind: 'chat', status: 'waiting', created_at: 1 };
  ins(db, 'pending_actions', { ...pending, project_id: p, conversation_id: `${tag}-chat`, task_id: `${tag}-task1`, full_ref: `ref-${tag}-1` });
  ins(db, 'pending_actions', { ...pending, project_id: null, conversation_id: `${tag}-taskconv`, full_ref: `ref-${tag}-2` });
  ins(db, 'pending_actions', { ...pending, project_id: null, conversation_id: 'somewhere-else', task_id: `${tag}-task2`, full_ref: null });
  const notice = { kind: 'info', title: `notice ${tag}`, body: 'body', created_at: 1 };
  ins(db, 'notifications', { ...notice, project_id: p, link: '#/settings', dedup_key: 'health:m1' });
  ins(db, 'notifications', { ...notice, project_id: null, link: `#/tasks/${tag}-task1`, dedup_key: `failed:${tag}-task1` });
  ins(db, 'notifications', { ...notice, project_id: null, link: null, dedup_key: `split:${tag}-task2` });
  ins(db, 'notifications', { ...notice, project_id: null, link: `#/c/${tag}-chat?tab=plan`, dedup_key: null });
  ins(db, 'notifications', { ...notice, project_id: null, link: `#/p/${p}`, dedup_key: `project-folder-missing:${p}` });
  ins(db, 'research_runs', { id: `${tag}-research-run`, project_id: p, conversation_id: `${tag}-research`, phase: 'products', mode: 'batch', status: 'done', created_at: 1, parts: JSON.stringify([{ taskId: `${tag}-task2`, conversationId: `${tag}-part`, runId: null, kind: 'search', end: null }]) });
  ins(db, 'research_runs', { id: `${tag}-research-broken`, project_id: p, phase: 'products', mode: 'batch', status: 'failed', created_at: 1, parts: 'not json' });
  ins(db, 'research_items', { research_id: `${tag}-research-run`, kind: 'similar', name_or_label: `item ${tag}` });
  ins(db, 'judge_calls', { run_id: `${tag}-run-main`, run_kind: 'chat', project_id: p, tool: 'shell_run', outcome: 'allow', input_tokens: 7, duration_ms: 3, created_at: 1, detail: `detail ${tag}` });
  ins(db, 'memory_file_events', { project_id: p, name: 'note.md', action: 'create', actor: 'beat', tainted: 0, conversation_id: `${tag}-chat`, created_at: 1 });
  ins(db, 'worktrees', { id: wt, project_id: p, repo: 'C:/shared/folder', task_id: `${tag}-task1`, kind: 'task', path: `C:/worktrees/${wt}`, branch: `beat/${tag}`, base: 'main', state: 'active', created_at: 1, updated_at: 1 });
  ins(db, 'approval_rules', { project_id: p, kind: 'send', tool: 'shell_run', base: 'b', base_key: 'b', keys: '[]', shown: 's', created_at: 1 });
  ins(db, 'file_changes', { project_id: p, conversation_id: `${tag}-chat`, task_id: `${tag}-task1`, path: 'a.txt', action: 'create', size: 1, kept: 1, created_at: 1 });
  ins(db, 'curiosity_items', { topic: `topic ${tag}`, task_id: `${tag}-task1`, created_at: 1, updated_at: 1 });
  ins(db, 'memories', { book: 'notes', content: `memory ${tag}`, origin: 'chat', created_at: 1, updated_at: 1 });
}

// 振り返りの記録。終わったものは結び付きを外して残り、待っているものは消える（消えるものを最後に入れる）
function jobs(db: DatabaseSync, tag: Tag, gone = false): void {
  const job = (row: Record<string, string | null>) => {
    const id = ins(db, 'memory_jobs', { trigger: 'task', dedup_key: `${tag}:${Object.values(row).join('/')}`, status: 'done', created_at: 1, ...(gone ? {} : row) });
    if (gone) db.prepare("UPDATE memory_jobs SET dedup_key = 'deleted:' || id WHERE id = ?").run(id);
  };
  job({ task_id: `${tag}-task1`, review_conversation_id: `${tag}-jobreview`, note: `note ${tag}` });
  job({ conversation_id: `${tag}-chat`, review_conversation_id: `${tag}-review`, note: `note ${tag}` });
  if (!gone) ins(db, 'memory_jobs', { trigger: 'task', dedup_key: `${tag}:pending`, status: 'pending', task_id: `${tag}-task1`, created_at: 1 });
}

// withX = false は「製品 X が初めから無かった」DB。X を消したあとの DB は、これと同じになるはず
function seed(db: DatabaseSync, withX: boolean): void {
  const x = (id: string): string | null => (withX ? id : null);
  namedRows(db, 'x', !withX);
  namedRows(db, 'y');
  ins(db, 'conversations', { id: 'free-chat', kind: 'chat', title: 'no product', created_at: 1, last_message_at: 1 });
  ins(db, 'tasks', { id: 'free-task', title: 'no product', status: 'inbox', origin: 'user', created_at: 1, updated_at: 1 });
  // ほかの製品・製品の無い行から、X の行を指す結び付き（外れるだけで、行は残る）
  ins(db, 'tasks', { id: 'y-child-of-x', title: 'child', status: 'ready', origin: 'self', project_id: Y, parent_id: x('x-task1'), spawned_by: x('x-task2'), conversation_id: x('x-taskconv'), created_at: 1, updated_at: 1 });
  ins(db, 'tasks', { id: 'free-child-of-x', title: 'child', status: 'ready', origin: 'self', parent_id: x('x-task2'), created_at: 1, updated_at: 1 });
  if (withX) ins(db, 'tasks', { id: 'x-child-of-y', title: 'child', status: 'ready', origin: 'self', project_id: X, parent_id: 'y-task1', spawned_by: 'y-task1', conversation_id: 'y-chat', created_at: 1, updated_at: 1 });

  numberedRows(db, 'y');
  ins(db, 'messages', { conversation_id: 'free-chat', role: 'user', text: 'free', parts: '{}', created_at: 1 });
  for (const key of ['calibration:m1', 'worker:paused', `worktree-held:${WORKTREE.x}0`, `scout:other:${WORKTREE.x}`, 'checklist:xx-chat', 'checklist:x-chat-2', `plan:${X}-old`, 'x-chat', X]) ins(db, 'kv', { key, value: '1', updated_at: 1 });
  ins(db, 'acceptance_versions', { project_id: Y, version: 2, hash: 'h', content: 'c', source: 'build', build_task_id: x('x-task1'), created_at: 1 });
  ins(db, 'acceptance_changes', { id: 'y-change-linked', project_id: Y, base_version: 1, ops: '[]', conversation_id: x('x-chat'), status: 'pending', created_at: 1 });
  ins(db, 'questions', { project_id: Y, task_id: x('x-task1'), fix_task_id: x('x-task2'), conversation_id: x('x-chat'), question: 'question of y that points at x', created_at: 1 });
  ins(db, 'pending_actions', { tool: 'shell_run', input: 'i', shown: 's', kind: 'send', reason: 'why', run_id: 'y-run', run_kind: 'chat', status: 'waiting', created_at: 1, project_id: Y, conversation_id: 'y-chat', task_id: x('x-task1'), full_ref: 'ref-y-linked' });
  ins(db, 'notifications', { kind: 'info', title: 'of y', project_id: Y, link: '#/tasks/y-task1', dedup_key: 'failed:y-task1', created_at: 1 });
  ins(db, 'notifications', { kind: 'info', title: 'near miss', project_id: null, link: '#/tasks/x-task10', dedup_key: 'failed:xx-task1', created_at: 1 });
  ins(db, 'research_runs', { id: 'y-research-linked', project_id: Y, conversation_id: x('x-chat'), phase: 'products', mode: 'batch', status: 'done', created_at: 1 });
  ins(db, 'worktrees', { id: 'cccc3333', project_id: Y, repo: 'C:/shared/folder', task_id: x('x-task1'), proposal_id: x('x-task2'), kind: 'fix', path: 'C:/worktrees/cccc3333', branch: 'beat/y-linked', base: 'main', state: 'active', created_at: 1, updated_at: 1 });
  ins(db, 'file_changes', { project_id: Y, conversation_id: x('x-chat'), task_id: x('x-task1'), path: 'b.txt', action: 'create', size: 1, kept: 1, created_at: 1 });
  ins(db, 'curiosity_items', { topic: 'linked', task_id: x('x-task2'), created_at: 1, updated_at: 1 });
  jobs(db, 'y');
  ins(db, 'memory_jobs', { trigger: 'idle', dedup_key: 'y:review-linked', status: 'done', conversation_id: 'y-chat', review_conversation_id: x('x-review'), created_at: 1 });

  if (withX) {
    numberedRows(db, 'x');
    ins(db, 'task_events', { task_id: 'x-child-of-y', kind: 'context', actor: 'beat', content: 'child', created_at: 1 });
    jobs(db, 'x');
    ins(db, 'memory_jobs', { trigger: 'task', dedup_key: 'x:review-is-of-y', status: 'pending', task_id: 'x-task1', review_conversation_id: 'y-chat', created_at: 1 });
  } else {
    // X が残す、数字だけの行（結び付きと本文は無い）と、X の行より前に入っていた記憶
    ins(db, 'judge_calls', { run_id: 'x-run-main', run_kind: 'chat', project_id: null, tool: 'shell_run', outcome: 'allow', input_tokens: 7, duration_ms: 3, created_at: 1, detail: null });
    ins(db, 'curiosity_items', { topic: 'topic x', task_id: null, created_at: 1, updated_at: 1 });
    ins(db, 'memories', { book: 'notes', content: 'memory x', origin: 'chat', created_at: 1, updated_at: 1 });
    jobs(db, 'x', true);
  }
}

// 会話を消す決まり（src/db/erase.ts）の小さな代役。本物との組み合わせは、ルートのテストで見る
function eraseStub(db: DatabaseSync, seen: string[][] = []): (ids: readonly string[], files: string[]) => void {
  return (ids, files) => {
    seen.push([...ids]);
    const list = JSON.stringify(ids);
    files.push('from-erase');
    db.prepare('DELETE FROM messages WHERE conversation_id IN (SELECT value FROM json_each(?))').run(list);
    db.prepare('UPDATE engine_runs SET conversation_id = NULL WHERE conversation_id IN (SELECT value FROM json_each(?))').run(list);
    db.prepare("UPDATE memory_jobs SET conversation_id = NULL, review_conversation_id = NULL, note = NULL, dedup_key = 'deleted:' || id WHERE conversation_id IN (SELECT value FROM json_each(?))").run(list);
    db.prepare('DELETE FROM conversations WHERE id IN (SELECT value FROM json_each(?))').run(list);
  };
}

function open(t: { after: (fn: () => void) => void }): DatabaseSync {
  const db = openDatabase(':memory:', MIGRATIONS);
  t.after(() => db.close());
  return db;
}

test('漏れ止め: project_id の列を持つ表と、会話・タスクを指す列は、全部 PRODUCT_TABLES・LINKED_COLUMNS にある', t => {
  const db = open(t);
  const columns = db.prepare("SELECT m.name AS tbl, p.name AS col FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.name NOT GLOB '*_fts*'").all() as Array<{ tbl: string; col: string }>;
  assert.deepEqual(columns.filter(c => c.col === 'project_id').map(c => c.tbl).sort(), Object.keys(PRODUCT_TABLES).sort());
  // 実行の id（run_id・parent_run_id）と好奇心の番号（curiosity_id）は、消す集まりの id ではないので数えない
  const linkName = /(^|_)(conversation|task|proposal)_id$|^created_in_conversation$|^parent_id$|^spawned_by$/u;
  assert.deepEqual(columns.filter(c => linkName.test(c.col)).map(c => `${c.tbl}.${c.col}`).sort(), LINKED_COLUMNS.map(l => `${l.table}.${l.column}`).sort());
  assert.equal(new Set(LINKED_COLUMNS.map(l => `${l.table}.${l.column}`)).size, LINKED_COLUMNS.length);
  const nullable = new Set((db.prepare('SELECT m.name AS tbl, p.name AS col FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = \'table\' AND p."notnull" = 0').all() as Array<{ tbl: string; col: string }>).map(c => `${c.tbl}.${c.col}`));
  for (const link of LINKED_COLUMNS) if (link.then === 'null' || link.then === 'job') assert.ok(nullable.has(`${link.table}.${link.column}`), `${link.table}.${link.column} can be set to NULL`);
});

test('製品 X を消すと、DB は「X が初めから無かった」DB と同じになる（同じフォルダの製品 Y・製品の無い行は、X を指す結び付きが外れるだけ）', t => {
  const db = open(t);
  const never = open(t);
  seed(db, true);
  seed(never, false);
  const before = dump(db);
  const seen: string[][] = [];

  const result = transaction(db, () => purgeProductRows({ db, eraseConversations: eraseStub(db, seen) }, X));

  const after = dump(db);
  assert.deepEqual(after, dump(never));
  assert.notDeepEqual(after, before);
  assert.deepEqual(seen.map(ids => [...ids].sort()), [[...X_CONVERSATIONS].sort()], '会話を消す決まりには、X の会話だけを 1 回で渡す');
  assert.deepEqual([...result.conversationIds].sort(), [...X_CONVERSATIONS].sort());
  assert.equal(seen.flat().includes('y-chat'), false, 'X のタスク・振り返りの記録が指していても、ほかの製品の会話は消す集まりに入れない');
  assert.deepEqual(db.prepare("SELECT project_id FROM conversations WHERE id = 'y-chat'").all().map(row => ({ ...row })), [{ project_id: Y }]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = 'y-chat'").get() as { n: number }).n, 1);
  assert.deepEqual([...result.taskIds].sort(), ['x-child-of-y', 'x-task1', 'x-task2']);
  assert.deepEqual(result.worktrees, [{ id: WORKTREE.x, path: `C:/worktrees/${WORKTREE.x}`, branch: 'beat/x' }]);
  assert.deepEqual([...result.files].sort(), ['from-erase', 'ref-x-1', 'ref-x-2']);

  // 「同じ」だけに頼らず、残る・消えるをじかに見る
  const column = (sql: string) => (db.prepare(sql).all() as Array<{ v: string | number | null }>).map(r => r.v);
  assert.deepEqual(column('SELECT id AS v FROM projects'), [Y]);
  assert.deepEqual(column('SELECT id AS v FROM tasks ORDER BY id'), ['free-child-of-x', 'free-task', 'y-child-of-x', 'y-task1', 'y-task2']);
  assert.deepEqual(column("SELECT parent_id AS v FROM tasks WHERE id IN ('y-child-of-x', 'free-child-of-x', 'y-task2') ORDER BY id"), [null, null, 'y-task1']);
  assert.deepEqual(column('SELECT id AS v FROM worktrees ORDER BY id'), [WORKTREE.y, 'cccc3333']);
  assert.deepEqual(column('SELECT project_id AS v FROM approval_rules'), [Y]);
  assert.deepEqual(column('SELECT project_id AS v FROM judge_calls ORDER BY id'), [Y, null]);
  assert.deepEqual(column('SELECT detail AS v FROM judge_calls ORDER BY id'), ['detail y', null]);
  assert.deepEqual(column('SELECT input_tokens AS v FROM judge_calls ORDER BY id'), [7, 7]);
  assert.deepEqual(column('SELECT content AS v FROM memories ORDER BY id'), ['memory y', 'memory x']);
  assert.deepEqual(column('SELECT key AS v FROM kv').filter(key => !/y-|bbbb/u.test(String(key))).sort(), ['calibration:m1', 'checklist:x-chat-2', 'checklist:xx-chat', `plan:${X}-old`, X, `scout:other:${WORKTREE.x}`, 'worker:paused', `worktree-held:${WORKTREE.x}0`, 'x-chat'].sort());
  assert.deepEqual(column('SELECT COUNT(*) AS v FROM questions'), [3]);
  assert.deepEqual(column("SELECT full_ref AS v FROM pending_actions WHERE full_ref LIKE 'ref-y%' ORDER BY id"), ['ref-y-1', 'ref-y-2', 'ref-y-linked']);
  const text = JSON.stringify(Object.fromEntries(Object.entries(after).filter(([name]) => name !== 'kv' && name !== 'notifications')));
  for (const id of [X, 'x-task', 'x-chat', WORKTREE.x, ...X_CONVERSATIONS]) assert.equal(text.includes(id), false, `${id} is gone from every table`);
});

test('断る: トランザクションの外・無い製品・形の合わない id・照らせない id は、何も変えずに投げる。途中で投げると全部戻る', t => {
  const db = open(t);
  seed(db, true);
  const before = dump(db);
  const purge = (id: string, erase = eraseStub(db)) => transaction(db, () => purgeProductRows({ db, eraseConversations: erase }, id));

  assert.throws(() => purgeProductRows({ db, eraseConversations: eraseStub(db) }, X), /transaction/u);
  assert.throws(() => purge('no-such-product'), /no such product/u);
  assert.throws(() => purge('x'), /bad product id/u);
  assert.throws(() => purge(`${X}%`), /bad product id/u);
  assert.deepEqual(dump(db), before);

  assert.throws(() => purge(X, () => { throw new Error('erase failed'); }), /erase failed/u);
  assert.deepEqual(dump(db), before, '会話を消す決まりが投げたら、先に消した行も戻る');
  assert.throws(() => purge(X, () => undefined), /left a conversation/u);
  assert.deepEqual(dump(db), before, '会話が残っていたら、製品の行は消さない');

  ins(db, 'tasks', { id: 'x:odd', title: 'odd id', status: 'inbox', origin: 'self', project_id: X, created_at: 1, updated_at: 1 });
  const withOdd = dump(db);
  assert.throws(() => purge(X), /cannot be matched safely/u);
  assert.deepEqual(dump(db), withOdd);
});

function counting(db: DatabaseSync): { db: DatabaseSync; executed: string[] } {
  const executed: string[] = [];
  const spy = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      if (key !== 'prepare') return value.bind(target);
      return (sql: string) => {
        const statement = target.prepare(sql);
        return new Proxy(statement, {
          get(inner, method) {
            const member = Reflect.get(inner, method);
            if (typeof member !== 'function') return member;
            const counted = method === 'get' || method === 'all' || method === 'run';
            return (...args: unknown[]) => { if (counted) executed.push(sql); return member.apply(inner, args); };
          },
        });
      };
    },
  });
  return { db: spy, executed };
}

test('実行する SQL の文の数は、タスク 1 つでも 300 でも同じ', t => {
  const run = (count: number): number => {
    const db = open(t);
    ins(db, 'projects', { id: X, name: 'x', root: 'r', root_key: 'r', archived_at: 5, created_at: 1, updated_at: 1 });
    for (let i = 0; i < count; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      ins(db, 'conversations', { id: `c-${id}`, kind: 'task', created_at: 1, last_message_at: 1 });
      ins(db, 'tasks', { id, title: 't', status: 'done', origin: 'self', project_id: X, conversation_id: `c-${id}`, created_at: 1, updated_at: 1 });
      ins(db, 'task_events', { task_id: id, kind: 'context', actor: 'beat', content: 'e', created_at: 1 });
      ins(db, 'kv', { key: `task-split:${id}`, value: '1', updated_at: 1 });
      ins(db, 'notifications', { kind: 'info', title: 'n', link: `#/tasks/${id}`, created_at: 1 });
      ins(db, 'questions', { task_id: id, question: 'q', created_at: 1 });
    }
    const spy = counting(db);
    const result = transaction(db, () => purgeProductRows({ db: spy.db, eraseConversations: eraseStub(db) }, X));
    assert.equal(result.taskIds.length, count);
    for (const table of ['projects', 'tasks', 'task_events', 'kv', 'notifications', 'questions', 'conversations']) {
      assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
    }
    return spy.executed.length;
  };
  const single = run(1);
  assert.ok(single > 0);
  assert.equal(run(300), single);
});
