// 許可の決まり（tools.permissions.{allow, ask, deny}）。Claude Code と同じ「道具(指定)」の書き方（plans: 許可の刷新 第 1 弾）。
//   shell_run(git commit *)      … コマンドの語の並び。最後の * は「残り全部」（無くてもよい）。Claude Code の古い書き方 git commit:* も受ける
//   file_read(~/.ssh)            … パス。~/ は家、絶対パス、相対は製品のフォルダ（無ければ作業フォルダ）から。フォルダを書けば中も当たる。** はフォルダをまたぐ、* と ? は 1 つの名前の中（ワイルドカードは allow だけ。deny・ask は全部の道で守れないので、読み込みで断る）
//   web_fetch(domain:example.com) / browser_act(domain:example.com) … ホスト（サブドメインも）。domain:=example.com はそのホストだけ
//   道具の名前だけ・道具(*) … その道具の呼び出し全部。書ける名前は、beat の内蔵の道具（BEAT_TOOL_NAMES）・下の Claude Code の名前・MCP の道具（mcp_ で始まる）。deny に outside_roots だけを書くと、許可したフォルダの外を全部断る。知らない名前（綴りの間違い）は読み込みで断る
// Claude Code の名前も受ける（Bash・PowerShell → shell_run、Read・Glob・Grep → 読む道具、Edit・Write・MultiEdit → 書く道具、WebFetch → web_fetch、WebSearch → web_search）。
// 比べるのは beat の字句の読み（shell-lex.ts）で読んだ語の並びで、文字の頭では比べない。

import { parseAllowEntry, restrictiveArgs, restrictiveCommand } from './hooks/allow-entry.ts';
import type { ShellKind, Statement, Word } from './hooks/shell-lex.ts';
import { isLoopbackHost } from '../shared/url.ts';

export type RuleList = 'allow' | 'ask' | 'deny';
export const RULE_LISTS: readonly RuleList[] = ['deny', 'ask', 'allow'];

type SpecKind = 'any' | 'shell' | 'path' | 'domain';

export interface PermissionRule {
  // 書かれたままの文字（画面と記録に出す）
  text: string;
  // 当たる道具の名前（beat の名前）
  tools: ReadonlySet<string>;
  kind: SpecKind;
  // shell: 語の並びと、最後に * があったか
  words?: readonly string[];
  rest?: boolean;
  // path: 書かれたパターン（~ と相対はまだ広げない）
  pattern?: string;
  // domain: 小文字のホストと、そのホストだけか
  domain?: string;
  exact?: boolean;
}

export interface RuleSet { allow: readonly PermissionRule[]; ask: readonly PermissionRule[]; deny: readonly PermissionRule[] }
export interface RuleTexts { allow?: readonly string[]; ask?: readonly string[]; deny?: readonly string[] }

export const SHELL_TOOLS: ReadonlySet<string> = new Set(['shell_run']);
export const READ_TOOLS: ReadonlySet<string> = new Set(['file_read', 'file_list', 'file_search', 'doc_read', 'image_view']);
export const WRITE_TOOLS: ReadonlySet<string> = new Set(['file_write', 'file_edit', 'web_download']);
// ブラウザで押す・打つ・まとめて操作する道具は、どれも browser_act(domain:…) の決まりに当たる（ページのホストで比べる）
export const BROWSER_ACT_TOOLS: ReadonlySet<string> = new Set(['browser_act', 'browser_click', 'browser_type']);
const DOMAIN_TOOLS: ReadonlySet<string> = new Set(['web_fetch', ...BROWSER_ACT_TOOLS]);
// browser_act は browser_click・browser_type の操作をまとめて行うので、その 2 つに書いた deny・ask も browser_act に当たる（allow は広げない）
export const coversAct = (rule: PermissionRule): boolean => rule.tools.has('browser_click') || rule.tools.has('browser_type');
// web_fetch（WebFetch）の deny・ask は、同じく外の URL を取りに行く道具にも当たる。allow は広げない（保存・ブラウザを通す決まりにはしない）。
// web_fetch はこの PC（ループバック）を読めないので、場所なしの web_fetch の決まりは、ループバックの browser_open（製品の下見）には当てない（domain の決まりは当てる）
const FETCH_LIKE_TOOLS: ReadonlySet<string> = new Set(['web_download', 'browser_open']);

