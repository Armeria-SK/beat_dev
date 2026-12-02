import { MCP_NAME_PREFIX } from '../../../src/mcp/names.ts';
import { lineDelta } from '../../../src/shared/line-delta.ts';
import { toolText } from '../../../src/shared/messages/tools.ts';
import { isSensitiveName, redactSecrets } from '../../../src/shared/redaction.ts';
import { en } from '../i18n/en.ts';
import { t, type PlainKey } from '../i18n/index.ts';
import { PATTERNS } from '../settings/mcp-model.ts';
import { EDIT_TOOLS } from './changes.ts';
import type { UiIconName } from './icons.ts';

export type ToolVerb = 'edit' | 'run' | 'search' | 'helper' | 'tool';

export type ToolMeta =
  | { kind: 'lines'; added: number; removed: number }
  | { kind: 'exit'; code: string; seconds: string }
  | { kind: 'failed' }
  | { kind: 'returned' }
  | { kind: 'background'; id: string }
  | null;

export interface ToolRowView {
  verb: ToolVerb;
  name: string;
  icon: UiIconName;
  target: string;
  meta: ToolMeta;
}

export interface ToolResult { text: string; isError: boolean }

const EDIT = EDIT_TOOLS;
const SEARCH = new Set([
  'file_read', 'file_list', 'file_search', 'doc_read', 'image_view',
  'web_search', 'web_fetch', 'browser_read', 'browser_find',
  'history_search', 'history_read', 'memory_search', 'skill_view',
  'mesh_read', 'mesh_search',
]);
type Args = Record<string, unknown>;
type Cut = ReadonlySet<string>;
const str = (args: Args, key: string): string => (typeof args[key] === 'string' ? args[key].trim() : '');
const MORE = /^… (\d+) more$/u;
const count = (args: Args, key: string): number => {
  const list = args[key];
  if (!Array.isArray(list)) return 0;
  const more = typeof list.at(-1) === 'string' ? MORE.exec(list.at(-1) as string) : null;
  return more ? list.length - 1 + Number(more[1]) : list.length;
};
const scoped = (query: string, scope: string): string => (query && scope ? t('ui.toolTarget.scoped', query, scope) : query);
const idOf = (value: unknown): string => ((typeof value === 'string' && value.trim() !== '') || typeof value === 'number' ? `#${String(value).trim()}` : '');
const tabOf = (args: Args, none: string): string => (str(args, 'tab') ? t('ui.toolTarget.tab', str(args, 'tab')) : none);
const element = (args: Args): string => (str(args, 'ref') ? t('ui.toolTarget.element', str(args, 'ref')) : '');
const UNITS = { days: 'ui.toolTarget.days', weeks: 'ui.toolTarget.weeks', months: 'ui.toolTarget.months', years: 'ui.toolTarget.years' } as const;

function doing(args: Args): string {
  const items = Array.isArray(args['items']) ? args['items'] as unknown[] : [];
  const item = items.find((i): i is Args => i !== null && typeof i === 'object' && (i as Args)['status'] === 'in_progress');
  return item ? str(item, 'text') : '';
}

function dateTarget(a: Args): string {
  const base = str(a, 'date') || str(a, 'datetime');
  switch (str(a, 'op')) {
    case 'now': return str(a, 'timezone') || t('ui.toolTarget.now');
    case 'add': return [base, ...Object.entries(UNITS).flatMap(([unit, key]) => { const n = a[unit]; return typeof n === 'number' && n !== 0 ? [t(key, n)] : []; })].filter(Boolean).join(' ');
    case 'diff': return [base, str(a, 'to')].filter(Boolean).join(' → ');
    case 'convert': return [[str(a, 'datetime') || str(a, 'date'), str(a, 'timezone')].filter(Boolean).join(' '), str(a, 'to_timezone')].filter(Boolean).join(' → ');
    default: return base;
  }
}

