import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { KV } from '../db/kv.ts';
import { LocalizedError, type MessageParams } from '../shared/messages/define.ts';
import { planText, type PlanMessageKey } from '../shared/messages/plans.ts';
import { stripHidden } from '../shared/plain-text.ts';
import { estimateTextTokens, prefixLength } from '../engine/tokens.ts';
import { redactSecrets, sanitizeModelInputText } from '../shared/redaction.ts';
import { projectDir } from './store.ts';

export const PLAN_FILE = 'plan.md';
export const CONVERSATION_PLANS = 'conversation-plans';
export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const PLAN_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.md$/u;
const PLAN_HOPS = 8;
export const PLAN_MAX_CHARS = 64_000;
export const PLAN_BACKUPS = 20;
const BACKUP_NAME = /^plan-\d+-[0-9a-f]+(?:-(ai|owner|outside))?\.md$/u;
const CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/gu;
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const AUTHORS: ReadonlySet<string> = new Set(['ai', 'owner', 'outside']);

export type PlanAuthor = 'ai' | 'owner';

export interface PlanMeta { hash: string; updatedAt: number; by: PlanAuthor; tainted: boolean; conversationId: string | null; runId: string | null; reviewedAt?: number }

export interface PlanView { content: string | null; hash: string | null; updated_at: number | null; updated_by: PlanAuthor | 'outside' | null; tainted: boolean }

export interface PlanHistoryEntry { n: number; title: string; hash: string; updated_at: number | null; updated_by: PlanAuthor | 'outside'; tainted: boolean; built_hash: string; build_task_id: string | null; ended_at: number }

interface Sealing { n: number; builtHash: string; taskId: string | null }

export interface PlanIo {
  writeFileSync?: (path: string, data: string) => void;
  renameSync?: (from: string, to: string) => void;
  archived?: (projectId: string) => boolean;
  buildOpen?: (projectId: string, taskId: string | null) => boolean;
}

export class PlanError extends LocalizedError<PlanMessageKey> {
  constructor(code: PlanMessageKey, params?: MessageParams) { super(planText, code, params); }
}

export const planHash = (content: string): string => createHash('sha256').update(content).digest('hex');

export function planTitle(content: string): string {
  const line = /^#{1,6}[ \t]+(.+)$/mu.exec(content)?.[1] ?? content.split(/\r?\n/u).find(text => text.trim()) ?? '';
  return [...line.trim()].slice(0, 80).join('');
}

export function cleanPlan(raw: string): string {
  const content = stripHidden(raw).replace(CONTROLS, '');
  if (content.length > PLAN_MAX_CHARS) throw new PlanError('too_long', { max: PLAN_MAX_CHARS });
  if (sanitizeModelInputText(content).redaction_count > 0) throw new PlanError('secret');
  return content;
}

const GIST_HEAD_SHARE = 0.7;
const GIST_HEADING_CHARS = 80;
const GIST_LATER = 'Later sections:';