// 書かれた道具の名前 → 当たる道具の名前の組
const FAMILIES: ReadonlyMap<string, ReadonlySet<string>> = new Map<string, ReadonlySet<string>>([
  ['shell_run', SHELL_TOOLS], ['bash', SHELL_TOOLS], ['powershell', SHELL_TOOLS],
  ['file_read', READ_TOOLS], ['read', READ_TOOLS], ['glob', READ_TOOLS], ['grep', READ_TOOLS], ['file_list', READ_TOOLS], ['file_search', READ_TOOLS],
  ['file_write', WRITE_TOOLS], ['file_edit', WRITE_TOOLS], ['edit', WRITE_TOOLS], ['write', WRITE_TOOLS], ['multiedit', WRITE_TOOLS],
  ['web_fetch', new Set(['web_fetch'])], ['webfetch', new Set(['web_fetch'])],
  ['web_search', new Set(['web_search'])], ['websearch', new Set(['web_search'])],
  ['browser_act', BROWSER_ACT_TOOLS],
]);

const CLAUDE_NAMES = new Set(['bash', 'powershell', 'read', 'glob', 'grep', 'edit', 'write', 'multiedit', 'webfetch', 'websearch']);

// beat の内蔵の道具の名前（決まりに書いてよい名前）。増減は tests/bl-perm-rules.test.ts が builtinTools() と突き合わせて落とす。
// これに無い名前は、MCP の道具（mcp_ で始まる）と、deny の outside_roots だけが通る。綴りの間違いが「何もしない決まり」として受け付けられないようにする
export const BEAT_TOOL_NAMES: readonly string[] = [
  'task_complete', 'task_checkpoint', 'question_add', 'ask_owner', 'tool_search',
  'memory_save', 'history_search', 'web_search', 'web_fetch', 'file_read', 'file_list', 'file_write', 'file_edit', 'shell_run', 'shell_output', 'shell_stop',
  'plan_write', 'acceptance_write', 'acceptance_change', 'mesh_search', 'mesh_read', 'mesh_state_set',
  'task_create', 'task_list', 'task_update', 'pending_withdraw',
  'memory_update', 'memory_forget', 'memory_search', 'history_read',
  'skill_view', 'skill_draft', 'curiosity_add', 'curiosity_list', 'curiosity_update',
  'file_search', 'calculate', 'date_calc',
  'checklist_write', 'notify_owner', 'doc_read', 'table_write',
  'image_view', 'web_download',
  'agent_run',
  'question_list', 'deviation_add', 'mesh_decision_add',
  'ledger_record', 'proposal_add', 'research_record',
  'browser_open', 'browser_read', 'browser_screenshot', 'browser_close', 'browser_click', 'browser_type', 'browser_find', 'browser_act',
];
const KNOWN_TOOLS: ReadonlySet<string> = new Set(BEAT_TOOL_NAMES);
const MCP_PREFIX = 'mcp_';
const OUTSIDE_ROOTS = 'outside_roots';
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/u;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

export class RuleError extends Error {}

// 1 行を読む。書けない形なら RuleError（設定を読むときに断る）
export function parsePermissionRule(text: string): PermissionRule {
  const raw = text.trim();
  if (!raw || raw.length > 1000 || CONTROL.test(raw)) throw new RuleError(`permission rule "${text}": empty, too long or has control characters`);
  const open = raw.indexOf('(');
  const name = open < 0 ? raw : raw.slice(0, open);
  if (!TOOL_NAME.test(name)) throw new RuleError(`permission rule "${text}": the tool name is not readable`);
  if (open >= 0 && !raw.endsWith(')')) throw new RuleError(`permission rule "${text}": write it as tool(specifier)`);
  const spec = open < 0 ? '' : raw.slice(open + 1, -1).trim();
  const key = name.toLowerCase();
  const claude = CLAUDE_NAMES.has(key);
  if (raw === OUTSIDE_ROOTS) return { text: raw, tools: new Set([name]), kind: 'any' };
  if (!claude && !KNOWN_TOOLS.has(name) && !name.startsWith(MCP_PREFIX)) {
    throw new RuleError(`permission rule "${text}": "${name}" is not a tool name. Use a beat tool (shell_run, file_read, web_fetch, ...), a Claude Code name (Bash, PowerShell, Read, Edit, Write, WebFetch, WebSearch), an MCP tool (mcp_...), or outside_roots alone under deny`);
  }
  // Claude Code の名前は大文字小文字を問わない。beat の道具の名前はそのまま
  const tools = FAMILIES.get(claude ? key : name) ?? new Set([name]);
  if (spec === '' || spec === '*') return { text: raw, tools, kind: 'any' };
  // ホストの決まりは browser_act に書く（押す・打つ・まとめ操作の全部に当たる）。browser_click・browser_type だけに書いた決まりは、まとめ操作の中の同じ操作を止めない
  if (name !== 'browser_act' && BROWSER_ACT_TOOLS.has(name)) throw new RuleError(`permission rule "${text}": write browser_act(${spec}) instead. It covers clicking, typing and browser_act steps on that site; ${name} alone would miss the same action inside browser_act`);
  const family = [...tools][0]!;
  if (SHELL_TOOLS.has(family)) return { text: raw, tools, kind: 'shell', ...shellSpec(spec, text) };
  if (READ_TOOLS.has(family) || WRITE_TOOLS.has(family)) return { text: raw, tools, kind: 'path', pattern: pathSpec(spec, text) };
  if (DOMAIN_TOOLS.has(family)) return { text: raw, tools, kind: 'domain', ...domainSpec(spec, text) };
  throw new RuleError(`permission rule "${text}": ${name} takes no specifier (write ${name} or ${name}(*))`);
}