const TARGETS: Readonly<Record<string, (args: Args, cut: Cut) => string>> = {
  shell_run: a => str(a, 'command'),
  shell_output: a => str(a, 'id'),
  shell_stop: a => str(a, 'id'),
  agent_run: a => str(a, 'title') || str(a, 'task'),
  file_list: a => str(a, 'path') || t('ui.toolTarget.folder'),
  file_search: a => scoped(str(a, 'text') || str(a, 'name'), str(a, 'path')) || str(a, 'path') || t('ui.toolTarget.folder'),
  web_search: a => str(a, 'query'),
  web_fetch: a => str(a, 'url'),
  mesh_read: a => [str(a, 'file'), str(a, 'section')].filter(Boolean).join(' › '),
  mesh_search: a => scoped(str(a, 'query'), str(a, 'file')),
  mesh_state_set: a => str(a, 'now') || str(a, 'next') || str(a, 'blocked') || str(a, 'goal'),
  plan_write: () => 'plan.md',
  acceptance_write: (a, cut) => t(cut.has('items') ? 'ui.toolTarget.itemsMore' : 'ui.toolTarget.items', count(a, 'items')),
  acceptance_change: (a, cut) => t(cut.has('changes') ? 'ui.toolTarget.changesMore' : 'ui.toolTarget.changes', count(a, 'changes')),
  checklist_write: (a, cut) => doing(a) || t(cut.has('items') ? 'ui.toolTarget.stepsMore' : 'ui.toolTarget.steps', count(a, 'items')),
  task_update: a => idOf(a['id']),
  task_status: a => (typeof a['id'] === 'string' ? idOf(a['id']) : t('ui.toolTarget.chatTasks')),
  task_stop: a => idOf(a['id']),
  task_send: a => idOf(a['id']),
  task_run_now: a => idOf(a['id']),
  pending_withdraw: a => idOf(a['id']),
  memory_forget: a => idOf(a['id']),
  curiosity_update: a => idOf(a['id']),
  history_read: a => idOf(a['conversation_id']),
  calculate: a => str(a, 'expression'),
  question_add: a => str(a, 'question'),
  research_record: a => str(a, 'name') || str(a, 'url'),
  ask_owner: a => (Array.isArray(a['questions']) ? a['questions'] : []).map(q => (q && typeof q === 'object' ? str(q as Args, 'header') : '')).filter(Boolean).join(', '),
  task_complete: a => str(a, 'summary'),
  task_checkpoint: a => str(a, 'next_action'),
  deviation_add: a => str(a, 'what'),
  task_list: a => t(a['include_finished'] === true ? 'ui.toolTarget.allTasks' : 'ui.toolTarget.openTasks'),
  curiosity_list: a => t(a['include_closed'] === true ? 'ui.toolTarget.allItems' : 'ui.toolTarget.openItems'),
  question_list: () => t('ui.toolTarget.product'),
  date_calc: dateTarget,
  browser_read: a => tabOf(a, t('ui.toolTarget.page')),
  browser_find: a => str(a, 'query'),
  browser_screenshot: a => tabOf(a, t('ui.toolTarget.page')),
  browser_close: a => tabOf(a, t('ui.toolTarget.allTabs')),
  browser_click: element,
  browser_type: element,
  browser_act: (a, cut) => t(cut.has('steps') ? 'ui.toolTarget.stepsMore' : 'ui.toolTarget.steps', count(a, 'steps')),
};
const NO_ARGS_NEEDED = new Set(['plan_write', 'question_list']);
const DESCRIBING_KEYS = [
  'path', 'file', 'file_path', 'pattern', 'command', 'cmd', 'query', 'url', 'title', 'name', 'topic',
  'question', 'summary', 'decision', 'expression', 'description', 'message', 'text', 'body', 'content',
];
const MAX_TARGET = 240;

// 外の実行役が動かした道具の行の名前は `<実行役の種類>:<道具>`（beat の道具の名前に : は無い）
const RUNTIME_TOOL = /^[a-z][a-z0-9-]*:(.+)$/u;
const RUNTIME_ICON: Readonly<Record<string, UiIconName>> = {
  Bash: 'terminal', PowerShell: 'terminal', Read: 'search', Grep: 'search', Glob: 'search', WebFetch: 'search', WebSearch: 'search',
  Edit: 'pencil', Write: 'pencil', NotebookEdit: 'pencil', Task: 'branch', Agent: 'branch',
};
const runtimeTool = (name: string): string | null => RUNTIME_TOOL.exec(name)?.[1] ?? null;

const VERB_ICON: Record<ToolVerb, UiIconName> = { edit: 'pencil', run: 'terminal', search: 'search', helper: 'branch', tool: 'wrench' };

