import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { tempDir } from './helpers.ts';

// AR-11b-2: questions takes a kind "guarded" (beat's own question after a runtime Build changed protected files). SQLite cannot change a CHECK, so the table is rebuilt; found by its content

const AT = MIGRATIONS.findIndex(m => typeof m === 'string' && m.includes('CREATE TABLE questions_next'));
const insert = (db: DatabaseSync, kind: string, id?: number) => db.prepare(`INSERT INTO questions (${id === undefined ? '' : 'id, '}task_id, kind, question, options, blocking, created_at) VALUES (${id === undefined ? '' : `${id}, `}'tk', ?, 'q', '["a","b"]', 1, 1)`).run(kind);
const indexes = (db: DatabaseSync): string[] => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'questions' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name);

test('移し替え（AR-11b-2 の questions）: 今までの行は 1 つも欠けず、guarded の種類が入れられ、索引も戻る', t => {
  assert.ok(AT > 0, 'the rebuild migration exists');
  const path = join(tempDir(t), 'beat.db');
  const old = openDatabase(path, MIGRATIONS.slice(0, AT));
  let before: unknown[];
  const kinds = ['ai', 'stuck', 'check_failed', 'submit_refused'];
  try {
    assert.throws(() => insert(old, 'guarded'), /CHECK/u, 'premise: the old table refuses the new kind');
    kinds.forEach((kind, i) => insert(old, kind, 10 + i));
    old.prepare("UPDATE questions SET project_id = 'p', conversation_id = 'c', why = 'w', chosen = 1, acceptance_item = 'A1', status = 'answered', answer = 'b', answer_kind = 'changed', fix_task_id = 'f', tainted = 1, answered_at = 2, category = 'security' WHERE id = 11").run();
    before = old.prepare('SELECT * FROM questions ORDER BY id').all();
  } finally { old.close(); }

  const db = openDatabase(path, MIGRATIONS.slice(0, AT + 1));
  try {
    assert.deepEqual(db.prepare('SELECT * FROM questions ORDER BY id').all(), before, 'every row is copied, column by column');
    assert.deepEqual(indexes(db), ['ix_questions_project', 'ix_questions_status', 'ix_questions_task']);
    insert(db, 'guarded');
    assert.throws(() => insert(db, 'something_else'), /CHECK/u, 'an unknown kind is still refused');
    assert.ok(!(db.prepare("SELECT name FROM sqlite_master WHERE name = 'questions_next'").get()), 'the working table is gone');
  } finally { db.close(); }
});