function shellSpec(spec: string, text: string): { words: string[]; rest: boolean } {
  let body = spec;
  let rest = false;
  if (body.endsWith(':*')) { body = body.slice(0, -2); rest = true; }
  else if (body === '*' || body.endsWith(' *')) { body = body.slice(0, -1).trimEnd(); rest = true; }
  if (body.includes('*')) throw new RuleError(`permission rule "${text}": * can only stand as the last word`);
  const words = body ? parseAllowEntry(body) : [];
  if (!words || words.length === 0) throw new RuleError(`permission rule "${text}": the command must be plain words (no quotes, variables, wildcards, redirects or separators)`);
  return { words, rest };
}

function pathSpec(spec: string, text: string): string {
  const p = spec.replaceAll('\\', '/');
  if (p.replace(/^[A-Za-z]:(?=\/|$)/u, '').includes(':')) throw new RuleError(`permission rule "${text}": a path cannot contain ":" (domain:… is only for web_fetch and browser_act)`);
  if (p.split('/').some(part => part === '..')) throw new RuleError(`permission rule "${text}": .. is not allowed in a path`);
  if (/^~[^/]/u.test(p)) throw new RuleError(`permission rule "${text}": ~user is not supported; write ~/ or a full path`);
  return p;
}

function domainSpec(spec: string, text: string): { domain: string; exact: boolean } {
  const m = /^domain:(=?)(.+)$/u.exec(spec);
  const host = m?.[2]?.toLowerCase();
  if (!m || !host || !HOST.test(host)) throw new RuleError(`permission rule "${text}": write domain:example.com (or domain:=example.com for that host only)`);
  return { domain: host, exact: m[1] === '=' };
}

export function listedRule(text: string, list: RuleList): PermissionRule {
  const rule = parsePermissionRule(text);
  if (list !== 'deny' && rule.text === OUTSIDE_ROOTS) throw new RuleError(`permission rule "${text}": ${OUTSIDE_ROOTS} only means something under deny`);
  if (list !== 'allow' && rule.kind === 'path' && /[*?]/u.test(rule.pattern!)) {
    throw new RuleError(`permission rule "${text}": wildcard paths cannot be enforced for ${list}. Use a literal file or folder`);
  }
  return rule;
}

export function compileRules(texts: RuleTexts | undefined): RuleSet {
  const read = (list: RuleList) => (texts?.[list] ?? []).map(text => listedRule(text, list));
  return { allow: read('allow'), ask: read('ask'), deny: read('deny') };
}

// 書けない行を見つける（設定の確かめ用）。どれも読めれば空
export function ruleErrors(texts: RuleTexts | undefined): string[] {
  const errors: string[] = [];
  for (const list of RULE_LISTS) {
    for (const text of texts?.[list] ?? []) {
      try { listedRule(text, list); } catch (error) { errors.push(`tools.permissions.${list}: ${(error as Error).message}`); }
    }
  }
  return errors;
}

// ── 比べる ──

export interface CallFacts {
  tool: string;
  // シェル: 読めた文の並び。null は読めなかった
  statements?: readonly Statement[] | null;
  shell?: ShellKind;
  // ファイルの道具: 触るパス（絶対パス）
  paths?: readonly string[];
  // web_fetch・web_download・browser_open・browser_act: 相手のホスト
  hosts?: readonly string[];
}

export interface MatchEnv { windows: boolean; home: string; base: string }

const norm = (path: string, windows: boolean): string => {
  const slashed = path.replaceAll('\\', '/').replace(/\/+$/u, '');
  return windows ? slashed.toLowerCase() : slashed;
};

