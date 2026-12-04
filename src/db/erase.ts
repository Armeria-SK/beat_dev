import { readdirSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './database.ts';

export interface EraseDeps {
  db: DatabaseSync;
  uploadsDir: string;
  // 長いシェル出力の全文を置くフォルダ（道具の記録の full_ref はこの下のものだけ消す）
  toolOutputsDir: string;
  // 消した会話（と、いっしょに消した振り返りの会話）の id を渡す。動いていた実行の遅れた書き込みが、消した会話を作り直さないようにするための覚え
  markDeleted?: ((ids: string[]) => void) | undefined;
}

export interface EraseResult {
  messages: number;
  uploads: number;
  // いっしょに消した、この会話を材料にした振り返り（記憶の振り返りの会話）の数
  reviews: number;
  files: { removed: number; failed: string[] };
}

const inside = (dir: string, path: string): boolean => { const base = resolve(dir) + sep; return resolve(path).startsWith(base); };

function backgroundLogs(dir: string, ids: ReadonlySet<string>): string[] {
  const name = /^bg-(.+)-\d+-[0-9a-f]{8}\.log$/u;
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter(entry => { const id = name.exec(entry)?.[1]; return id !== undefined && ids.has(id); }).map(entry => join(dir, entry));
}

const IN_LIST = 'IN (SELECT value FROM json_each(?))';
const FEW_IDS = 16;

function idFinder(ids: readonly string[]): (text: string) => boolean {
  if (ids.length <= FEW_IDS) return text => ids.some(id => text.includes(id));
  const byLength = new Map<number, Set<string>>();
  for (const id of ids) {
    const known = byLength.get(id.length);
    if (known) known.add(id); else byLength.set(id.length, new Set([id]));
  }
  return text => {
    for (const [length, set] of byLength) {
      for (let at = 0; at + length <= text.length; at++) if (set.has(text.slice(at, at + length))) return true;
    }
    return false;
  };
}

function endsWithId(key: string, ids: ReadonlySet<string>): boolean {
  for (let at = key.indexOf(':'); at !== -1; at = key.indexOf(':', at + 1)) if (ids.has(key.slice(at + 1))) return true;
  return false;
}

// 会話を消す（元に戻せない）。消すもの: 会話・発言（検索の索引も）・要約と固定の system（会話の行にある）・承認の記録・
// 会話ごとの kv（`<名前>:<会話ID>` の形のもの全部）・待っている振り返り・その会話だけが使う添付・道具の結果の画像（行とファイル）と長い出力の全文ファイル・
// この会話で notify_owner が出した通知（題と本文に会話の内容を写していることがあるため。タスクの実行が出した通知は、残すタスクのものとして残す）。
// 数字だけ残すもの: 実行の記録（会話との結び付きと本文を消す）と道具の記録（種類・結果・時間は残し、入力と出力の本文・結び付きを消す）。
// 残すもの: 記憶・スキルの下書き・その会話から作ったタスク（結び付きだけ外す）。
// この会話を材料にした振り返り（memory_jobs の conversation_id がこの会話の、振り返りの会話）も、同じやり方で消す（発言に、この会話の文が写っているため）。
// 振り返りの記録（memory_jobs）は、会話の ID と返事のメモを消して残す。呼ぶ側が、走っている会話・チャット以外の会話を断り、動いている振り返りを止めておく
export function eraseConversation(deps: EraseDeps, id: string): EraseResult {
  const files: string[] = [];
  let reviewIds: string[] = [];
  const result = transaction(deps.db, (): Omit<EraseResult, 'files'> => {
    const erased = eraseConversationRows(deps, [id], files);
    reviewIds = erased.reviewIds;
    return { messages: erased.messages, uploads: erased.uploads, reviews: reviewIds.length };
  });
  deps.markDeleted?.([id, ...reviewIds]);
  return { ...result, files: removeEraseFiles(files) };
}

// 会話の集まりを消す（呼ぶ側のトランザクションの中で呼ぶ。消すファイルは files に足すだけで、ここでは消さない）。数は、渡された会話の分（いっしょに消す振り返りの会話の分は入れない）
export function eraseConversationRows(deps: EraseDeps, ids: readonly string[], files: string[]): { messages: number; uploads: number; reviewIds: string[] } {
  const { db } = deps;
  const wanted = [...new Set(ids)].filter(id => id !== '');
  if (!wanted.length) return { messages: 0, uploads: 0, reviewIds: [] };
  const list = JSON.stringify(wanted);
  // 振り返りの記録から辿れるものと、振り返りの会話自身が材料として覚えているもの（記録から辿れなくなったものも消す）
  const reviewIds = (db.prepare(`SELECT j.review_conversation_id AS id FROM memory_jobs j JOIN conversations c ON c.id = j.review_conversation_id
      WHERE j.conversation_id ${IN_LIST} AND c.kind = 'task'
      UNION SELECT id FROM conversations WHERE source_conversation_id ${IN_LIST} AND kind = 'task'`).all(list, list) as Array<{ id: string }>).map(r => r.id);
  eraseSet(deps, reviewIds, files);
  db.prepare(`UPDATE memory_jobs SET review_conversation_id = NULL, note = NULL WHERE conversation_id ${IN_LIST}`).run(list);
  db.prepare(`UPDATE research_runs SET source_conversation_id = NULL WHERE source_conversation_id ${IN_LIST}`).run(list);
  return { ...eraseSet(deps, wanted, files), reviewIds };
}

// ファイルは、記録を消したあとで消す。消せなかったものは数えて返す（記録はもう無いので、残った分は孤児のファイル）
export function removeEraseFiles(files: readonly string[]): { removed: number; failed: string[] } {
  const failed: string[] = [];
  let removed = 0;
  for (const file of files) {
    try { rmSync(file, { force: true }); removed++; } catch { failed.push(file); }
  }
  return { removed, failed };
}

function eraseSet(deps: EraseDeps, ids: readonly string[], files: string[]): { messages: number; uploads: number } {
  if (!ids.length) return { messages: 0, uploads: 0 };
  const { db } = deps;
  const list = JSON.stringify(ids);
  const idSet = new Set(ids);
  const mentions = idFinder(ids);
  // この会話の発言に付いていた添付の ID と、道具の結果の画像（imageIds）の ID
  const attachmentIds = new Set<string>();
  const imageIds = new Set<string>();
  const rows = db.prepare(`SELECT parts FROM messages WHERE conversation_id ${IN_LIST} AND role IN ('user', 'tool')`).all(list) as Array<{ parts: string }>;
  for (const row of rows) {
    try {
      const parts = JSON.parse(row.parts) as { attachments?: Array<{ id?: unknown }>; imageIds?: unknown[] };
      for (const a of parts.attachments ?? []) if (typeof a.id === 'string') attachmentIds.add(a.id);
      for (const imageId of parts.imageIds ?? []) if (typeof imageId === 'string') imageIds.add(imageId);
    } catch { }
  }
  const refs = db.prepare(`SELECT full_ref FROM tool_calls WHERE conversation_id ${IN_LIST} AND full_ref IS NOT NULL`).all(list) as Array<{ full_ref: string }>;
  for (const ref of refs) if (inside(deps.toolOutputsDir, ref.full_ref)) files.push(ref.full_ref);
  files.push(...backgroundLogs(deps.toolOutputsDir, idSet));

  const messages = Number(db.prepare(`DELETE FROM messages WHERE conversation_id ${IN_LIST}`).run(list).changes);
  db.prepare(`DELETE FROM approvals WHERE conversation_id ${IN_LIST}`).run(list);
  db.prepare(`UPDATE tool_calls SET conversation_id = NULL, input = '', output_preview = NULL, full_ref = NULL, approval_id = NULL WHERE conversation_id ${IN_LIST}`).run(list);
  db.prepare(`UPDATE engine_runs SET conversation_id = NULL, error_message = NULL WHERE conversation_id ${IN_LIST}`).run(list);
  const keys = (db.prepare('SELECT key FROM kv').all() as Array<{ key: string }>).map(row => row.key).filter(key => endsWithId(key, idSet));
  db.prepare(`DELETE FROM kv WHERE key ${IN_LIST}`).run(JSON.stringify(keys));
  db.prepare(`UPDATE memories SET source_conversation_id = NULL, source_message_id = NULL WHERE source_conversation_id ${IN_LIST}`).run(list);
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_file_events'").get()) db.prepare(`UPDATE memory_file_events SET conversation_id = NULL WHERE conversation_id ${IN_LIST}`).run(list);
  db.prepare(`UPDATE skill_drafts SET conversation_id = NULL WHERE conversation_id ${IN_LIST}`).run(list);
  db.prepare(`UPDATE tasks SET created_in_conversation = NULL WHERE created_in_conversation ${IN_LIST}`).run(list);
  const rewritten: Record<string, string> = {};
  for (const event of db.prepare('SELECT id, content FROM task_events WHERE content IS NOT NULL').all() as Array<{ id: number; content: string }>) {
    if (!mentions(event.content)) continue;
    let content = event.content;
    for (const id of ids) content = content.replaceAll(id, '-');
    rewritten[String(event.id)] = content;
  }
  db.prepare('UPDATE task_events SET content = j.value FROM json_each(?) AS j WHERE task_events.id = CAST(j.key AS INTEGER)').run(JSON.stringify(rewritten));
  db.prepare(`DELETE FROM memory_jobs WHERE conversation_id ${IN_LIST} AND status = 'pending'`).run(list);
  db.prepare(`UPDATE memory_jobs SET conversation_id = NULL, dedup_key = 'deleted:' || id WHERE conversation_id ${IN_LIST}`).run(list);
  db.prepare(`DELETE FROM notifications WHERE substr(dedup_key, 1, 6) = 'owner:' AND link ${IN_LIST}`).run(JSON.stringify(ids.flatMap(id => [`#/c/${id}`, `#/c/${encodeURIComponent(id)}`])));
  const linked = (db.prepare('SELECT id, link FROM notifications WHERE link IS NOT NULL').all() as Array<{ id: number; link: string }>).filter(row => mentions(row.link)).map(row => row.id);
  db.prepare(`UPDATE notifications SET link = NULL WHERE id ${IN_LIST}`).run(JSON.stringify(linked));
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_actions'").get()) {
    for (const ref of db.prepare(`SELECT full_ref FROM pending_actions WHERE conversation_id ${IN_LIST} AND full_ref IS NOT NULL`).all(list) as Array<{ full_ref: string }>) {
      if (inside(deps.toolOutputsDir, ref.full_ref)) files.push(ref.full_ref);
    }
    // 理由の中身（パス・変わったファイル）は消す。ただ beat が閉じた行（stale で理由あり）は、決まった印 'stale' だけ残す（消すと「古くなった（承認できる）」行に見え戻る。closedByBeat）
    db.prepare(`UPDATE pending_actions SET input = '', shown = '', cwd = NULL, reason = '', checks = '[]', state = NULL, files = NULL, output_preview = NULL, full_ref = NULL, reject_reason = CASE WHEN status = 'stale' AND reject_reason IS NOT NULL THEN 'stale' ELSE NULL END WHERE conversation_id ${IN_LIST}`).run(list);
  }

  // 添付は、ほかの会話の発言が使っていなければ消す
  let uploads = 0;
  for (const uploadId of attachmentIds) {
    const used = db.prepare("SELECT 1 FROM messages WHERE role = 'user' AND instr(parts, ?) > 0 LIMIT 1").get(`"id":"${uploadId}"`);
    if (used) continue;
    if (Number(db.prepare('DELETE FROM uploads WHERE id = ?').run(uploadId).changes)) { uploads++; files.push(join(deps.uploadsDir, uploadId)); }
  }
  for (const imageId of imageIds) {
    if (Number(db.prepare('DELETE FROM uploads WHERE id = ?').run(imageId).changes)) { uploads++; files.push(join(deps.uploadsDir, imageId)); }
  }
  db.prepare(`DELETE FROM conversations WHERE id ${IN_LIST}`).run(list);
  return { messages, uploads };
}
