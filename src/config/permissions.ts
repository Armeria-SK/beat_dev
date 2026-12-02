// 許可の決まり（tools.permissions）から、今までの設定の鍵が持っていた値を作る（許可の刷新 第 1 弾 手順 7）。
// 古い鍵（tools.shell.allow/ask/deny・tools.deny・tools.outsideRoots・tools.browser.sites）は config/legacy.ts が読むときに 1 回だけ移し、書き戻さない。
// 読む側（シェルの見張り・許可フォルダの断り・ブラウザの操作の一覧・外の実行役の対応表）は、ここから同じ効き目の値を受け取る。

import type { AppConfig } from './schema.ts';
import { resolveConfigPath } from '../tools/hooks/scope.ts';
import { coversAct, hostMatches, parsePermissionRule, READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, type PermissionRule, type RuleList } from '../tools/permission-rules.ts';

// 「作業フォルダの外はすべて断る」の決まり（tools.outsideRoots: 'deny' の移し先）。deny に 1 行で書く
export const OUTSIDE_ROOTS_RULE = 'outside_roots';

// 読み書きを断る既定のフォルダ（今までの tools.deny の既定）
export const DEFAULT_DENY_FOLDERS = ['~/.ssh', '~/.aws', '~/.gnupg'] as const;
export const DEFAULT_DENY_RULES: readonly string[] = DEFAULT_DENY_FOLDERS.flatMap(p => [`file_read(${p})`, `file_write(${p})`]);

type Permissions = AppConfig['tools']['permissions'];

const rulesIn = (permissions: Permissions | undefined, list: RuleList): PermissionRule[] => (permissions?.[list] ?? []).flatMap(text => {
  // 書けない行は設定を読むときに断っている（store.ts）。ここに来たら飛ばす
  try { return [parsePermissionRule(text)]; } catch { return []; }
});

// シェル・ファイルの道具の許可フォルダの断り（ScopePolicy.deny）に入れるパス: file_read / file_write の deny の、ワイルドカードの無いパス
export function denyFoldersOf(config: Pick<AppConfig, 'tools'>): string[] {
  const out: string[] = [];
  for (const rule of rulesIn(config.tools.permissions, 'deny')) {
    if (rule.kind !== 'path' || rule.pattern === undefined || /[*?]/u.test(rule.pattern)) continue;
    if (![...rule.tools].some(tool => READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool))) continue;
    if (!out.includes(rule.pattern)) out.push(rule.pattern);
  }
  return out;
}

// denyFoldersOf を、読む側が使う絶対パスにする。~/ は家、相対は base（決まりの比べ方と同じく、製品のフォルダ。無ければ作業フォルダ）から数える。
// 今までの tools.deny の相対パス（データのフォルダから数えていた）は、読み込むときに絶対パスへ移してある（config/legacy.ts）
export function denyPathsResolved(config: Pick<AppConfig, 'tools'>, base: string): string[] {
  return denyFoldersOf(config).map(p => resolveConfigPath(p, base));
}

// ask のパスの決まり（file_read / file_write の組）を、絶対パスと書かれたままの文字の組にする。シェルが同じ場所に触るときにも聞くために使う（解き方は denyPathsResolved と同じ）
export function askPathsResolved(config: Pick<AppConfig, 'tools'>, base: string): Array<{ path: string; rule: string }> {
  return rulesIn(config.tools.permissions, 'ask')
    .filter(rule => rule.kind === 'path' && rule.pattern !== undefined && !/[*?]/u.test(rule.pattern) && [...rule.tools].some(tool => READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool)))
    .map(rule => ({ path: resolveConfigPath(rule.pattern!, base), rule: rule.text }));
}

