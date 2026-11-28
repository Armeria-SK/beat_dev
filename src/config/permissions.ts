// 許可の決まり（tools.permissions）から、今までの設定の鍵が持っていた値を作る（許可の刷新 第 1 弾 手順 7）。
// 古い鍵（tools.shell.allow/ask/deny・tools.deny・tools.outsideRoots・tools.browser.sites）は config/legacy.ts が読むときに 1 回だけ移し、書き戻さない。
// 読む側（シェルの見張り・許可フォルダの断り・ブラウザの操作の一覧・外の実行役の対応表）は、ここから同じ効き目の値を受け取る。

import type { AppConfig } from './schema.ts';
import { parsePermissionRule, READ_TOOLS, SHELL_TOOLS, WRITE_TOOLS, type PermissionRule, type RuleList } from '../tools/permission-rules.ts';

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

// 作業フォルダの外: deny に outside_roots があれば断る。無ければ聞く（Claude Code と同じ既定）
export function outsideRootsOf(config: Pick<AppConfig, 'tools'>): 'ask' | 'deny' {
  return (config.tools.permissions?.deny ?? []).some(text => text.trim() === OUTSIDE_ROOTS_RULE) ? 'deny' : 'ask';
}

// ブラウザで聞かずにクリック・入力してよいサイト（今までの tools.browser.sites と同じ書き方。=example.com はそのホストだけ）
export function browserSitesOf(config: Pick<AppConfig, 'tools'>): string[] {
  const out: string[] = [];
  for (const rule of rulesIn(config.tools.permissions, 'allow')) {
    if (rule.kind !== 'domain' || !rule.tools.has('browser_act') || rule.domain === undefined) continue;
    const site = `${rule.exact ? '=' : ''}${rule.domain}`;
    if (!out.includes(site)) out.push(site);
  }
  return out;
}

// シェルの見張りに渡す語の並び（今までの tools.shell.allow / ask / deny と同じ、語の頭の比べ方）。「残り全部」の無い決まりも、頭の比べ方では同じに扱う
export function shellPrefixesOf(config: Pick<AppConfig, 'tools'>, list: RuleList): string[] {
  const out: string[] = [];
  for (const rule of rulesIn(config.tools.permissions, list)) {
    if (rule.kind !== 'shell' || !rule.words?.length || ![...rule.tools].some(tool => SHELL_TOOLS.has(tool))) continue;
    const entry = rule.words.join(' ');
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}
