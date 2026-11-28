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
//   tools.shell.allow / ask / deny の「git status」 → shell_run(git status *)（今までも語の頭で比べていた）
//   tools.deny の「~/.ssh」 → file_read(~/.ssh) と file_write(~/.ssh) の deny（シェルのパスの断りも、この 2 つから作る）
//   tools.outsideRoots: 'deny' → deny の outside_roots 1 行。'ask' は何も足さない（作業フォルダの外は既定で聞く）
//   tools.browser.sites の「example.com」「=example.com」 → browser_act(domain:example.com)・browser_act(domain:=example.com) の allow
// tools.deny が書かれていなかった設定は、今までの既定（~/.ssh・~/.aws・~/.gnupg）を deny に入れる。移したあとの古い鍵は消す（書き戻さない）
export const PERMISSION_LEGACY_KEYS = ['tools.shell.allow', 'tools.shell.ask', 'tools.shell.deny', 'tools.deny', 'tools.outsideRoots', 'tools.browser.sites'] as const;
const OLD_DENY_DEFAULT = ['~/.ssh', '~/.aws', '~/.gnupg'];

export function hasPermissionLegacy(raw: unknown): boolean {
  if (!isObject(raw) || !isObject(raw.tools)) return false;
  const tools = raw.tools;
  return Object.hasOwn(tools, 'deny') || Object.hasOwn(tools, 'outsideRoots')
    || (isObject(tools.shell) && ['allow', 'ask', 'deny'].some(list => Object.hasOwn(tools.shell as Record<string, unknown>, list)))
    || (isObject(tools.browser) && Object.hasOwn(tools.browser, 'sites'));
}

function rewritePermissions(config: Record<string, unknown>): string[] {
  if (!hasPermissionLegacy(config)) return [];
  const tools = config.tools as Record<string, unknown>;
  const had = isObject(tools.permissions);
  const permissions = (had ? tools.permissions : {}) as Record<string, unknown>;
  const list = (name: 'allow' | 'ask' | 'deny'): unknown[] => (Array.isArray(permissions[name]) ? permissions[name] : (permissions[name] = [])) as unknown[];
  const add = (name: 'allow' | 'ask' | 'deny', rule: string): void => { const rules = list(name); if (!rules.includes(rule)) rules.push(rule); };
  const rewritten: string[] = [];
  // permissions の無かった設定は、今までの tools.deny の既定から始める（tools.deny が書いてあれば、下でその中身に置き換わる）
  if (!had && !Object.hasOwn(tools, 'deny')) for (const p of OLD_DENY_DEFAULT) { add('deny', `file_read(${p})`); add('deny', `file_write(${p})`); }
  const shell = tools.shell;
  if (isObject(shell)) {
    for (const name of ['allow', 'ask', 'deny'] as const) {
      if (!Object.hasOwn(shell, name)) continue;
      for (const entry of Array.isArray(shell[name]) ? shell[name] as unknown[] : []) {
        if (typeof entry !== 'string' || !entry.trim()) continue;
        const rule = `shell_run(${entry.trim()} *)`;
        add(name, rule);
        rewritten.push(`tools.shell.${name} "${entry}" → tools.permissions.${name} "${rule}"`);
      }
      delete shell[name];
    }
  }
  if (Object.hasOwn(tools, 'deny')) {
    for (const entry of Array.isArray(tools.deny) ? tools.deny as unknown[] : []) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      add('deny', `file_read(${entry.trim()})`);
      add('deny', `file_write(${entry.trim()})`);
      rewritten.push(`tools.deny "${entry}" → tools.permissions.deny "file_read(${entry.trim()})", "file_write(${entry.trim()})"`);
    }
    delete tools.deny;
  }
  if (Object.hasOwn(tools, 'outsideRoots')) {
    if (tools.outsideRoots === 'deny') { add('deny', 'outside_roots'); rewritten.push('tools.outsideRoots "deny" → tools.permissions.deny "outside_roots"'); }
    delete tools.outsideRoots;
  }
  const browser = tools.browser;
  if (isObject(browser) && Object.hasOwn(browser, 'sites')) {
    for (const site of Array.isArray(browser.sites) ? browser.sites as unknown[] : []) {
      if (typeof site !== 'string' || !site.trim()) continue;
      const rule = `browser_act(domain:${site.trim()})`;
      add('allow', rule);
      rewritten.push(`tools.browser.sites "${site}" → tools.permissions.allow "${rule}"`);
    }
    delete browser.sites;
  }
  tools.permissions = permissions;
  return rewritten;
}

export function dropLegacy(raw: unknown): { config: unknown; dropped: string[]; rewritten: string[] } {
  if (!isObject(raw)) return { config: raw, dropped: [], rewritten: [] };
  const config = structuredClone(raw);
  const dropped = LEGACY_KEYS.filter(key => dropPath(config, key.path.split('.'))).map(key => key.path);
  const moved = hasPermissionLegacy(config);
  const rewritten = [...rewriteOllama(config), ...rewriteSearch(config), ...rewriteModelLimits(config), ...rewritePermissions(config)];
  return dropped.length || rewritten.length || moved ? { config, dropped, rewritten } : { config: raw, dropped, rewritten };
}