function patternRegex(pattern: string, env: MatchEnv): RegExp {
  const home = env.home.replaceAll('\\', '/').replace(/\/+$/u, '');
  const base = env.base.replaceAll('\\', '/').replace(/\/+$/u, '');
  const full = pattern.startsWith('~/') ? `${home}/${pattern.slice(2)}`
    : pattern === '~' ? home
    : /^(?:[A-Za-z]:\/|\/)/u.test(pattern) ? pattern.replace(/^\/\/(?=[^/])/u, '/')
    : `${base}/${pattern.replace(/^\.\//u, '')}`;
  const p = norm(full, env.windows);
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!;
    if (ch === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') { out += '(?:.*/)?'; i += 2; } else { out += '.*'; i += 1; }
    } else if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
  }
  // フォルダを書いたら、その中も当たる（tools.deny の ~/.ssh と同じ効き目）
  return new RegExp(`^${out}(?:/.*)?$`, 'u');
}

export function pathMatches(rule: PermissionRule, path: string, env: MatchEnv): boolean {
  if (rule.kind !== 'path' || rule.pattern === undefined) return false;
  return patternRegex(rule.pattern, env).test(norm(path, env.windows));
}

export function hostMatches(rule: PermissionRule, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/u, '');
  return rule.exact ? h === rule.domain : h === rule.domain || h.endsWith(`.${rule.domain}`);
}

// 語の並びの頭と比べる。
// strict（allow）: どの語も、ふつうの語（変数・ワイルドカード・~ なし）で、コマンドの名前は引用符も無いこと。名前は Windows では大文字小文字を問わない。語の位置で比べる（旗が挟まれば当てない）
// 緩い（deny・ask）: 引用符を外した値で比べ、コマンドの名前はパスと拡張子を外して比べる。変数の語は「当たるかもしれない」ので当たりにする（聞く・断る側に倒す）。
//   決まりの語のあいだに、旗（- で始まる語）と、旗のすぐあとの 1 語（旗の値）が挟まっていても飛ばして比べる（git -C . push・git --no-pager push・git -c k=v push が git push の deny を抜けない）
export function looseWords(rule: Pick<PermissionRule, 'words' | 'rest'>, words: readonly Word[], shell: ShellKind, windows: boolean): boolean {
  const head = words[0];
  const [program, ...args] = rule.words ?? [];
  if (!head || !program) return false;
  const wanted = restrictiveCommand([{ text: program }, ...args.map(text => ({ text }))], shell, windows);
  const name = wanted.program;
  const want = wanted.args;
  let got: readonly { text: string; dynamic?: boolean; glob?: boolean }[];
  if (!head.dynamic && !head.glob) {
    const actual = restrictiveCommand(words, shell, windows);
    if (actual.program !== name) return false;
    got = actual.args;
  } else got = restrictiveArgs(words.slice(1), name, shell);
  let at = 0;
  for (const arg of want) {
    let valueNext = false;
    for (;;) {
      const w = got[at];
      if (!w) return false;
      if (w.dynamic || w.glob || w.text === arg.text) { at++; break; }
      if (name === 'rm' && w.text === '--') return false;
      if (w.text.startsWith('-')) { valueNext = true; at++; continue; }
      if (valueNext) { valueNext = false; at++; continue; }
      return false;
    }
  }
  return rule.rest === true || at === got.length;
}

function wordsMatch(rule: PermissionRule, got: readonly Word[], windows: boolean): boolean {
  const want = rule.words ?? [];
  if (got.length < want.length) return false;
  if (!rule.rest && got.length !== want.length) return false;
  for (let i = 0; i < want.length; i++) {
    const w = got[i]!;
    if (w.kind !== 'plain' || w.dynamic || w.glob || w.home || (i === 0 && w.quoted)) return false;
    const same = i === 0 && windows ? w.text.toLowerCase() === want[i]!.toLowerCase() : w.text === want[i];
    if (!same) return false;
  }
  if (rule.rest) {
    // 残りの語にコードの塊（スクリプトブロック・括弧の式・splat）があれば、当てない
    for (let i = want.length; i < got.length; i++) if (got[i]!.kind !== 'plain') return false;
  }
  return true;
}

// allow で 1 つの文を覆えるか: ふつうのコマンドで、リダイレクト・形の印・裏での実行が無いこと
const allowable = (st: Statement): boolean =>
  st.kind === 'command' && st.words.length > 0 && st.redirects.length === 0 && st.assigns.length === 0 && st.shapes.length === 0 && !st.background;