function record(input: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(input);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

const CLOSE = { '{': '}', '[': ']' } as const;
type Open = keyof typeof CLOSE;
const closers = (stack: readonly Open[]): string => [...stack].reverse().map(open => CLOSE[open]).join('');

function cutString(body: string): string {
  const tail = /(\\+)(u[0-9a-fA-F]{0,3})?$/u.exec(body);
  return tail && tail[1]!.length % 2 === 1 ? body.slice(0, tail.index + tail[1]!.length - 1) : body;
}

function recover(input: string): { args: Args; cut: Cut } | null {
  const whole = record(input);
  if (whole) return { args: whole, cut: new Set() };
  if (!/^\s*\{/u.test(input)) return null;
  const stack: Open[] = [];
  const wantsKey: boolean[] = [];
  let safe = 0;
  let safeStack: Open[] = [];
  let strStart = -1;
  let isKey = false;
  let topKey = '';
  let openKey = '';
  const mark = (at: number) => { safe = at; safeStack = [...stack]; };
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (strStart >= 0) {
      if (c === '\\') i++;
      else if (c === '"') {
        if (!isKey) mark(i + 1);
        else if (stack.length === 1) topKey = String(JSON.parse(input.slice(strStart, i + 1)));
        strStart = -1;
      }
      continue;
    }
    if (c === '"') { strStart = i; isKey = stack.at(-1) === '{' && wantsKey.at(-1) === true; }
    else if (c === '{' || c === '[') { if (stack.length === 1) openKey = topKey; stack.push(c); wantsKey.push(c === '{'); mark(i + 1); }
    else if (c === '}' || c === ']') { stack.pop(); wantsKey.pop(); mark(i + 1); }
    else if (c === ':') wantsKey[wantsKey.length - 1] = false;
    else if (c === ',') { if (stack.at(-1) === '{') wantsKey[wantsKey.length - 1] = true; if (!'}]"'.includes(input[i - 1]!)) mark(i); }
  }
  const repaired = strStart >= 0 && !isKey
    ? `${input.slice(0, strStart)}"${cutString(input.slice(strStart + 1))}…"${closers(stack)}`
    : `${input.slice(0, safe)}${closers(safeStack)}`;
  const args = record(repaired);
  return args ? { args, cut: new Set(stack.length >= 2 && openKey ? [openKey] : []) } : null;
}

const USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;
const QUERY_PARAM = /([?&])([^=&#\s]+)=([^&#\s]*)/gu;

export function maskTarget(value: string): string {
  return redactSecrets(value)
    .replace(USERINFO, '$1[REDACTED]@')
    .replace(QUERY_PARAM, (match, sep: string, name: string) => (isSensitiveName(name) ? `${sep}${name}=[REDACTED]` : match));
}

function oneLine(value: string): string {
  const plain = value.replace(/[‪-‮⁦-⁩]/gu, '').replace(/\p{Cc}/gu, ' ');
  const line = maskTarget(plain).replace(/\s+/gu, ' ').trim();
  return line.length > MAX_TARGET ? `${line.slice(0, MAX_TARGET)}…` : line;
}

function pick(name: string, input: string): string {
  const own = Object.hasOwn(TARGETS, name) ? TARGETS[name]! : null;
  const found = recover(input);
  if (!found) return own && NO_ARGS_NEEDED.has(name) ? oneLine(own({}, new Set())) : '';
  if (own) return oneLine(own(found.args, found.cut) || t('ui.toolTarget.none'));
  for (const key of DESCRIBING_KEYS) {
    const value = found.args[key];
    if (typeof value === 'string' && value.trim() !== '') return oneLine(value);
  }
  return t('ui.toolTarget.none');
}

const words = (text: string): string => text.replace(/[_-]+/gu, ' ').trim();

export function toolLabel(name: string): string {
  const own = runtimeTool(name);
  if (own !== null) return own;
  const key = `ui.toolLabel.${name}`;
  if (Object.hasOwn(en, key)) return t(key as PlainKey);
  const rest = name.startsWith(MCP_NAME_PREFIX) ? name.slice(MCP_NAME_PREFIX.length) : '';
  const split = rest.indexOf('_');
  const server = rest.slice(0, split);
  const tool = words(rest.slice(split + 1));
  if (split > 0 && PATTERNS.id.test(server) && tool) return `${server} · ${tool}`;
  return words(name) || name;
}

export function editPath(name: string, input: string): string | null {
  if (!EDIT.has(name)) return null;
  const path = record(input)?.['path'];
  return typeof path === 'string' && path.trim() !== '' ? path.trim() : null;
}

export function toolVerb(name: string): ToolVerb {
  if (EDIT.has(name)) return 'edit';
  if (name === 'shell_run') return 'run';
  if (SEARCH.has(name)) return 'search';
  if (name === 'agent_run') return 'helper';
  return 'tool';
}

const num = (text: string): number => Number(text.replace(/,/gu, ''));

export const emptyOutput = (text: string): boolean => /^\s*(?:\[E-\d+\]\s*)?$/u.test(text);

const MODEL_HINTS = [toolText('en', 'pipeline.denied').split('\n').at(-1)!, 'Do not try another route to the same result: go on with other work, or tell the owner what is needed and why', 'Think of another way, or ask the user'];
const EVIDENCE_AT_END = /\n\[E-\d+\]$/u;

export function shownOutput(result: ToolResult): string {
  if (!result.isError) return result.text;
  const evidence = EVIDENCE_AT_END.exec(result.text)?.[0] ?? '';
  const body = result.text.slice(0, result.text.length - evidence.length);
  const hint = MODEL_HINTS.find(candidate => body.endsWith(candidate));
  if (hint === undefined) return result.text;
  const head = body.slice(0, -hint.length);
  return (head.endsWith('\n') || head.endsWith(' ') ? head.slice(0, -1) : head) + evidence;
}

function editMeta(name: string, args: Record<string, unknown> | null, result: ToolResult): ToolMeta {
  if (name === 'file_write') {
    const counted = /; \+([\d,]+) -([\d,]+) lines\)(?:\s*\n\[E-\d+\])?\s*$/u.exec(result.text);
    if (counted) return { kind: 'lines', added: num(counted[1]!), removed: num(counted[2]!) };
    const content = args?.['content'];
    if (/^Created: /u.test(result.text) && typeof content === 'string') return { kind: 'lines', ...lineDelta('', content) };
    return null;
  }
  if (name === 'file_edit') {
    const old = args?.['old'];
    const next = args?.['new'];
    if (typeof old !== 'string' || typeof next !== 'string') return null;
    const times = Number(/^Replaced (\d+) occurrence/u.exec(result.text)?.[1] ?? 1);
    const delta = lineDelta(old, next);
    return { kind: 'lines', added: delta.added * times, removed: delta.removed * times };
  }
  return null;
}

const PRIVATE_KEY_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u;

function storedEcho(text: string, command: string): string | undefined {
  if (!text.startsWith('$ ') || PRIVATE_KEY_BEGIN.test(command)) return undefined;
  const lines = text.split('\n');
  const count = command.split('\n').length;
  return lines.length > count ? `${lines.slice(0, count).join('\n')}\n` : undefined;
}

// コマンドの写し（$ command）のすぐ後の見出しの行。写しが見つからなければ undefined
function runHeader(result: ToolResult, command: unknown): { header: string; exact: boolean } | undefined {
  if (typeof command !== 'string') return undefined;
  const exact = [command, ...(PRIVATE_KEY_BEGIN.test(command) ? [] : [redactSecrets(command)])].map(c => `$ ${c}\n`).find(e => result.text.startsWith(e));
  const echo = exact ?? storedEcho(result.text, command);
  if (!echo) return undefined;
  return { header: result.text.slice(echo.length).replace(/^\n/u, '').split('\n', 1)[0]!, exact: exact !== undefined };
}

function runMeta(result: ToolResult, command: unknown): ToolMeta {
  const failed: ToolMeta = result.isError ? { kind: 'failed' } : null;
  const found = runHeader(result, command);
  if (!found) return failed;
  const match = /^\(.*, exit code: ([^,()]+), ([\d.]+) s\)$/u.exec(found.header);
  if (!match) return failed;
  const code = match[1]!.trim();
  if (!found.exact && (code === '0') !== !result.isError) return failed;
  return { kind: 'exit', code, seconds: match[2]! };
}

// 裏で始めた shell_run（beat 6-4）。番号は写しのすぐ後の見出しの行からだけ読む（出力の中の同じ文では付けない。2 秒以内に終わったふつうの結果は、終了コードの行のまま）
function backgroundMeta(result: ToolResult, args: Args | null): ToolMeta {
  if (args?.['background'] !== true || result.isError) return null;
  const id = /^Started in the background as (bg-\d+) /u.exec(runHeader(result, args['command'])?.header ?? '')?.[1];
  return id ? { kind: 'background', id } : null;
}

export function elapsedClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = String(total % 60).padStart(2, '0');
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function toolRow(name: string, input: string, result: ToolResult | null): ToolRowView {
  const verb = toolVerb(name);
  const args = record(input);
  const target = pick(name, input);
  const view = { verb, name, icon: (Object.hasOwn(RUNTIME_ICON, runtimeTool(name) ?? '') ? RUNTIME_ICON[runtimeTool(name)!] : undefined) ?? VERB_ICON[verb], target };
  if (!result) return { ...view, meta: null };
  if (verb === 'run') return { ...view, meta: backgroundMeta(result, args) ?? runMeta(result, args?.['command']) };
  if (result.isError) return { ...view, meta: { kind: 'failed' } };
  if (verb === 'edit') return { ...view, meta: editMeta(name, args, result) };
  if (verb === 'helper') return { ...view, meta: { kind: 'returned' } };
  return { ...view, meta: null };
}

export function staggerOf(fresh: readonly boolean[]): Array<number | null> {
  let n = 0;
  return fresh.map(isFresh => (isFresh ? n++ : null));
}
