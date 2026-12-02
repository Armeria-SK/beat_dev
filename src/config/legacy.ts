import { isAbsolute, join } from 'node:path';
import { parseAllowEntry } from '../tools/hooks/allow-entry.ts';
import { isInside, resolveConfigPath } from '../tools/hooks/scope.ts';
import { listedRule } from '../tools/permission-rules.ts';

export interface LegacyKey {
  path: string;
  removedIn: string;
}

export const LEGACY_KEYS: readonly LegacyKey[] = [
  { path: 'models[].toolMode', removedIn: 'beat 0-1' },
  { path: 'language', removedIn: 'beat 0-2a-3' },
  { path: 'tools.maxIterations', removedIn: 'beat 0-3b' },
  { path: 'tools.web.searxngUrl', removedIn: 'beat 0-4b' },
  { path: 'tools.shell.approvalTimeoutSec', removedIn: 'beat 4-3b-1' },
  { path: 'tools.taintEscalation', removedIn: 'beat 4-3b-2' },
  { path: 'tools.hooks.preToolUse[].afterOutside', removedIn: 'beat self-run P3c' },
  { path: 'mcp.servers[].localOk', removedIn: 'beat 4-1' },
  { path: 'worker.remindAfterHours', removedIn: 'beat 5-2b-s' },
  { path: 'models[].maxTools', removedIn: 'beat no-maxtools' },
  { path: 'memory.reviewAfterToolCalls', removedIn: 'beat 10-1' },
  { path: 'worker.autonomy', removedIn: 'beat 7-4' },
  { path: 'worker.idleMinutes', removedIn: 'beat 7-4' },
  { path: 'worker.selfTasksNeedApproval', removedIn: 'beat 7-4' },
  { path: 'worker.quietStart', removedIn: 'beat 7-4' },
  { path: 'worker.quietEnd', removedIn: 'beat 7-4' },
  { path: 'worker.maxParallel', removedIn: 'beat no-max-parallel' },
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dropPath(target: Record<string, unknown>, segments: readonly string[]): boolean {
  const [head, ...rest] = segments;
  if (head === undefined) return false;
  if (head.endsWith('[]')) {
    const list = target[head.slice(0, -2)];
    if (!Array.isArray(list)) return false;
    let dropped = false;
    for (const item of list) if (isObject(item) && dropPath(item, rest)) dropped = true;
    return dropped;
  }
  if (!rest.length) {
    if (!Object.hasOwn(target, head)) return false;
    delete target[head];
    return true;
  }
  const next = target[head];
  return isObject(next) ? dropPath(next, rest) : false;
}

const OLD_OLLAMA_URL = 'http://127.0.0.1:11434';

function rewriteOllama(config: Record<string, unknown>): string[] {
  const providers = config.providers;
  if (!Array.isArray(providers)) return [];
  const rewritten: string[] = [];
  for (const provider of providers) {
    if (!isObject(provider) || provider.kind !== 'ollama') continue;
    provider.kind = 'openai_compatible';
    if (provider.baseUrl === undefined || typeof provider.baseUrl === 'string') {
      const base = (provider.baseUrl ?? OLD_OLLAMA_URL).trim().replace(/\/+$/u, '');
      provider.baseUrl = base.endsWith('/v1') ? base : `${base}/v1`;
    }
    if (provider.server === undefined) provider.server = 'generic';
    rewritten.push(`providers.${String(provider.id)}.kind "ollama" → "openai_compatible" (${String(provider.baseUrl)})`);
  }
  return rewritten;
}

// 今まで選べたのは DuckDuckGo だけだったので、"duckduckgo" は「DuckDuckGo だけ」という選びではなかったと扱い、どちらも auto にする
function rewriteSearch(config: Record<string, unknown>): string[] {
  const tools = config.tools;
  if (!isObject(tools) || !isObject(tools.web) || (tools.web.search !== 'searxng' && tools.web.search !== 'duckduckgo')) return [];
  const old = tools.web.search;
  tools.web.search = 'auto';
  return [`tools.web.search "${old}" → "auto"`];
}

function rewriteModelLimits(config: Record<string, unknown>): string[] {
  const models = config.models;
  if (!Array.isArray(models)) return [];
  const rewritten: string[] = [];
  for (const model of models) {
    if (!isObject(model) || !Object.hasOwn(model, 'minContext')) continue;
    if (Object.hasOwn(model, 'maxOutputTokens')) rewritten.push(`models.${String(model.id)}.maxOutputTokens ${String(model.maxOutputTokens)} → auto`);
    rewritten.push(`models.${String(model.id)}.minContext ${String(model.minContext)} → removed`);
    delete model.maxOutputTokens;
    delete model.minContext;
  }
  return rewritten;
}

// 許可の刷新 第 1 弾: 今までの許可の鍵を tools.permissions（Claude Code の「道具(指定)」の書き方）へ移す。同じ効き目になる形:
//   tools.shell.allow / ask / deny の「git status」 → shell_run(git status *)（今までも語の頭で比べていた）。
//     ask・deny の項目が、今の書き方（引用符・ワイルドカードなど）で書けないときは、書ける頭の語までを deny・ask にする（今までより広く、断る・聞く側に倒れる）。allow は書けなければ移さない（広げない）
//   tools.deny の「~/.ssh」 → file_read(~/.ssh) と file_write(~/.ssh) の deny（シェルのパスの断りも、この 2 つから作る）。
//     相対のパスは、今までと同じくデータのフォルダから数えた絶対パスにして移す（決まりの相対は製品のフォルダから数えるので、そのままでは別の場所を指す）。.. を含むパスも、絶対パスにして移す
//   tools.outsideRoots: 'deny' → deny の outside_roots 1 行。'ask' は何も足さない（作業フォルダの外は既定で聞く）
//   tools.browser.sites の「example.com」「=example.com」 → browser_act(domain:example.com)・browser_act(domain:=example.com) の allow
// tools.deny が書かれていなかった設定は、今までの既定（~/.ssh・~/.aws・~/.gnupg）を deny に入れる。移したあとの古い鍵は消す（書き戻さない）。
// 移せなかった行は、読み込みを止めずに rewritten へ 1 行ずつ残す（起動のログに出る）
export const PERMISSION_LEGACY_KEYS = ['tools.shell.allow', 'tools.shell.ask', 'tools.shell.deny', 'tools.deny', 'tools.outsideRoots', 'tools.browser.sites'] as const;
const OLD_DENY_DEFAULT = ['~/.ssh', '~/.aws', '~/.gnupg'];
const RULE_LISTS_MAX = 500;
const RULE_TEXT_MAX = 1000;

export interface LegacyOptions {
  // 設定ファイルのあるフォルダ（データのフォルダ）。今までの tools.deny の相対パスは、ここから数えていた
  dataDir?: string;
  // DB に入っている製品のフォルダ（projects.root）。古い tools.deny を狭めた先がこれを含めば、移さない
  productRoots?: () => readonly string[];
}

export function hasPermissionLegacy(raw: unknown): boolean {
  if (!isObject(raw) || !isObject(raw.tools)) return false;
  const tools = raw.tools;
  return Object.hasOwn(tools, 'deny') || Object.hasOwn(tools, 'outsideRoots')
    || (isObject(tools.shell) && ['allow', 'ask', 'deny'].some(list => Object.hasOwn(tools.shell as Record<string, unknown>, list)))
    || (isObject(tools.browser) && Object.hasOwn(tools.browser, 'sites'));
}

const slashed = (path: string): string => path.replaceAll('\\', '/');
const hasDotDot = (path: string): boolean => slashed(path).split('/').includes('..');

// 今までの tools.deny の 1 行 → 決まりに書くパス。~/ と、.. の無い絶対パスはそのまま。相対と、.. を含むものは、今までと同じ数え方（データのフォルダから）の絶対パスにする。決められなければ undefined
function legacyDenyPath(entry: string, dataDir: string | undefined): string | undefined {
  const text = entry.trim();
  const home = text === '~' || /^~[\\/]/u.test(text);
  if ((home || isAbsolute(text)) && !hasDotDot(text)) return slashed(text);
  if (!home && !isAbsolute(text) && dataDir === undefined) return hasDotDot(text) ? undefined : slashed(text);
  return slashed(resolveConfigPath(text, dataDir ?? ''));
}

const PROGRAM_EXT = /\.(?:exe|cmd|bat|com|ps1)$/iu;

// コマンドの名前がパス（C:\tools\evil.exe・/usr/bin/evil）で書かれた deny・ask の行は、場所と拡張子を外した名前にして移す（決まりの比べ方もパスと拡張子を外して比べる）。名前にできなければ undefined
function programOfPath(token: string): string | undefined {
  if (!/[\\/]/u.test(token)) return undefined;
  const name = (token.split(/[\\/]/u).pop() ?? '').replace(PROGRAM_EXT, '');
  return name && !/^\.+$/u.test(name) && parseAllowEntry(name) !== null ? name : undefined;
}

// 空白で語に分ける。ただし、引用符で囲んだパス（"C:\Program Files\x\evil.exe"）は先頭の 1 語として読む
function legacyTokens(entry: string): string[] {
  const text = entry.trim();
  const quoted = /^(["'])([^"']*[\\/][^"']*)\1(?=\s|$)/u.exec(text);
  return quoted ? [quoted[2]!, ...text.slice(quoted[0].length).split(/\s+/u).filter(Boolean)] : text.split(/\s+/u).filter(Boolean);
}

// 今までの shell の 1 行 → 決まりの文。語の頭（コマンドの名前と、そのあとの旗・語）で比べていた。書ける形（ふつうの語だけ）の頭までを使う。
// allow は名前に縮めない（名前だけの allow は、ほかの場所の同じ名前のプログラムにも効いて広がるため）。書けないパスの allow は移さない
function legacyShellRule(entry: string, list: 'allow' | 'ask' | 'deny'): { rule: string; whole: boolean; program?: string } | undefined {
  const tokens = legacyTokens(entry);
  const plain: string[] = [];
  let program: string | undefined;
  for (const [index, token] of tokens.entries()) {
    if (token === '*') break;
    const name = index === 0 && list !== 'allow' ? programOfPath(token) : undefined;
    if (name !== undefined) { program = name; plain.push(name); continue; }
    if (parseAllowEntry(token) === null) break;
    plain.push(token);
  }
  if (!plain.length) return undefined;
  const whole = plain.length === tokens.length;
  if (!whole && list === 'allow') return undefined;
  return { rule: `shell_run(${plain.join(' ')} *)`, whole, ...(program !== undefined ? { program } : {}) };
}

// 移せなかった deny・ask の行（守りが黙って消えた行）。rewritten の行から拾う（allow は移さなくても狭くなるだけなので入れない）
export function lostRestrictions(rewritten: readonly string[]): string[] {
  return [...new Set(rewritten.filter(line => /^tools\.(?:shell\.(?:deny|ask)|deny|outsideRoots) .* → not carried over/u.test(line)))];
}

// ワイルドカード付きの古い tools.deny を、手前のフォルダへ狭めて移した行（「古い行」 → 断るフォルダ）。今までより多く断るので、持ち主に知らせる
export function narrowedDenies(rewritten: readonly string[]): string[] {
  return rewritten.flatMap(line => {
    const m = /^tools[.]deny "(.*)" → tools[.]permissions[.]deny "file_read[(](.*?)[)]".* narrowed to the folder before it/u.exec(line);
    return m ? [`"${m[1]}" → ${m[2]}`] : [];
  });
}

// beat が働く場所（データのフォルダの workspace・projects と、設定の tools.roots と、DB の製品のフォルダ）。狭めた先がこれを含むと、beat が何も読み書きできなくなる
function workPlaces(tools: Record<string, unknown>, dataDir: string, productRoots: readonly string[]): string[] {
  const roots = (Array.isArray(tools.roots) ? tools.roots : []).flatMap(root => (isObject(root) && typeof root.path === 'string' ? [resolveConfigPath(root.path, dataDir)] : []));
  return [join(dataDir, 'workspace'), join(dataDir, 'projects'), ...roots, ...productRoots];
}

function rewritePermissions(config: Record<string, unknown>, options: LegacyOptions): string[] {
  if (!hasPermissionLegacy(config)) return [];
  const tools = config.tools as Record<string, unknown>;
  const had = isObject(tools.permissions);
  const permissions = (had ? tools.permissions : {}) as Record<string, unknown>;
  const list = (name: 'allow' | 'ask' | 'deny'): unknown[] => (Array.isArray(permissions[name]) ? permissions[name] : (permissions[name] = [])) as unknown[];
  const rewritten: string[] = [];
  // 書けない・長すぎる・多すぎるものは、読み込みを止めずに移さない（理由を残す）
  const add = (name: 'allow' | 'ask' | 'deny', rule: string, from: string): boolean => {
    const rules = list(name);
    try { listedRule(rule, name); } catch (error) { rewritten.push(`${from} → not carried over (${(error as Error).message})`); return false; }
    if (rule.length > RULE_TEXT_MAX || (!rules.includes(rule) && rules.length >= RULE_LISTS_MAX)) { rewritten.push(`${from} → not carried over (too long or too many rules)`); return false; }
    if (!rules.includes(rule)) rules.push(rule);
    return true;
  };
  // deny の一覧が書かれていなかった設定（permissions ごと無い場合も、permissions はあって deny の鍵だけ無い場合も）は、今までの tools.deny の既定から始める。
  // 鍵が無ければ読み込みの既定が効くはずのものを、下で shell の deny を足した途端に消さない（tools.deny が書いてあれば、下でその中身に置き換わる。deny: [] は持ち主が既定を外した選びとして残す）
  if (!Array.isArray(permissions.deny) && !Object.hasOwn(tools, 'deny')) for (const p of OLD_DENY_DEFAULT) { add('deny', `file_read(${p})`, 'tools.deny default'); add('deny', `file_write(${p})`, 'tools.deny default'); }
  const shell = tools.shell;
  if (isObject(shell)) {
    for (const name of ['allow', 'ask', 'deny'] as const) {
      if (!Object.hasOwn(shell, name)) continue;
      for (const entry of Array.isArray(shell[name]) ? shell[name] as unknown[] : []) {
        if (typeof entry !== 'string' || !entry.trim()) continue;
        const from = `tools.shell.${name} "${entry}"`;
        const made = legacyShellRule(entry, name);
        if (!made) { rewritten.push(`${from} → not carried over (it cannot be written as a rule${name === 'allow' ? '' : ': it does not start with plain words'})`); continue; }
        if (add(name, made.rule, from)) rewritten.push(`${from} → tools.permissions.${name} "${made.rule}"${made.program === undefined ? '' : ` (the path was reduced to the program name "${made.program}", so the rule covers that program wherever it is)`}${made.whole ? '' : ' (the part of the entry after its plain words could not be written, so the rule covers every command starting with them)'}`);
      }
      delete shell[name];
    }
  }
  if (Object.hasOwn(tools, 'deny')) {
    // 空の一覧も、持ち主が既定を外した選びとして残す（既定を戻さない）
    list('deny');
    for (const entry of Array.isArray(tools.deny) ? tools.deny as unknown[] : []) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      const from = `tools.deny "${entry}"`;
      const path = legacyDenyPath(entry, options.dataDir);
      if (path === undefined) { rewritten.push(`${from} → not carried over (a relative path with .. cannot be placed without the data folder)`); continue; }
      // ワイルドカード付きの行は、新しい書き方の deny では全部の道で守れないので書けない。手前のフォルダ（ワイルドカードの無い部分）を断る（今までより多く断る側）
      const segments = path.split('/');
      const wild = segments.findIndex(part => /[*?]/u.test(part));
      const folder = wild < 0 ? path : segments.slice(0, wild).join('/');
      if (!folder) { rewritten.push(`${from} → not carried over (a wildcard path with no folder before the wildcard)`); continue; }
      if (wild >= 0 && options.dataDir !== undefined && workPlaces(tools, options.dataDir, options.productRoots?.() ?? []).some(place => isInside(resolveConfigPath(folder, options.dataDir!), place))) {
        rewritten.push(`${from} → not carried over (the wildcard cannot be enforced everywhere, and denying the folder before it, ${folder}, would deny the folders beat works in. Write the files or folders to deny under Settings › Permissions)`);
        continue;
      }
      const read = add('deny', `file_read(${folder})`, from);
      const write = add('deny', `file_write(${folder})`, from);
      if (read && write) rewritten.push(`${from} → tools.permissions.deny "file_read(${folder})", "file_write(${folder})"${wild < 0 ? '' : ' (the wildcard cannot be enforced everywhere, so it was narrowed to the folder before it, which denies more)'}`);
    }
    delete tools.deny;
  }
  if (Object.hasOwn(tools, 'outsideRoots')) {
    if (tools.outsideRoots === 'deny' && add('deny', 'outside_roots', 'tools.outsideRoots "deny"')) rewritten.push('tools.outsideRoots "deny" → tools.permissions.deny "outside_roots"');
    delete tools.outsideRoots;
  }
  const browser = tools.browser;
  if (isObject(browser) && Object.hasOwn(browser, 'sites')) {
    for (const site of Array.isArray(browser.sites) ? browser.sites as unknown[] : []) {
      if (typeof site !== 'string' || !site.trim()) continue;
      const rule = `browser_act(domain:${site.trim()})`;
      if (add('allow', rule, `tools.browser.sites "${site}"`)) rewritten.push(`tools.browser.sites "${site}" → tools.permissions.allow "${rule}"`);
    }
    delete browser.sites;
  }
  tools.permissions = permissions;
  return rewritten;
}

export function dropLegacy(raw: unknown, options: LegacyOptions = {}): { config: unknown; dropped: string[]; rewritten: string[] } {
  if (!isObject(raw)) return { config: raw, dropped: [], rewritten: [] };
  const config = structuredClone(raw);
  const dropped = LEGACY_KEYS.filter(key => dropPath(config, key.path.split('.'))).map(key => key.path);
  const moved = hasPermissionLegacy(config);
  const rewritten = [...rewriteOllama(config), ...rewriteSearch(config), ...rewriteModelLimits(config), ...rewritePermissions(config, options)];
  return dropped.length || rewritten.length || moved ? { config, dropped, rewritten } : { config: raw, dropped, rewritten };
}
