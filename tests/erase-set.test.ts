import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase, transaction } from '../src/db/database.ts';
import { eraseConversation, eraseConversationRows, removeEraseFiles, type EraseDeps } from '../src/db/erase.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { tempDir } from './helpers.ts';

// 会話の id は UUID とは限らない（画面が決める id もある）
const A = 'chat_alpha';
const B = '0b0b0b0b-1111-4222-8333-444444444444';
const C = 'web-ui-7';
const OTHER = 'chat_other';
const REVIEW_A = 'review-of-alpha';
const REVIEW_B = 'review-of-b';
const REVIEW_OTHER = 'review-of-other';

function dump(db: DatabaseSync): Record<string, unknown[]> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '*_fts*' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);
  return Object.fromEntries(tables.map(name => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

function conversation(db: DatabaseSync, id: string, kind: 'chat' | 'task' = 'chat', source: string | null = null): void {
  db.prepare('INSERT INTO conversations (id, kind, title, created_at, last_message_at, source_conversation_id) VALUES (?, ?, ?, 1, 1, ?)').run(id, kind, `title ${id}`, source);
}

function message(db: DatabaseSync, conversationId: string, role: 'user' | 'assistant' | 'tool', parts: object): void {
  db.prepare('INSERT INTO messages (conversation_id, run_id, role, text, parts, created_at) VALUES (?, ?, ?, ?, ?, 1)').run(conversationId, `run-${conversationId}`, role, `text of ${conversationId}`, JSON.stringify(parts));
}

function upload(db: DatabaseSync, dir: string, id: string): void {
  db.prepare("INSERT INTO uploads (id, name, mime, kind, size, sha256, created_at) VALUES (?, 'f.txt', 'text/plain', 'text', 1, 'h', 1)").run(id);
  writeFileSync(join(dir, 'uploads', id), id);
}

const attach = (...ids: string[]) => ({ role: 'user', content: 'x', attachments: ids.map(id => ({ id, name: 'f.txt', kind: 'text' })) });

function seedFiles(dir: string): void {
  for (const name of ['uploads', 'out']) mkdirSync(join(dir, name), { recursive: true });
  for (const name of ['shell-a.txt', 'shell-other.txt', 'pending-b.txt', `bg-${A}-12-deadbeef.log`, `bg-${B}-3-0badcafe.log`, `bg-${OTHER}-12-deadbeef.log`, `bg-${A}x-12-deadbeef.log`, 'bg-unrelated.log']) writeFileSync(join(dir, 'out', name), name);
}

function seed(db: DatabaseSync, dir: string): void {
  seedFiles(dir);
  const out = (name: string) => join(dir, 'out', name);
  for (const id of [A, B, C, OTHER]) conversation(db, id);
  conversation(db, REVIEW_A, 'task', A);
  conversation(db, REVIEW_B, 'task');
  conversation(db, REVIEW_OTHER, 'task', OTHER);
  for (const id of ['up-only-a', 'up-a-and-b', 'up-a-and-other', 'up-review-and-a', 'up-review-only', 'img-c', 'img-review']) upload(db, dir, id);
  message(db, A, 'user', attach('up-only-a', 'up-a-and-b', 'up-a-and-other', 'up-review-and-a'));
  message(db, A, 'assistant', { role: 'assistant', content: 'ok' });
  message(db, B, 'user', attach('up-a-and-b'));
  message(db, C, 'tool', { role: 'tool', content: 'shot', imageIds: ['img-c'] });
  message(db, OTHER, 'user', attach('up-a-and-other'));
  message(db, REVIEW_A, 'user', attach('up-review-and-a', 'up-review-only'));
  message(db, REVIEW_A, 'tool', { role: 'tool', content: 'shot', imageIds: ['img-review'] });
  message(db, REVIEW_B, 'user', { role: 'user', content: `copied from ${B}` });
  message(db, REVIEW_OTHER, 'user', { role: 'user', content: 'other review' });

  const job = db.prepare('INSERT INTO memory_jobs (trigger, dedup_key, conversation_id, status, review_conversation_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)');
  job.run('idle', `idle:${A}:1`, A, 'pending', null, null);
  job.run('idle', `idle:${A}:2`, A, 'done', REVIEW_A, `note about ${A}`);
  job.run('idle', `idle:${B}:2`, B, 'done', REVIEW_B, 'note about b');
  job.run('idle', `idle:${OTHER}:2`, OTHER, 'done', REVIEW_OTHER, 'note about other');
  job.run('idle', `idle:${OTHER}:3`, OTHER, 'pending', null, null);

  for (const id of [A, B, C, OTHER, REVIEW_A]) {
    db.prepare("INSERT INTO engine_runs (id, kind, conversation_id, started_at, error_message) VALUES (?, 'chat', ?, 1, ?)").run(`run-${id}`, id, `error in ${id}`);
    db.prepare("INSERT INTO approvals (id, run_id, conversation_id, tool, input, input_hash, reasons, status, created_at, expires_at) VALUES (?, ?, ?, 'shell_run', '{}', 'h', '[]', 'approved', 1, 2)").run(`ap-${id}`, `run-${id}`, id);
  }
  const call = db.prepare("INSERT INTO tool_calls (id, run_id, conversation_id, tool, input, decision, decided_by, output_preview, full_ref, created_at) VALUES (?, ?, ?, 'shell_run', 'secret input', 'allow', 'builtin', 'secret output', ?, 1)");
  call.run('tc-a', `run-${A}`, A, out('shell-a.txt'));
  call.run('tc-a-outside', `run-${A}`, A, join(dir, 'elsewhere.txt'));
  call.run('tc-other', `run-${OTHER}`, OTHER, out('shell-other.txt'));

  for (const key of [`checklist:${A}`, `review:upto:${B}`, `reply-language:${C}`, `checklist:${REVIEW_A}`, `checklist:${OTHER}`, `checklist:${A}:tail`, `checklist:x${A}`, A, 'calibration:m1']) {
    db.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, 1)').run(key, '1');
  }

  db.prepare("INSERT INTO memories (book, content, origin, source_conversation_id, source_message_id, created_at, updated_at) VALUES ('notes', 'kept', 'chat', ?, 1, 1, 1)").run(A);
  db.prepare("INSERT INTO memories (book, content, origin, source_conversation_id, source_message_id, created_at, updated_at) VALUES ('notes', 'kept too', 'chat', ?, 1, 1, 1)").run(OTHER);
  db.prepare("INSERT INTO skill_drafts (name, description, body, conversation_id, created_at) VALUES ('s', 'd', 'b', ?, 1)").run(B);
  db.prepare("INSERT INTO skill_drafts (name, description, body, conversation_id, created_at) VALUES ('s2', 'd', 'b', ?, 1)").run(OTHER);
  db.prepare("INSERT INTO memory_file_events (project_id, name, action, actor, tainted, conversation_id, created_at) VALUES ('proj-1', 'n', 'create', 'beat', 0, ?, 1)").run(C);
  db.prepare("INSERT INTO memory_file_events (project_id, name, action, actor, tainted, conversation_id, created_at) VALUES ('proj-1', 'n', 'update', 'beat', 0, ?, 1)").run(OTHER);
  db.prepare("INSERT INTO research_runs (id, project_id, phase, mode, status, created_at, source_conversation_id) VALUES ('r-c', 'proj-1', 'products', 'batch', 'done', 1, ?)").run(C);
  db.prepare("INSERT INTO research_runs (id, project_id, phase, mode, status, created_at, source_conversation_id) VALUES ('r-other', 'proj-1', 'products', 'batch', 'done', 1, ?)").run(OTHER);

  const task = db.prepare("INSERT INTO tasks (id, title, status, origin, created_in_conversation, created_at, updated_at) VALUES (?, 't', 'inbox', 'self', ?, 1, 1)");
  task.run('task-from-a', A);
  task.run('task-from-other', OTHER);
  const event = db.prepare("INSERT INTO task_events (task_id, kind, actor, content, created_at) VALUES (?, 'context', 'beat', ?, 1)");
  event.run('task-from-a', `created in ${A}, sent again from ${C} and ${A}`);
  event.run('task-from-a', `mentions the review ${REVIEW_A}`);
  event.run('task-from-other', `created in ${OTHER}`);
  event.run('task-from-other', null);

  const notice = db.prepare("INSERT INTO notifications (kind, title, body, link, dedup_key, created_at) VALUES ('info', 't', 'b', ?, ?, 1)");
  notice.run(`#/c/${A}`, 'owner:1');
  notice.run(`#/c/${encodeURIComponent(B)}`, 'owner:2');
  notice.run(`#/c/${C}`, 'task:9');
  notice.run(`#/c/${C}?tab=plan`, 'owner:3');
  notice.run(`#/c/${OTHER}`, 'owner:4');
  notice.run(null, 'owner:5');

  const pending = db.prepare("INSERT INTO pending_actions (tool, input, shown, cwd, kind, reason, run_id, run_kind, conversation_id, status, reject_reason, full_ref, created_at) VALUES ('shell_run', 'secret', 'secret', 'cwd', 'send', 'why', 'run', 'chat', ?, ?, ?, ?, 1)");
  pending.run(B, 'stale', 'File changed', out('pending-b.txt'));
  pending.run(B, 'rejected', 'Owner said no', null);
  pending.run(OTHER, 'stale', 'File changed elsewhere', out('shell-other.txt'));
}

const listing = (dir: string): string[] => ['uploads', 'out'].flatMap(name => readdirSync(join(dir, name)).map(file => `${name}/${file}`)).sort();

function restoreFiles(dir: string, names: readonly string[]): void {
  for (const name of names) writeFileSync(join(dir, name), 'restored');
}

test('集まりで 1 回消した DB は、1 つずつ eraseConversation で消した DB と全部の表で同じ。消すファイルも同じ。渡していない会話のものは残る', t => {
  const dir = tempDir(t);
  const one = openDatabase(':memory:', MIGRATIONS);
  const set = openDatabase(':memory:', MIGRATIONS);
  t.after(() => { one.close(); set.close(); });
  seed(one, dir);
  seed(set, dir);
  assert.deepEqual(dump(set), dump(one), '前提: 種は同じ');
  const before = listing(dir);
  const deps = (db: DatabaseSync): EraseDeps => ({ db, uploadsDir: join(dir, 'uploads'), toolOutputsDir: join(dir, 'out') });

  const marked: string[][] = [];
  const results = [A, B, C].map(id => eraseConversation({ ...deps(one), markDeleted: ids => marked.push(ids) }, id));
  const afterOne = listing(dir);
  const removedOne = before.filter(name => !afterOne.includes(name));
  restoreFiles(dir, removedOne);
  assert.deepEqual(listing(dir), before);

  const files: string[] = [];
  const erased = transaction(set, () => eraseConversationRows(deps(set), [A, B, C], files));
  assert.deepEqual(listing(dir), before, '行を消すあいだは、ファイルに触らない');
  const removal = removeEraseFiles(files);
  const afterSet = listing(dir);

  assert.deepEqual(dump(set), dump(one));
  assert.deepEqual(before.filter(name => !afterSet.includes(name)), removedOne);
  assert.deepEqual(removal, { removed: files.length, failed: [] });
  assert.equal(erased.messages, results.reduce((sum, r) => sum + r.messages, 0));
  assert.equal(erased.uploads, results.reduce((sum, r) => sum + r.uploads, 0));
  assert.deepEqual([...erased.reviewIds].sort(), [REVIEW_A, REVIEW_B]);
  assert.deepEqual(marked, [[A, REVIEW_A], [B, REVIEW_B], [C]]);
  assert.deepEqual(results.map(r => r.reviews), [1, 1, 0]);

  // 同じであることだけでは「どちらも何もしない」を見逃すので、消えたもの・残ったものをじかに見る
  const ids = (sql: string) => (set.prepare(sql).all() as Array<{ v: string | number | null }>).map(r => r.v);
  assert.deepEqual(ids('SELECT id AS v FROM conversations ORDER BY id'), [OTHER, REVIEW_OTHER]);
  assert.deepEqual(ids('SELECT DISTINCT conversation_id AS v FROM messages ORDER BY 1'), [OTHER, REVIEW_OTHER]);
  assert.deepEqual(ids('SELECT key AS v FROM kv ORDER BY key'), ['calibration:m1', A, `checklist:${A}:tail`, `checklist:${OTHER}`, `checklist:x${A}`].sort());
  assert.deepEqual(ids('SELECT id AS v FROM uploads ORDER BY id'), ['up-a-and-other']);
  assert.deepEqual(ids('SELECT content AS v FROM task_events ORDER BY id'), ['created in -, sent again from - and -', 'mentions the review -', `created in ${OTHER}`, null]);
  assert.deepEqual(ids('SELECT link AS v FROM notifications ORDER BY id'), [null, null, `#/c/${OTHER}`, null]);
  assert.deepEqual(ids('SELECT dedup_key AS v FROM notifications ORDER BY id'), ['task:9', 'owner:3', 'owner:4', 'owner:5']);
  assert.deepEqual(ids('SELECT source_conversation_id AS v FROM research_runs ORDER BY id'), [null, OTHER]);
  assert.deepEqual(ids('SELECT conversation_id AS v FROM memory_jobs ORDER BY id'), [null, null, OTHER, OTHER]);
  assert.deepEqual(ids('SELECT reject_reason AS v FROM pending_actions ORDER BY id'), ['stale', null, 'File changed elsewhere']);
  assert.deepEqual(ids('SELECT conversation_id AS v FROM tool_calls ORDER BY id'), [null, null, OTHER]);
  assert.deepEqual(afterSet, ['out/bg-unrelated.log', `out/bg-${A}x-12-deadbeef.log`, `out/bg-${OTHER}-12-deadbeef.log`, 'out/shell-other.txt', 'uploads/up-a-and-other'].sort());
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

function seedMany(db: DatabaseSync, count: number): string[] {
  const ids = Array.from({ length: count }, (_, i) => i % 2 ? `conv-${String(i).padStart(4, '0')}` : `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  db.prepare("INSERT INTO tasks (id, title, status, origin, created_at, updated_at) VALUES ('keeper', 't', 'inbox', 'self', 1, 1)").run();
  for (const id of [...ids, 'bystander']) {
    conversation(db, id);
    message(db, id, 'user', { role: 'user', content: 'hello' });
    db.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, 1)').run(`checklist:${id}`, '1');
    db.prepare("INSERT INTO task_events (task_id, kind, actor, content, created_at) VALUES ('keeper', 'context', 'beat', ?, 1)").run(`sent from ${id}.`);
    db.prepare("INSERT INTO notifications (kind, title, link, dedup_key, created_at) VALUES ('info', 't', ?, ?, 1)").run(`#/c/${id}?x=1`, `task:${id}`);
  }
  return ids;
}

test('実行する SQL の文の数は、会話 1 つでも 200 でも同じ。200 の結果は 1 つずつ消した結果と同じ', t => {
  const dir = tempDir(t);
  const run = (count: number): { executed: number; dump: Record<string, unknown[]> } => {
    const db = openDatabase(':memory:', MIGRATIONS);
    t.after(() => db.close());
    const ids = seedMany(db, count);
    const spy = counting(db);
    transaction(db, () => eraseConversationRows({ db: spy.db, uploadsDir: dir, toolOutputsDir: dir }, ids, []));
    return { executed: spy.executed.length, dump: dump(db) };
  };
  const single = run(1);
  const many = run(200);
  assert.ok(single.executed > 0);
  assert.equal(many.executed, single.executed);

  const one = openDatabase(':memory:', MIGRATIONS);
  t.after(() => one.close());
  for (const id of seedMany(one, 200)) eraseConversation({ db: one, uploadsDir: dir, toolOutputsDir: dir }, id);
  assert.deepEqual(many.dump, dump(one));
  assert.deepEqual(many.dump['conversations']!.map(row => (row as { id: string }).id), ['bystander']);
  assert.deepEqual(many.dump['kv']!.map(row => (row as { key: string }).key), ['checklist:bystander']);
  assert.equal(many.dump['task_events']!.filter(row => (row as { content: string }).content === 'sent from -.').length, 200);
  assert.equal(many.dump['notifications']!.filter(row => (row as { link: string | null }).link === null).length, 200);
});