interface MarkNode {
  type: string;
  children?: MarkNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
  identifier?: string;
  alt?: string | null;
  depth?: number;
}
const MARKDOWN = unified().use(remarkParse).use(remarkGfm);
// 行の頭の入れ子（引用の >・リストの印・字下げ）が深い計画書は、解析に数秒〜数十秒と数百 MB かかり、深すぎると投げる（> 64,000 個で 5.5 秒・490 MB、「1. 」21,000 個で 30 秒）。
// 行の頭の >・リストの印・空白が 256 個を超える行があれば、解析せずに要点を空にする（256 個までなら、64,000 文字をその行で埋めても、> は 0.2 秒以下、「1. 」は 0.7 秒、「- 」は 1.7 秒ほど）
const DEEP_NESTING = /^(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])(?=[ \t])){257}/mu;
const SHOWN_AS_WRITTEN = new Set(['text', 'inlineCode']);
const NEVER_SHOWN = new Set(['html', 'definition']);
const GAP_LETTERS = /\[[xX]\]|\p{L}+/gu;
const CODE_FENCE = /^(`{3,}|~{3,})[^\n]*/u;

function spanOf(node: MarkNode): [number, number] {
  const from = node.position?.start.offset;
  const to = node.position?.end.offset;
  if (from === undefined || to === undefined || to < from) throw new Error('markdown node without a place');
  return [from, to];
}

function each(node: MarkNode, visit: (node: MarkNode) => boolean): void {
  if (visit(node)) for (const child of node.children ?? []) each(child, visit);
}

function shownToOwner(source: string): string {
  const tree = MARKDOWN.parse(source) as unknown as MarkNode;
  const notes = new Map<string, MarkNode>();
  const noteKey = (node: MarkNode): string => String(node.identifier).toUpperCase();
  each(tree, node => {
    if (node.type === 'footnoteDefinition' && !notes.has(noteKey(node))) notes.set(noteKey(node), node);
    return true;
  });
  const shownNotes = new Set<MarkNode>();
  const follow = (node: MarkNode): boolean => {
    if (node.type === 'footnoteDefinition' || NEVER_SHOWN.has(node.type)) return false;
    const note = node.type === 'footnoteReference' ? notes.get(noteKey(node)) : undefined;
    if (note && !shownNotes.has(note)) {
      shownNotes.add(note);
      for (const child of note.children ?? []) each(child, follow);
    }
    return true;
  };
  each(tree, follow);

  const gap = (from: number, to: number): string => source.slice(from, to).replace(GAP_LETTERS, found => (found.startsWith('[') ? found : ''));
  const render = (node: MarkNode): string => {
    const [from, to] = spanOf(node);
    if (NEVER_SHOWN.has(node.type) || (node.type === 'footnoteDefinition' && !shownNotes.has(node))) return '';
    if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
    if (node.type === 'code') {
      const raw = source.slice(from, to);
      const fence = CODE_FENCE.exec(raw);
      return fence ? fence[1]! + raw.slice(fence[0].length) : raw;
    }
    if (!node.children) return SHOWN_AS_WRITTEN.has(node.type) ? source.slice(from, to) : gap(from, to);
    const link = node.type === 'link' || node.type === 'linkReference';
    let out = '';
    let at = from;
    node.children.forEach((child, index) => {
      const [start, end] = spanOf(child);
      if (start < at || end > to) throw new Error('markdown node out of place');
      if (!(link && index === 0)) out += gap(at, start);
      out += render(child);
      at = end;
    });
    return link ? out : out + gap(at, to);
  };
  return render(tree);
}

export function planGist(content: string, roomChars: number, roomTokens: number): string {
  if (content.length > PLAN_MAX_CHARS || DEEP_NESTING.test(content)) return '';
  try {
    const text = redactSecrets(shownToOwner(content)).split(/\r\n|\n|\r/u).map(line => line.trimEnd()).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
    const fits = (value: string): boolean => value.length <= roomChars && estimateTextTokens(value) <= roomTokens;
    if (fits(text)) return text;
    const lineCut = (chars: number, tokens: number): number => {
      const length = prefixLength(text, chars, tokens);
      const at = text.lastIndexOf('\n', length);
      return at > 0 ? at : length;
    };
    const headEnd = lineCut(Math.floor(roomChars * GIST_HEAD_SHARE), Math.floor(roomTokens * GIST_HEAD_SHARE));
    const headings: string[] = [];
    each(MARKDOWN.parse(text) as unknown as MarkNode, node => {
      if (node.type !== 'heading') return true;
      const [from, to] = spanOf(node);
      const line = text.slice(from, to).split('\n')[0]!;
      if (from >= headEnd) headings.push([...(line.startsWith('#') ? line : `${'#'.repeat(node.depth ?? 1)} ${line}`)].slice(0, GIST_HEADING_CHARS).join(''));
      return false;
    });
    if (headings.length === 0) return text.slice(0, lineCut(roomChars, roomTokens)).trimEnd();
    const head = text.slice(0, headEnd).trimEnd();
    let gist = [head, GIST_LATER].filter(Boolean).join('\n');
    if (!fits(`${gist}\n${headings[0]}`)) return fits(head) ? head : '';
    for (const heading of headings) {
      const next = `${gist}\n${heading}`;
      if (!fits(next)) break;
      gist = next;
    }
    return gist;
  } catch {
    return '';
  }
}

export class PlanStore {
  readonly #kv: KV;
  readonly #dirs: { projects: string; backups: string };
  readonly #now: () => number;
  readonly #write: (path: string, data: string) => void;
  readonly #rename: (from: string, to: string) => void;
  readonly #archived: (projectId: string) => boolean;
  readonly #buildOpen: (projectId: string, taskId: string | null) => boolean;

  constructor(kv: KV, dirs: { projects: string; backups: string }, now: () => number = Date.now, io: PlanIo = {}) {
    this.#kv = kv;
    this.#dirs = dirs;
    this.#now = now;
    this.#write = io.writeFileSync ?? ((path, data) => writeFileSync(path, data));
    this.#rename = io.renameSync ?? renameSync;
    this.#archived = io.archived ?? (() => false);
    this.#buildOpen = io.buildOpen ?? (() => true);
  }

  #file(projectId: string, conversationId: string): string { return conversationPlanFile(this.#dirs.projects, projectId, conversationId); }

  #key(projectId: string, conversationId: string): string { return `plan:${projectId}:${conversationId}`; }

  #stat(file: string): Stats | undefined {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new PlanError('not_file');
    return stat;
  }

  #own(projectId: string, conversationId: string): void {
    if (!this.owns(projectId, conversationId)) throw new PlanError('unknown_conversation');
  }

  conversationOf(conversationId: string | null | undefined, projectId: string): string | null { return planConversationOf(this.#kv.db, conversationId, projectId); }

  owns(projectId: string, conversationId: string): boolean { return CONVERSATION_ID.test(conversationId) && isPlanConversation(this.#kv.db, projectId, conversationId); }

  read(projectId: string, conversationId: string): string | undefined {
    if (!CONVERSATION_ID.test(conversationId)) return undefined;
    const file = this.#file(projectId, conversationId);
    return this.#stat(file) ? readFileSync(file, 'utf8') : undefined;
  }

  has(projectId: string): boolean {
    const dir = projectDir(this.#dirs.projects, projectId);
    try {
      if (lstatSync(join(dir, PLAN_FILE), { throwIfNoEntry: false }) !== undefined) return true;
      return readdirSync(join(dir, CONVERSATION_PLANS)).some(name => PLAN_NAME.test(name));
    } catch { return false; }
  }

  meta(projectId: string, conversationId: string): PlanMeta | undefined { return this.#kv.getJson<PlanMeta>(this.#key(projectId, conversationId)); }

  builtHash(projectId: string, conversationId: string): string | null { return this.#kv.get(`plan-built:${projectId}:${conversationId}`) ?? null; }

  markBuilt(projectId: string, conversationId: string, hash: string, taskId?: string): void {
    this.#kv.set(`plan-built:${projectId}:${conversationId}`, hash);
    if (taskId !== undefined) this.#kv.set(`plan-build-task:${projectId}:${conversationId}`, taskId);
  }

  buildTask(projectId: string, conversationId: string): string | null { return this.#kv.get(`plan-build-task:${projectId}:${conversationId}`) ?? null; }

  history(projectId: string, conversationId: string): PlanHistoryEntry[] {
    const list = this.#kv.getJson<unknown>(`plan-history:${projectId}:${conversationId}`);
    return Array.isArray(list) ? list as PlanHistoryEntry[] : [];
  }

  sealedBuild(projectId: string, conversationId: string, createdAt: number): boolean { return this.history(projectId, conversationId).some(row => createdAt < row.ended_at); }

  planNumber(projectId: string, conversationId: string): number { return this.history(projectId, conversationId).length + 1; }

  viewAt(projectId: string, conversationId: string, n: number): (PlanView & { content: string; hash: string; entry: PlanHistoryEntry }) | undefined {
    if (!CONVERSATION_ID.test(conversationId)) return undefined;
    const entry = this.history(projectId, conversationId).find(row => row.n === n);
    const file = join(this.#historyDir(projectId, conversationId), `${n}.md`);
    if (!entry || !this.#stat(file)) return undefined;
    const content = readFileSync(file, 'utf8');
    const hash = planHash(content);
    return { content, hash, updated_at: entry.updated_at, updated_by: hash === entry.hash ? entry.updated_by : 'outside', tainted: entry.tainted, entry };
  }

  view(projectId: string, conversationId: string | null): PlanView {
    const empty: PlanView = { content: null, hash: null, updated_at: null, updated_by: null, tainted: false };
    if (conversationId === null || !CONVERSATION_ID.test(conversationId)) return empty;
    const file = this.#file(projectId, conversationId);
    const stat = this.#stat(file);
    if (!stat) return empty;
    const content = readFileSync(file, 'utf8');
    const hash = planHash(content);
    const meta = this.meta(projectId, conversationId);
    if (meta?.hash === hash) return { content, hash, updated_at: meta.updatedAt, updated_by: meta.by, tainted: meta.tainted === true };
    return { content, hash, updated_at: Math.floor(stat.mtimeMs), updated_by: 'outside', tainted: meta?.tainted === true };
  }

  write(projectId: string, conversationId: string, raw: string, by: Omit<PlanMeta, 'hash' | 'updatedAt'>, baseHash?: string | null): PlanView & { content: string; hash: string; changed: boolean; started?: number } {
    if (this.#archived(projectId)) throw new PlanError('archived');
    this.#own(projectId, conversationId);
    const content = cleanPlan(raw);
    const file = this.#file(projectId, conversationId);
    const key = this.#key(projectId, conversationId);
    mkdirSync(join(file, '..'), { recursive: true });
    const previous = this.read(projectId, conversationId);
    if (baseHash !== undefined && (previous === undefined ? null : planHash(previous)) !== baseHash) throw new PlanError('changed');
    const hash = planHash(content);
    const known = this.meta(projectId, conversationId);
    const author = previous !== undefined && known?.hash === planHash(previous) ? known : undefined;
    if (previous === content && author) {
      if (!by.tainted || author.tainted) return { content, hash, updated_at: author.updatedAt, updated_by: author.by, tainted: author.tainted, changed: false };
      this.#kv.setJson(key, { ...author, tainted: true, conversationId: by.conversationId, runId: by.runId });
      return { content, hash, updated_at: author.updatedAt, updated_by: author.by, tainted: true, changed: true };
    }
    if (previous === content && by.by === 'ai') return { ...this.view(projectId, conversationId), content, hash, changed: false };
    const now = this.#now();
    if (previous !== undefined && previous !== content && !(by.by === 'ai' && author?.by === 'ai' && author.runId !== null && author.runId === by.runId)) {
      this.#backup(projectId, conversationId, previous, author?.by ?? 'outside', now);
    }
    const sealing = previous !== undefined && previous !== content ? this.#sealing(projectId, conversationId) : null;
    if (sealing) this.#replace(join(this.#historyDir(projectId, conversationId), `${sealing.n}.md`), previous!, true);
    if (previous !== content) this.#replace(file, content);
    if (sealing) this.#seal(projectId, conversationId, sealing, previous!, author, known, now);
    const meta: PlanMeta = by.by === 'owner' && !by.tainted && known?.tainted === true
      ? { hash, updatedAt: now, by: by.by, tainted: true, conversationId: known.conversationId, runId: known.runId }
      : { hash, updatedAt: now, ...by };
    this.#kv.setJson(key, meta);
    return { content, hash, updated_at: now, updated_by: by.by, tainted: meta.tainted, changed: true, ...(sealing ? { started: sealing.n + 1 } : {}) };
  }

  #sealing(projectId: string, conversationId: string): Sealing | null {
    const builtHash = this.builtHash(projectId, conversationId);
    if (builtHash === null) return null;
    const taskId = this.buildTask(projectId, conversationId);
    return this.#buildOpen(projectId, taskId) ? null : { n: this.planNumber(projectId, conversationId), builtHash, taskId };
  }

  #seal(projectId: string, conversationId: string, sealing: Sealing, previous: string, author: PlanMeta | undefined, known: PlanMeta | undefined, now: number): void {
    const entry: PlanHistoryEntry = {
      n: sealing.n, title: planTitle(previous), hash: planHash(previous), updated_at: author?.updatedAt ?? null, updated_by: author?.by ?? 'outside',
      tainted: known?.tainted === true, built_hash: sealing.builtHash, build_task_id: sealing.taskId, ended_at: now,
    };
    this.#kv.setJson(`plan-history:${projectId}:${conversationId}`, [...this.history(projectId, conversationId), entry]);
    this.#kv.delete(`plan-built:${projectId}:${conversationId}`);
    this.#kv.delete(`plan-build-task:${projectId}:${conversationId}`);
  }

  review(projectId: string, conversationId: string, baseHash: string): PlanView & { content: string; hash: string } {
    if (this.#archived(projectId)) throw new PlanError('archived');
    this.#own(projectId, conversationId);
    const content = this.read(projectId, conversationId);
    if (content === undefined || planHash(content) !== baseHash) throw new PlanError('changed');
    const known = this.meta(projectId, conversationId);
    const now = this.#now();
    const meta: PlanMeta = known?.hash === baseHash
      ? { ...known, tainted: false, reviewedAt: now }
      : { hash: baseHash, updatedAt: now, by: 'owner', tainted: false, conversationId: null, runId: null, reviewedAt: now };
    this.#kv.setJson(this.#key(projectId, conversationId), meta);
    return { content, hash: baseHash, updated_at: meta.updatedAt, updated_by: meta.by, tainted: false };
  }

  forget(projectId: string, conversationId: string): string[] {
    if (!CONVERSATION_ID.test(conversationId)) return [];
    const failed: string[] = [];
    for (const target of [this.#file(projectId, conversationId), conversationDraftFile(this.#dirs.projects, projectId, conversationId), this.#historyDir(projectId, conversationId), this.#backupDir(projectId, conversationId)]) {
      try { rmSync(target, { recursive: true, force: true }); } catch { failed.push(target); }
    }
    return failed;
  }

  #replace(file: string, content: string, makeDir = false): void {
    if (makeDir) mkdirSync(join(file, '..'), { recursive: true });
    const temp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
    try {
      this.#write(temp, content);
      for (let attempt = 0; ; attempt++) {
        try { this.#rename(temp, file); return; } catch (error) {
          if (attempt >= 4 || !BUSY.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
        }
      }
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  }

  #historyDir(projectId: string, conversationId: string): string { return join(projectDir(this.#dirs.projects, projectId), CONVERSATION_PLANS, `${conversationId}.history`); }

  #backupDir(projectId: string, conversationId: string): string { return join(this.#dirs.backups, 'mesh', projectId, 'plans', conversationId); }

  #backup(projectId: string, conversationId: string, content: string, author: PlanAuthor | 'outside', now: number): void {
    const dir = this.#backupDir(projectId, conversationId);
    mkdirSync(dir, { recursive: true });
    const label = AUTHORS.has(author) ? author : 'ai';
    writeFileSync(join(dir, `plan-${String(now).padStart(15, '0')}-${randomBytes(3).toString('hex')}-${label}.md`), content);
    const kept = readdirSync(dir).filter(name => BACKUP_NAME.test(name)).sort();
    const human = kept.findLast(name => /-(?:owner|outside)\.md$/u.test(name));
    for (const name of kept.slice(0, Math.max(0, kept.length - PLAN_BACKUPS))) if (name !== human) rmSync(join(dir, name), { force: true });
  }
}

export function conversationPlanFile(projectsDir: string, projectId: string, conversationId: string): string {
  if (!CONVERSATION_ID.test(conversationId)) throw new PlanError('unknown_conversation');
  return join(projectDir(projectsDir, projectId), CONVERSATION_PLANS, `${conversationId}.md`);
}

export function conversationDraftFile(projectsDir: string, projectId: string, conversationId: string): string {
  if (!CONVERSATION_ID.test(conversationId)) throw new PlanError('unknown_conversation');
  return join(projectDir(projectsDir, projectId), CONVERSATION_PLANS, `${conversationId}.acceptance.json`);
}

interface ConversationLink { kind: string; project_id: string | null; parent_run_id: string | null; source_conversation_id: string | null }

export function isPlanConversation(db: DatabaseSync, projectId: string, conversationId: string): boolean {
  const row = db.prepare('SELECT kind, project_id, parent_run_id FROM conversations WHERE id = ?').get(conversationId) as Omit<ConversationLink, 'source_conversation_id'> | undefined;
  return row?.kind === 'chat' && row.parent_run_id === null && row.project_id === projectId;
}

export function planConversationOf(db: DatabaseSync, conversationId: string | null | undefined, projectId: string): string | null {
  let at = conversationId ?? null;
  for (let step = 0; at !== null && step <= PLAN_HOPS; step++) {
    const row = db.prepare('SELECT kind, project_id, parent_run_id, source_conversation_id FROM conversations WHERE id = ?').get(at) as ConversationLink | undefined;
    if (!row) return null;
    if (row.kind === 'chat' && row.parent_run_id === null) return row.project_id === projectId && CONVERSATION_ID.test(at) ? at : null;
    if (row.source_conversation_id !== null) { at = row.source_conversation_id; continue; }
    const task = db.prepare('SELECT created_in_conversation FROM tasks WHERE conversation_id = ? ORDER BY created_at LIMIT 1').get(at) as { created_in_conversation: string | null } | undefined;
    at = task?.created_in_conversation ?? null;
  }
  return null;
}