function shellLoose(rule: PermissionRule, statements: readonly Statement[], shell: ShellKind, windows: boolean): boolean {
  for (const st of statements) {
    if (looseWords(rule, st.words, shell, windows)) return true;
    for (const head of st.heads ?? []) {
      const words: Word[] = head.map(text => ({ text, dynamic: false, glob: false, quoted: false, home: false, kind: 'plain' }));
      if (looseWords(rule, words, shell, windows)) return true;
    }
  }
  return false;
}

export interface RuleHit { list: RuleList; rule: string }

// deny → ask → allow の順に見る。当たりが無ければ undefined（あとはモードで決める）
export function decideByRules(set: RuleSet, facts: CallFacts, env: MatchEnv): RuleHit | undefined {
  const own = (rule: PermissionRule) => rule.tools.has(facts.tool);
  const preview = facts.tool === 'browser_open' && (facts.hosts ?? []).length > 0 && facts.hosts!.every(isLoopbackHost);
  const restricts = (rule: PermissionRule) => own(rule) || (FETCH_LIKE_TOOLS.has(facts.tool) && rule.tools.has('web_fetch') && !(preview && rule.kind === 'any')) || (facts.tool === 'browser_act' && coversAct(rule));
  // 読めないコマンドは、deny・ask の語の決まりに当たるかもしれない: 聞く側（ask）に倒す。ただし最後まで見てから（あとの deny・ask の決まりに当たれば、そちらが先）。deny で断るのは読めたものだけ
  let unreadable: string | undefined;
  for (const list of ['deny', 'ask'] as const) {
    for (const rule of set[list]) {
      if (!restricts(rule)) continue;
      if (rule.kind === 'any') return { list, rule: rule.text };
      if (rule.kind === 'shell') {
        if (facts.statements === null) unreadable ??= rule.text;
        else if (facts.statements && shellLoose(rule, facts.statements, facts.shell ?? (env.windows ? 'powershell' : 'bash'), env.windows)) return { list, rule: rule.text };
      } else if (rule.kind === 'path') {
        if ((facts.paths ?? []).some(path => pathMatches(rule, path, env))) return { list, rule: rule.text };
      } else if ((facts.hosts ?? []).some(host => hostMatches(rule, host))) return { list, rule: rule.text };
      else if (BROWSER_ACT_TOOLS.has(facts.tool) && !facts.hosts?.length) unreadable ??= rule.text;
    }
  }
  if (unreadable !== undefined) return { list: 'ask', rule: unreadable };
  const allows = set.allow.filter(own);
  if (!allows.length) return undefined;
  const any = allows.find(rule => rule.kind === 'any');
  if (any) return { list: 'allow', rule: any.text };
  if (SHELL_TOOLS.has(facts.tool)) {
    // どの文も、どれかの allow の決まりで覆えるときだけ（パイプ・; でつないだ文も 1 つずつ）
    const statements = facts.statements;
    if (!statements?.length) return undefined;
    const used: string[] = [];
    for (const st of statements) {
      const hit = allowable(st) ? allows.find(rule => rule.kind === 'shell' && wordsMatch(rule, st.words, env.windows)) : undefined;
      if (!hit) return undefined;
      if (!used.includes(hit.text)) used.push(hit.text);
    }
    return { list: 'allow', rule: used.join(', ') };
  }
  if (facts.paths !== undefined) {
    if (!facts.paths.length) return undefined;
    const used: string[] = [];
    for (const path of facts.paths) {
      const hit = allows.find(rule => pathMatches(rule, path, env));
      if (!hit) return undefined;
      if (!used.includes(hit.text)) used.push(hit.text);
    }
    return { list: 'allow', rule: used.join(', ') };
  }
  if (facts.hosts !== undefined) {
    if (!facts.hosts.length) return undefined;
    const hit = allows.find(rule => rule.kind === 'domain' && facts.hosts!.every(host => hostMatches(rule, host)));
    return hit ? { list: 'allow', rule: hit.text } : undefined;
  }
  return undefined;
}

// file_read・file_write の deny のパス（シェルのパスの断り。今までの tools.deny と同じ効き目にする）
export function denyPathsOf(set: RuleSet): string[] {
  const out: string[] = [];
  for (const rule of set.deny) {
    if (rule.kind !== 'path' || rule.pattern === undefined) continue;
    if ([...rule.tools].some(tool => READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool)) && !out.includes(rule.pattern)) out.push(rule.pattern);
  }
  return out;
}