// 読む道具（file_read など）の deny と ask の決まりのパスを、ワイルドカードも含めて絶対パスにする（解き方は denyPathsResolved と同じ）。
// all: パスを決めない読む道具の決まり（file_read だけ・file_read(*)）がある。外の実行役の Build で、実行役自身の読む道具を同じだけ断るのに使う
export function readRulePaths(config: Pick<AppConfig, 'tools'>, base: string): { all: boolean; paths: string[] } {
  const rules = [...rulesIn(config.tools.permissions, 'deny'), ...rulesIn(config.tools.permissions, 'ask')]
    .filter(rule => [...rule.tools].some(tool => READ_TOOLS.has(tool)));
  const paths: string[] = [];
  for (const rule of rules) {
    if (rule.kind !== 'path' || rule.pattern === undefined) continue;
    const path = resolveConfigPath(rule.pattern, base);
    if (!paths.includes(path)) paths.push(path);
  }
  return { all: rules.some(rule => rule.kind === 'any'), paths };
}

// 作業フォルダの外: deny に outside_roots があれば断る。無ければ聞く（Claude Code と同じ既定）
export function outsideRootsOf(config: Pick<AppConfig, 'tools'>): 'ask' | 'deny' {
  return (config.tools.permissions?.deny ?? []).some(text => text.trim() === OUTSIDE_ROOTS_RULE) ? 'deny' : 'ask';
}

// ブラウザで聞かずにクリック・入力してよいサイト（今までの tools.browser.sites と同じ書き方。=example.com はそのホストだけ）
export function browserSitesOf(config: Pick<AppConfig, 'tools'>): string[] {
  const out: string[] = [];
  for (const list of ['deny', 'ask'] as const) {
    for (const rule of rulesIn(config.tools.permissions, list)) {
      if (!rule.tools.has('browser_act')) continue;
      if (rule.kind === 'any') return [];
      if (rule.domain) out.push(`!${rule.exact ? '=' : ''}${rule.domain}`);
    }
  }
  for (const rule of rulesIn(config.tools.permissions, 'allow')) {
    if (rule.kind !== 'domain' || !rule.tools.has('browser_act') || rule.domain === undefined) continue;
    const site = `${rule.exact ? '=' : ''}${rule.domain}`;
    if (!out.includes(site)) out.push(site);
  }
  return out;
}

// browser_click・browser_type だけに書いた、場所の指定なしの deny・ask があるか。あれば browser_act は使わせない（承認しても、どのページの step も止まる）
export function clickRuleCoversAct(config: Pick<AppConfig, 'tools'>): boolean {
  return (['deny', 'ask'] as const).some(list => rulesIn(config.tools.permissions, list).some(rule => rule.kind === 'any' && coversAct(rule) && !rule.tools.has('browser_act')));
}

export function restrictedHost(config: Pick<AppConfig, 'tools'>, tool: 'browser_act' | 'web_fetch', lists: readonly ('deny' | 'ask')[] = ['deny', 'ask']): (host: string) => boolean {
  const rules = lists.flatMap(list => rulesIn(config.tools.permissions, list)).filter(rule => rule.tools.has(tool) || (tool === 'browser_act' && coversAct(rule)));
  return host => rules.some(rule => rule.kind === 'any' || (rule.kind === 'domain' && (!host || hostMatches(rule, host))));
}

// シェルの見張りに渡す語の並び（今までの tools.shell.allow / ask / deny と同じ、語の頭の比べ方）。ask・deny は、「残り全部」の無い決まりも頭の比べ方で扱う（聞く・断る側に倒す）。
// allow は「残り全部」のある決まりだけ渡す（* の無い決まりは、見張りの許しを広げない。その呼び出しは決まりの比べ方 permission-rules.ts で通る）
export function shellPrefixesOf(config: Pick<AppConfig, 'tools'>, list: RuleList): string[] {
  const out: string[] = [];
  for (const rule of rulesIn(config.tools.permissions, list)) {
    if (rule.kind !== 'shell' || !rule.words?.length || ![...rule.tools].some(tool => SHELL_TOOLS.has(tool))) continue;
    if (list === 'allow' && rule.rest !== true) continue;
    const entry = rule.words.join(' ');
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}
