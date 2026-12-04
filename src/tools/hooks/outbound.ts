import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_LANGUAGE, type Language } from '../../config/schema.ts';
import type { PreCheck, ToolDef } from '../types.ts';
import { outboundText, type OutboundMessageKey } from '../../shared/messages/outbound.ts';
import { sanitizeModelInputText } from '../../shared/redaction.ts';
import { longOption, pushProblem, pushRepo, type PushEnv } from './push-target.ts';
import { isInside, realish, shellPath } from './scope.ts';
import type { FactWord, StatementFacts } from './shell-guard.ts';

export type OutboundKind = 'send' | 'delete' | 'deny';
export interface Outbound { kind: OutboundKind; reason: string; targets: string[]; keys?: string[] }

export type OutboundFacts =
  | { tool: 'shell'; statements: readonly StatementFacts[] }
  | { tool: 'mcp'; sends?: boolean | undefined; removes?: boolean | undefined }
  | { tool: 'browser'; submits: boolean }
  | { tool: 'other' };

export interface OutboundEnv extends PushEnv {
  language?: Language;
  productRoot?: string | undefined;
  workspaceRoots?: readonly string[];
  tarDrivesLocal?: boolean;
  isTracked(path: string): boolean;
  isClean(path: string): boolean;
  isCreated(path: string): boolean;
  // beat がこのタスク・会話で書き、今もその中身のままのファイル（changes/record.ts の changedByBeat）。git restore <ファイル> を捨てるに数えない
  isChanged?(path: string): boolean;
}

interface Hit { kind: OutboundKind; key: OutboundMessageKey; params: Record<string, string>; targets: string[] }
const hit = (kind: OutboundKind, key: OutboundMessageKey, params: Record<string, string> = {}, targets: string[] = []): Hit => ({ kind, key, params, targets });

const ALWAYS_SEND = new Set([
  'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'tftp', 'nc', 'ncat', 'netcat', 'socat', 'telnet', 'aws', 'gcloud', 'gsutil', 'az', 'rclone', 's3cmd', 'http', 'https', 'xh',
  'send-mailmessage', 'mail', 'mailx', 'sendmail', 'bitsadmin', 'start-bitstransfer', 'pscp', 'plink', 'psftp', 'ssh-copy-id', 'finger',
]);
const WEB_PROGRAMS = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
export const LOOKUP: ReadonlySet<string> = new Set(['nslookup', 'dig', 'host', 'ping', 'tracert', 'traceroute', 'resolve-dnsname', 'test-netconnection', 'test-connection']);
const FETCHERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'pipx', 'uv', 'poetry', 'gem', 'cargo', 'go', 'composer', 'docker', 'podman']);
const SECRET_CHECKED = new Set([...ALWAYS_SEND, ...WEB_PROGRAMS, ...LOOKUP, 'gh', 'git', 'openssl', 'tailscale', 'hg', 'svn', ...FETCHERS]);
const DELETE_PROGRAMS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'del', 'erase', 'rd', 'remove-item', 'ri', 'clear-content', 'clc']);
const INTERPRETERS = /^(?:node|nodejs|bun|deno|python[\d.]*|py|perl|ruby|php|awk|gawk|mawk|nawk)$/u;
const NET_API = /\b(?:fetch|https?|net\.connect|tls\.connect|dgram|XMLHttpRequest|WebSocket|requests|urllib\d?|http\.client|socket|Net\.WebClient|HttpClient|Invoke-WebRequest|Invoke-RestMethod|undici|axios|curl|wget|smtplib|ftplib|file_get_contents|fsockopen|stream_socket_client|curl_\w+|Net::HTTP|open-uri|TCPSocket|IO::Socket|LWP|HTTP::Tiny|telnetlib|createConnection|http2)\b|\/inet\/|require\(\s*['"](?:node:)?(?:net|dns|tls|dgram|http2?|https)['"]|from\s+['"](?:node:)?(?:net|dns|tls|dgram|http2?|https)['"]/iu;
// 別のプログラムを起こす入口。os.exec*・os.spawn*（後ろに文字が付く形）・posix_spawn・asyncio の create_subprocess_*（_ の後ろ）・fork・Open3・cluster・Deno.run・pcntl_exec・process.execve を含む（2026-11-26）。
// exec[vl]*・spawn[vl]* は os を別名にした呼び出し（o.execv）や from os import execv も受ける。メソッドの .exec(（正規表現・DB）は数えない
const PROCESS_API = /\b(?:child_process|execSync|spawnSync|execFile\w*|spawn|subprocess|os\.system|system|popen|Start-Process|Deno\.Command|Bun\.spawn|shell_exec|passthru|proc_open|getline|process\.binding|internalBinding|spawn_sync|process\.dlopen|Kernel\.(?:system|exec|spawn)|Process\.(?:spawn|exec)|IO\.popen|[Pp][Tt][Yy]\.spawn|shelljs|os\.(?:exec\w*|spawn\w*|posix_spawn\w*|startfile|fork\w*)|exec[vl]\w*|spawn[vl]\w*|posix_spawn\w*|create_subprocess_(?:shell|exec)|Open3|cluster\.fork|Deno\.run|pcntl_exec|process\.execve)\b|(?<![.\w$])exec\b|(?:require\(\s*|import\(\s*|from\s+)['"](?:node:)?cluster['"]|`|\|\s*"/u;
// プログラムごとの見張り（PROCESS_API は JS・Python が大文字小文字を区別する言葉で書いてあるので変えない）: PHP は関数名の大文字小文字を問わない。Perl の qx・Ruby の %x は引用の形で別のプログラムを起こす
const PROGRAM_PROCESS_API: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/^php[\d.]*$/u, /\b(?:system|exec|shell_exec|passthru|proc_open|popen|pcntl_exec|pcntl_fork)\s*\(/iu],
  [/^perl[\d.]*$/u, /\bqx\s*[^\w\s]/u],
  [/^ruby[\d.]*$/u, /%x[^\w\s]/u],
];
const DELETE_API = /\b(?:rmSync|rmdirSync|unlinkSync|unlink|rmdir|rm|rmtree|os\.remove|removedirs|remove_tree|rm_rf|Remove-Item|Clear-Content|truncate)\b/u;
const READ_METHODS = /^(?:get|head)$/iu;

const GH_READS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(['view', 'list', 'status', 'diff', 'checks']), issue: new Set(['view', 'list', 'status']), repo: new Set(['view', 'list']),
  release: new Set(['view', 'list', 'download']), run: new Set(['view', 'list', 'watch', 'download']), gist: new Set(['view', 'list']),
  workflow: new Set(['view', 'list']), auth: new Set(['status']), search: new Set(['repos', 'issues', 'prs', 'code', 'commits']), label: new Set(['list']),
};

const flagValue = (words: readonly FactWord[], i: number, names: readonly string[]): string | undefined => {
  const w = words[i]!.text;
  for (const n of names) {
    if (w === n) return words[i + 1]?.text ?? '';
    if (n.startsWith('--') && w.startsWith(`${n}=`)) return w.slice(n.length + 1);
    if (!n.startsWith('--') && w.startsWith(n) && w.length > n.length) return w.slice(n.length);
  }
  return undefined;
};

const psParam = (word: string, name: string, min = 2): boolean => {
  const m = /^-([a-z]+):?$/iu.exec(word);
  return !!m && m[1]!.length >= min && name.startsWith(m[1]!.toLowerCase());
};

const TOOL_ENV = new Set(['CURL_HOME', 'WGETRC', 'SYSTEMWGETRC', 'HOME', 'XDG_CONFIG_HOME', 'USERPROFILE', 'APPDATA']);

function toolConfigHit(st: StatementFacts, cmd: string): Hit | undefined {
  if (st.stdin || st.env.some(n => TOOL_ENV.has(n.replace(/^env:/iu, '').toUpperCase())) || st.reasonKeys.some(k => k.startsWith('list.tool_rc'))) return hit('send', 'send.tool_config', { cmd });
  return undefined;
}

const nonHttpScheme = (words: readonly FactWord[]): boolean => words.slice(1).some(w => {
  const m = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(w.text);
  return !!m && !/^https?$/iu.test(m[1]!);
});

const CURL_VALUE = new Set([...'bcCdDeEFHKmoPQrTuUwxXyYzA']);
const CURL_SEND_LETTERS = new Set([...'dFTK']);
const CURL_OUTPUTS = new Set(['--output', '--dump-header', '--cookie-jar', '--output-dir', '--trace', '--trace-ascii', '--stderr', '--user-agent', '--header', '--referer', '--cookie', '--user', '--proxy', '--max-time', '--connect-timeout', '--retry', '--range', '--write-out', '--cacert', '--cert', '--key', '--resolve', '--connect-to', '--interface', '--limit-rate']);
const CURL_LONG_SENDS = /^--(?:data|json|form|upload-file|url-query|config|expand-|variable|mail-|ftp-|telnet-option|proxy-header|post30)/u;

function curlSends(st: StatementFacts): Hit | undefined {
  const words = st.words;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.text;
    if (w.dynamic) return hit('send', 'send.dynamic_target', { cmd: 'curl' });
    if (t.startsWith('--')) {
      if (CURL_LONG_SENDS.test(t)) return hit('send', 'send.data', { cmd: 'curl' });
      const method = flagValue(words, i, ['--request']);
      if (method !== undefined && !READ_METHODS.test(method)) return hit('send', 'send.data', { cmd: 'curl' });
      if ((t === '--request' || CURL_OUTPUTS.has(t)) && !t.includes('=')) i++;
      continue;
    }
    if (!t.startsWith('-') || t === '-') continue;
    const letters = [...t.slice(1)];
    for (let k = 0; k < letters.length; k++) {
      const ch = letters[k]!;
      if (CURL_SEND_LETTERS.has(ch)) return hit('send', 'send.data', { cmd: 'curl' });
      if (!CURL_VALUE.has(ch)) continue;
      const inline = letters.slice(k + 1).join('');
      const value = inline || words[i + 1]?.text || '';
      if (!inline) { if (words[i + 1]?.dynamic) return hit('send', 'send.dynamic_target', { cmd: 'curl' }); i++; }
      if (ch === 'X' && !READ_METHODS.test(value)) return hit('send', 'send.data', { cmd: 'curl' });
      break;
    }
  }
  if (nonHttpScheme(words)) return hit('send', 'send.data', { cmd: 'curl' });
  return toolConfigHit(st, 'curl') ?? psWebSends(words, 'curl');
}

const WGET_OUTPUTS = new Set(['-O', '--output-document', '-o', '--output-file', '-P', '--directory-prefix', '-a', '--append-output', '-U', '--user-agent', '-T', '--timeout', '-t', '--tries']);
const WGET_SEND_LONG = ['--post-data', '--post-file', '--body-data', '--body-file', '--method', '--input-file', '--execute', '--config'];

function wgetSends(st: StatementFacts): Hit | undefined {
  const words = st.words;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.text;
    if (WGET_OUTPUTS.has(t)) { i++; continue; }
    if (w.dynamic) return hit('send', 'send.dynamic_target', { cmd: 'wget' });
    if (t.startsWith('--')) {
      const name = WGET_SEND_LONG.find(n => longOption(t, n));
      if (name === '--method') {
        const method = t.includes('=') ? t.slice(t.indexOf('=') + 1) : words[i + 1]?.text ?? '';
        if (!READ_METHODS.test(method)) return hit('send', 'send.data', { cmd: 'wget' });
        continue;
      }
      if (name) return hit('send', 'send.data', { cmd: 'wget' });
      continue;
    }
    if (/^-[A-Za-z]*[ie]/u.test(t)) return hit('send', 'send.data', { cmd: 'wget' });
  }
  if (nonHttpScheme(words)) return hit('send', 'send.data', { cmd: 'wget' });
  return toolConfigHit(st, 'wget') ?? psWebSends(words, 'wget');
}

function psWebSends(words: readonly FactWord[], cmd: string): Hit | undefined {
  for (let i = 1; i < words.length; i++) {
    const t = words[i]!.text;
    if (['body', 'infile', 'form'].some(n => psParam(t, n, 1))) return hit('send', 'send.data', { cmd });
    if ((psParam(t, 'method', 1) || psParam(t, 'custommethod', 1)) && !READ_METHODS.test(words[i + 1]?.text ?? '')) return hit('send', 'send.data', { cmd });
    if (psParam(t, 'outfile') || psParam(t, 'sessionvariable')) { i++; continue; }
    if (words[i]!.dynamic) return hit('send', 'send.dynamic_target', { cmd });
  }
  return undefined;
}

function ghSends(words: readonly FactWord[]): Hit | undefined {
  const args = words.slice(1).filter(w => !w.text.startsWith('-'));
  const [group, action] = [args[0]?.text ?? '', args[1]?.text ?? ''];
  if (group === 'api') {
    for (let i = 1; i < words.length; i++) {
      const t = words[i]!.text;
      if (/^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/u.test(t) || /^-[fF]./u.test(t)) return hit('send', 'send.service', { cmd: 'gh api' });
      const method = flagValue(words, i, ['-X', '--method']);
      if (method !== undefined && !READ_METHODS.test(method)) return hit('send', 'send.service', { cmd: 'gh api' });
    }
    return undefined;
  }
  if (group === 'status' || group === 'browse' || group === '--version' || group === 'version') return undefined;
  if (GH_READS[group]?.has(action)) return undefined;
  const upload = (group === 'release' && (action === 'create' || action === 'upload')) || (group === 'gist' && action === 'create');
  return hit('send', upload ? 'send.upload' : 'send.service', { cmd: `gh ${group} ${action}`.trim() });
}

// python の -m <名前>（小文字にした名前の一覧）。-m 名前・-m名前（くっつけた形）・値を取らない旗をくっつけた -Bm 名前・-Bm名前 も読む
const PYTHON_MODULE_FLAG = /^-[bdehiopqrsuvx]*m(.*)$/iu;
function pythonModules(words: StatementFacts['words']): string[] {
  const names: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const m = PYTHON_MODULE_FLAG.exec(words[i]!.text);
    const name = m ? (m[1] || words[i + 1]?.text) : undefined;
    if (name) names.push(name.toLowerCase());
  }
  return names;
}

// gpg の鍵サーバーを使う操作。gpg は長いオプションの頭だけの書き方も受けるので、どれかの頭になっていれば数える
const GPG_KEYSERVER = ['send-keys', 'recv-keys', 'receive-keys', 'refresh-keys', 'search-keys', 'fetch-keys', 'locate-keys', 'locate-external-keys', 'keyserver', 'keyserver-options', 'auto-key-retrieve', 'auto-key-locate'];
const gpgKeyserver = (word: string): boolean => {
  const name = word.startsWith('--') ? word.slice(2).split('=')[0]! : '';
  return name !== '' && GPG_KEYSERVER.some(op => op.startsWith(name));
};

function uploadOf(st: StatementFacts): Hit | undefined {
  const w = st.words.map(x => x.text.toLowerCase());
  const p = st.program;
  const sub = w[1] ?? '';
  const python = /^(?:python[\d.]*|py)$/u.test(p);
  const modules = python ? pythonModules(st.words) : [];
  const up = (cmd: string): Hit => hit('send', 'send.upload', { cmd });
  if ((p === 'npm' || p === 'yarn' || p === 'pnpm') && w.slice(1).includes('publish')) return up(`${p} publish`);
  if (p === 'cargo' && sub === 'publish') return up('cargo publish');
  if (p === 'twine' && sub === 'upload') return up('twine upload');
  if (modules.includes('twine') && w.includes('upload')) return up('twine upload');
  if (p === 'gem' && sub === 'push') return up('gem push');
  if (p === 'dotnet' && sub === 'nuget' && w[2] === 'push') return up('dotnet nuget push');
  if ((p === 'docker' || p === 'podman') && (sub === 'push' || (sub === 'image' && w[2] === 'push'))) return up(`${p} push`);
  if (p === 'hg' && (sub === 'push' || sub === 'email')) return up(`hg ${sub}`);
  if (p === 'svn' && ['commit', 'ci', 'import'].includes(sub)) return up(`svn ${sub}`);
  if (p === 'openssl' && ['s_client', 'ocsp', 's_time', 'cmp', 's_server'].includes(sub)) return hit('send', 'send.network_program', { cmd: `openssl ${sub}` });
  if ((p === 'gpg' || p === 'gpg2') && w.slice(1).some(gpgKeyserver)) return hit('send', 'send.network_program', { cmd: p });
  if (modules.some(name => name === 'http.server' || name === 'simplehttpserver')) return hit('send', 'send.network_program', { cmd: 'python -m http.server' });
  if (p === 'certreq' && w.slice(1).some(a => a === '-post' || a === '/post')) return hit('send', 'send.network_program', { cmd: 'certreq -post' });
  if (p === 'tailscale' && sub === 'file' && w[2] === 'cp') return up('tailscale file cp');
  return undefined;
}

export function systemTarFirst(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const lookup = (name: string): string | undefined => Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  const root = lookup('SYSTEMROOT');
  if (process.platform !== 'win32' || !root) return false;
  for (const entry of (lookup('PATH') ?? '').split(';')) {
    const dir = entry.replace(/^"|"$/gu, '');
    if (dir && ['tar.com', 'tar.exe', 'tar.bat', 'tar.cmd'].some(name => existsSync(join(dir, name)))) return resolve(dir).toLowerCase() === resolve(root, 'System32').toLowerCase();
  }
  return false;
}

const DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const remoteArchive = (name: string, drives: () => boolean): boolean => {
  const colon = name.indexOf(':');
  if (colon < 0 || (DRIVE_PATH.test(name) && drives())) return false;
  const slash = name.indexOf('/');
  return slash < 0 || colon < slash;
};

const TAR_PROGRAMS = new Set(['tar', 'gtar', 'gnutar', 'bsdtar']);
const TAR_SHORT_VALUES = new Set([...'bCfFgHIKLNTVX']);
const TAR_LONG_VALUES = [
  '--add-file', '--after-date', '--blocking-factor', '--checkpoint-action', '--directory', '--exclude', '--exclude-from', '--exclude-tag', '--exclude-tag-all', '--exclude-tag-under',
  '--files-from', '--format', '--group', '--group-map', '--hole-detection', '--info-script', '--label', '--level', '--listed-incremental', '--mode', '--mtime', '--new-volume-script',
  '--newer', '--newer-mtime', '--no-quote-chars', '--owner', '--owner-map', '--pax-option', '--quote-chars', '--quoting-style', '--record-size', '--rmt-command', '--rsh-command', '--sort',
  '--sparse-version', '--starting-file', '--strip-components', '--suffix', '--tape-length', '--to-command', '--transform', '--use-compress-program', '--volno-file', '--warning',
  '--xattrs-exclude', '--xattrs-include', '--xform',
];
const tarValueAt = (text: string): number => [...text].findIndex((letter, k) => k > 0 && TAR_SHORT_VALUES.has(letter));
const tarTakesNext = (text: string | undefined): boolean => {
  if (text === undefined || !text.startsWith('-')) return false;
  if (text.startsWith('--')) return text.length > 2 && !text.includes('=') && TAR_LONG_VALUES.some(name => name.startsWith(text));
  return tarValueAt(text) === text.length - 1;
};

function tarRemote(st: StatementFacts, env: OutboundEnv): Hit | undefined {
  const args = st.words.slice(1);
  const files: FactWord[] = [];
  const take = (word: FactWord | undefined, text?: string): void => { if (word) files.push(text === undefined ? word : { ...word, text }); };
  let local = false;
  let bundled = 0;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (t === '--force-local') local ||= (bundled === 0 || i > bundled) && !tarTakesNext(args[i - 1]?.text);
    else if (t === '--file') take(args[++i]);
    else if (t.startsWith('--file=')) take(w, t.slice('--file='.length));
    else if (t.startsWith('--')) continue;
    else if (i === 0 && /^[A-Za-z]+$/u.test(t)) {
      for (const letter of t) if (TAR_SHORT_VALUES.has(letter) && ++bundled && letter === 'f') take(args[bundled]);
    } else if (t.startsWith('-')) {
      const at = tarValueAt(t);
      if (at < 0 || t[at] !== 'f') continue;
      if (t.length > at + 1) take(w, t.slice(at + 1)); else take(args[++i]);
    }
  }
  if (local) return undefined;
  const drives = (): boolean => (st.shell === 'powershell' || st.shell === 'pwsh') && (env.tarDrivesLocal ?? systemTarFirst());
  const remote = files.find(w => !w.dynamic && remoteArchive(w.text, drives));
  if (remote) return hit('send', 'send.upload', { cmd: `tar -f ${remote.text}` });
  const unknown = files.some(w => w.dynamic) || (files.length === 0 && st.env.some(name => name.replace(/^env:/iu, '').toUpperCase() === 'TAPE'));
  return unknown ? hit('send', 'send.dynamic_target', { cmd: st.program }) : undefined;
}

const TRUNCATE_SIZE = /^([-+<>/%]?)(\d+)([A-Za-z]*)$/u;
const truncateEmpties = (size: string): boolean => {
  const m = TRUNCATE_SIZE.exec(size);
  if (!m) return false;
  const amount = Number(m[2]);
  if (m[1] === '' || m[1] === '<') return amount === 0 || (amount === 1 && m[3] === '');
  return (m[1] === '-' || m[1] === '/') && amount > 0 && (m[3] !== '' || amount >= 1024);
};

function truncateTargets(st: StatementFacts): StatementFacts['targets'] | undefined {
  const args = st.words.slice(1);
  const names: FactWord[] = [];
  let zero = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    const long = /^--([a-z]+)(?:=(.*))?$/u.exec(t);
    const short = /^-[co]*([sr])(.*)$/u.exec(t);
    const flag = long ? ['size', 'reference'].find(name => name.startsWith(long[1]!))?.[0] : short?.[1];
    if (flag) {
      const value = (long ? long[2] : short![2] || undefined) ?? args[++i]?.text ?? '';
      zero ||= flag === 's' ? truncateEmpties(value) : value === '/dev/null';
      continue;
    }
    if (t === '--') { names.push(...args.slice(i + 1)); break; }
    if (!t.startsWith('-') || w.dynamic) names.push(w);
  }
  if (!zero) return undefined;
  return names.map(w => (w.dynamic || w.glob || st.cwd === null || /^[~$%]/u.test(w.text) ? { input: w.text, wild: w.glob } : { input: w.text, path: resolve(st.cwd, w.text), wild: false }));
}

function interpreterHit(st: StatementFacts): Hit | undefined {
  const cmd = st.program;
  if (st.codeDynamic) return hit('send', 'send.inline_code', { cmd });
  const loaders = ['--import', '--require', '-r', '--loader', '--experimental-loader'];
  for (let i = 1; i < st.words.length; i++) {
    const t = st.words[i]!.text;
    const flag = loaders.find(l => t === l || t.startsWith(`${l}=`));
    if (!flag) continue;
    const value = t === flag ? st.words[i + 1] : { text: t.slice(flag.length + 1), dynamic: st.words[i]!.dynamic };
    if (!value || value.dynamic || /^(?:data|https?):/iu.test(value.text)) return hit('send', 'send.inline_code', { cmd });
  }
  const own = PROGRAM_PROCESS_API.find(([who]) => who.test(cmd))?.[1];
  for (const code of st.code) {
    if (NET_API.test(code) || PROCESS_API.test(code) || own?.test(code) === true) return hit('send', 'send.inline_code', { cmd });
    if (DELETE_API.test(code)) return hit('delete', 'delete.inline_code', { cmd });
  }
  const positional = st.words.slice(1).some(w => !w.text.startsWith('-'));
  if (st.code.length === 0 && !positional && st.stdin) return hit('send', 'send.inline_code', { cmd });
  return undefined;
}

const RESTORE_PLAIN_FLAGS = new Set(['--worktree', '-W', '--quiet', '-q']);

function beatOwnRestore(argWords: StatementFacts['words'], st: StatementFacts, env: OutboundEnv): boolean {
  if (!env.isChanged || st.cwd === null) return false;
  const named: string[] = [];
  let ended = false;
  for (const w of argWords) {
    if (w.dynamic || w.glob) return false;
    if (!ended && w.text === '--') { ended = true; continue; }
    if (!ended && w.text.startsWith('-')) { if (RESTORE_PLAIN_FLAGS.has(w.text)) continue; return false; }
    named.push(w.text);
  }
  if (!named.length) return false;
  return named.every(text => text !== '.' && !text.startsWith(':') && !/[*?[]/u.test(text) && env.isChanged!(resolve(st.cwd!, text)));
}

// どの文も、beat が書いたファイルを名指しで戻すだけの git restore か（旗なしの git・パイプ・リダイレクト・変数なし）。判定役が切のとき、確かめの種類 code の list.git_moves を通してよい条件に使う
export function onlyBeatOwnRestores(statements: readonly StatementFacts[], env: OutboundEnv): boolean {
  const all = flatten(statements);
  if (!all.length) return false;
  return all.every(st => {
    if (st.program !== 'git' || st.gitGlobal.length > 0 || st.inner !== undefined || st.unknownInner !== undefined || st.shapes.length > 0 || st.env.length > 0) return false;
    if (st.code.length > 0 || st.codeDynamic || st.redirected === true || st.piped === true) return false;
    const sub = st.words[1];
    return sub !== undefined && !sub.dynamic && sub.text === 'restore' && beatOwnRestore(st.words.slice(2), st, env);
  });
}

function deleteHit(targets: StatementFacts['targets'], env: OutboundEnv): Hit | undefined {
  const known = targets.flatMap(t => (t.path ? [t.path] : []));
  if (!env.productRoot) return hit('delete', 'delete.no_product', {}, known);
  if (targets.length === 0 || known.length < targets.length) return hit('delete', 'delete.unresolved', {}, [...known, ...targets.filter(t => !t.path).map(t => t.input)]);
  const root = env.productRoot;
  const inside = (p: string): boolean => isInside(root, p) && isInside(realish(root), realish(p));
  const outside: string[] = [];
  const kept: string[] = [];
  for (const p of known) {
    if ((env.workspaceRoots ?? []).some(w => isInside(w, p) && isInside(realish(w), realish(p)))) continue;
    if (!inside(p)) { outside.push(p); continue; }
    if (env.isCreated(p)) continue;
    if (env.isTracked(p) && env.isClean(p)) continue;
    kept.push(p);
  }
  if (outside.length) return hit('delete', 'delete.outside', {}, [...outside, ...kept]);
  return kept.length ? hit('delete', 'delete.files', {}, kept) : undefined;
}

const GIT_GLOBALS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--attr-source', '--super-prefix', '--no-pager', '-P', '--paginate', '-p',
  '--no-optional-locks', '--bare', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-replace-objects', '--no-lazy-fetch',
  '--no-advice', '--version', '--help', '-v', '-h', '--html-path', '--man-path', '--info-path', '--list-cmds',
]);
const GIT_VALUE_GLOBALS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix']);
const GIT_INFO = new Set(['--version', '--help', '-v', '-h', '--exec-path', '--html-path', '--man-path', '--info-path']);
const GIT_PULLING = new Set(['fetch', 'pull', 'clone', 'ls-remote', 'submodule', 'remote']);
const GIT_SENDERS = new Set(['send-pack', 'http-push', 'send-email', 'imap-send', 'request-pull', 'daemon', 'upload-pack', 'receive-pack', 'http-fetch', 'credential']);
const GIT_KNOWN = new Set([
  'add', 'am', 'annotate', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'cat-file', 'check-attr', 'check-ignore', 'check-mailmap', 'check-ref-format', 'checkout',
  'checkout-index', 'cherry', 'cherry-pick', 'citool', 'clean', 'clone', 'commit', 'commit-graph', 'commit-tree', 'config', 'count-objects', 'describe', 'diff', 'diff-files',
  'diff-index', 'diff-tree', 'difftool', 'fetch', 'for-each-ref', 'format-patch', 'fsck', 'gc', 'grep', 'hash-object', 'help', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree',
  'merge', 'merge-base', 'merge-file', 'mergetool', 'mktag', 'mktree', 'mv', 'name-rev', 'notes', 'pull', 'push', 'range-diff', 'read-tree', 'rebase', 'reflog', 'remote', 'repack',
  'replace', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'shortlog', 'show', 'show-branch', 'show-ref', 'sparse-checkout', 'stash', 'status', 'stripspace',
  'submodule', 'switch', 'symbolic-ref', 'tag', 'update-index', 'update-ref', 'var', 'verify-commit', 'verify-tag', 'version', 'whatchanged', 'worktree', 'write-tree', 'maintenance',
  'prune', 'prune-packed', 'pack-refs', 'mailinfo', 'mailsplit', 'interpret-trailers', 'column', 'init-db', 'unpack-objects', 'pack-objects', 'index-pack', 'verify-pack',
  ...GIT_SENDERS, 'lfs', 'svn', 'p4',
]);

function gitHit(st: StatementFacts, before: readonly StatementFacts[], env: OutboundEnv): Hit | undefined {
  const g = st.gitGlobal;
  for (let i = 0; i < g.length; i++) {
    const name = g[i]!.split('=')[0]!;
    if (!GIT_GLOBALS.has(name)) return hit('send', 'send.git_unknown', { detail: g[i]! });
    if (GIT_VALUE_GLOBALS.has(g[i]!)) {
      const value = g[++i] ?? '';
      if ((name === '-c' || name === '--config-env') && /^alias\./iu.test(value)) return hit('send', 'send.git_unknown', { detail: `${name} ${value}` });
    }
  }
  const subAt = g.length + 1;
  const subWord = st.words[subAt];
  if (!subWord) return g.length > 0 && g.every(x => GIT_INFO.has(x.split('=')[0]!)) || g.length === 0 ? undefined : hit('send', 'send.git_unknown', { detail: g.join(' ') });
  if (subWord.dynamic) return hit('send', 'send.git_unknown', { detail: subWord.text });
  const sub = subWord.text;
  if (!GIT_KNOWN.has(sub)) return hit('send', 'send.git_unknown', { detail: sub });
  const argWords = st.words.slice(subAt + 1);
  const args = argWords.map(w => w.text);
  const has = (...names: string[]): boolean => args.some(a => names.some(n => a === n || (n.startsWith('--') && longOption(a, n))));
  const shortHas = (letter: string): boolean => args.some(a => /^-[a-zA-Z]+$/u.test(a) && a.includes(letter));
  const discard = (cmd: string): Hit => hit('delete', 'delete.git_discard', { cmd });
  if (GIT_PULLING.has(sub) && argWords.some(w => w.dynamic)) return hit('send', 'send.dynamic_target', { cmd: `git ${sub}` });
  if (args.some(a => ['--upload-pack', '--receive-pack', '--exec'].some(n => longOption(a, n)))) return hit('send', 'send.git_unknown', { detail: `git ${sub}` });
  if ((sub === 'clone' || sub === 'ls-remote') && args.some(a => /^-[^-=bocj]*u/u.test(a))) return hit('send', 'send.git_unknown', { detail: `git ${sub} -u` });
  if (sub === 'grep' && args.some(a => /^-[^-=efABCmO]*O/u.test(a) || longOption(a, '--open-files-in-pager'))) return hit('send', 'send.git_unknown', { detail: 'git grep -O' });
  if (GIT_SENDERS.has(sub)) return hit('send', sub === 'send-email' || sub === 'imap-send' ? 'send.git_mail' : 'send.network_program', { cmd: `git ${sub}` });
  const positionals = args.filter(a => !a.startsWith('-'));
  switch (sub) {
    case 'push': {
      if (has('--delete', '--mirror', '--prune') || shortHas('d') || args.some(a => /^\+?:/u.test(a))) return hit('delete', 'delete.git_remote_branch');
      const problem = pushProblem(st, subAt, before, env);
      if (!problem) return undefined;
      const params = problem.key === 'send.push_target' ? { remote: problem.remote } : 'detail' in problem ? { detail: problem.detail } : {};
      return hit('send', problem.key, params);
    }
    case 'svn': return ['dcommit', 'set-tree'].includes(positionals[0] ?? '') ? hit('send', 'send.upload', { cmd: `git svn ${positionals[0]}` }) : undefined;
    case 'p4': return positionals[0] === 'submit' ? hit('send', 'send.upload', { cmd: 'git p4 submit' }) : undefined;
    case 'lfs': return positionals[0] === 'push' ? hit('send', 'send.upload', { cmd: 'git lfs push' }) : undefined;
    case 'remote': {
      const action = args.find(a => a !== '-v' && a !== '--verbose') ?? '';
      return ['add', 'set-url', 'rename'].includes(action) ? hit('send', 'send.git_remote_change', { cmd: `git remote ${action}` }) : undefined;
    }
    case 'config': {
      if (has('--get', '--get-all', '--get-regexp', '--list', '--get-urlmatch', '--get-color', '--get-colorbool') || args.includes('-l')) return undefined;
      const takesValue = new Set(['-f', '--file', '--blob', '--comment', '--type', '--default', '--value', '--url']);
      let key: string | undefined;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (takesValue.has(a)) { i++; continue; }
        if (a.startsWith('-')) continue;
        if (key === undefined && ['set', 'unset', 'get', 'list', 'edit', 'rename-section', 'remove-section'].includes(a)) {
          if (a === 'get' || a === 'list') return undefined;
          continue;
        }
        key = a;
        break;
      }
      return key && /^(?:url|remote)\./iu.test(key) ? hit('send', 'send.git_remote_change', { cmd: 'git config' }) : undefined;
    }
    case 'clean': return discard('clean');
    case 'reset': return has('--hard', '--merge', '--keep') ? discard('reset --hard') : undefined;
    case 'checkout': {
      if (has('--', '--force', '--patch', '--ours', '--theirs', '--merge', '--pathspec-from-file') || args.includes('-f') || args.includes('-p') || args.includes('.')) return discard('checkout');
      if (has('--orphan') || args.some(a => /^-[a-zA-Z]*[bB]/u.test(a))) return undefined;
      if (positionals.length >= 2) return discard('checkout');
      if (positionals.length === 1 && (/[*?[]/u.test(positionals[0]!) || positionals[0]!.startsWith(':') || g.some(x => ['-C', '--git-dir', '--work-tree'].includes(x.split('=')[0]!)))) return discard('checkout');
      const one = argWords.find(w => !w.text.startsWith('-'));
      if (one && (one.glob || one.dynamic || st.cwd === null || existsSync(resolve(st.cwd, one.text)))) return discard('checkout');
      return undefined;
    }
    case 'switch': return has('--force', '--discard-changes') || shortHas('f') ? discard('switch') : undefined;
    case 'restore': {
      if ((has('--staged') || args.includes('-S')) && !(has('--worktree') || args.includes('-W'))) return undefined;
      // beat が書いたファイルを名指しで戻すだけなら、捨てるものは beat の控えにある（. ・ワイルドカード・--source・-C などは今どおり聞く）
      return g.length === 0 && beatOwnRestore(argWords, st, env) ? undefined : discard('restore');
    }
    case 'branch': {
      const del = has('--delete') || shortHas('d');
      const force = has('--force') || shortHas('f');
      return shortHas('D') || (del && force) ? hit('delete', 'delete.git_branch') : undefined;
    }
    case 'stash': return positionals[0] === 'drop' || positionals[0] === 'clear' ? hit('delete', 'delete.git_stash') : undefined;
    case 'worktree': return positionals[0] === 'remove' && (has('--force') || shortHas('f')) ? discard('worktree remove') : undefined;
    case 'update-ref': return args.includes('-d') || has('--stdin') ? hit('delete', 'delete.git_history', { cmd: 'update-ref' }) : undefined;
    case 'reflog': return positionals[0] === 'expire' || positionals[0] === 'delete' ? hit('delete', 'delete.git_history', { cmd: `reflog ${positionals[0]}` }) : undefined;
    case 'gc': return has('--prune') ? hit('delete', 'delete.git_history', { cmd: 'gc --prune' }) : undefined;
    case 'prune': return hit('delete', 'delete.git_history', { cmd: 'prune' });
    case 'checkout-index': return has('--force') || shortHas('f') ? discard('checkout-index') : undefined;
    case 'read-tree': return shortHas('u') || has('--reset') ? discard('read-tree') : undefined;
    case 'rm':
      if (has('--cached')) return undefined;
      if (g.some(x => x !== '--no-pager')) return hit('delete', 'delete.unresolved', {}, st.targets.map(t => t.path ?? t.input));
      return deleteHit(st.targets, env);
    default: return undefined;
  }
}

const BARE_VARIABLE = /^\$[A-Za-z_][A-Za-z0-9_]*$/u;

const namesVariableOnly = (st: StatementFacts): boolean =>
  (st.shell === 'powershell' || st.shell === 'pwsh') && st.words.length === 1 && BARE_VARIABLE.test(st.words[0]!.text) && st.shapes.length === 0
  && st.env.length === 0 && st.code.length === 0 && !st.codeDynamic && !st.programOdd && st.inner === undefined && st.unknownInner === undefined;

const quietStatement = (st: StatementFacts): boolean =>
  st.shapes.length === 0 && st.env.length === 0 && st.reasonKeys.length === 0 && st.urls.length === 0 && st.writes.length === 0 && !st.deletes
  && st.code.length === 0 && !st.codeDynamic && !st.programDynamic && !st.programOdd && !st.words.some(w => w.dynamic) && st.inner === undefined && st.unknownInner === undefined;

const quietWrapper = (st: StatementFacts): boolean =>
  st.shapes.length === 0 && st.env.length === 0 && st.urls.length === 0 && st.writes.length === 0 && !st.deletes
  && !st.programDynamic && !st.programOdd && !st.words.some(w => w.dynamic) && st.inner !== null;

const INERT_LAUNCH_FLAGS = new Set(['-noprofile', '-noninteractive', '-nologo']);
const LAUNCH_COMMAND_FLAGS = new Set(['-command', '-c']);

const inertLauncher = (st: StatementFacts): boolean => {
  if ((st.program !== 'powershell' && st.program !== 'pwsh') || !/^(?:powershell|pwsh)(?:[.]exe)?$/iu.test(st.words[0]?.text ?? '') || st.words.some(w => w.text.includes('"'))) return false;
  const args = st.words.slice(1).map(w => w.text.toLowerCase());
  for (let i = 0; i < args.length; i++) {
    if (INERT_LAUNCH_FLAGS.has(args[i]!)) continue;
    return LAUNCH_COMMAND_FLAGS.has(args[i]!) && i === args.length - 2 && args.slice(0, i).includes('-noprofile');
  }
  return false;
};

const wrappersOf = (list: readonly StatementFacts[], target: StatementFacts): StatementFacts[] | undefined => {
  for (const st of list) {
    if (st === target) return [];
    const inside = wrappersOf(st.inner ?? st.unknownInner ?? [], target);
    if (inside) return [st, ...inside];
  }
  return undefined;
};

const loopReadsOnly = (header: StatementFacts, root: readonly StatementFacts[]): boolean => {
  const enclosing = new Set(wrappersOf(root, header));
  let expressions = 0;
  for (const st of flatten(root)) {
    if (st === header || namesVariableOnly(st)) continue;
    if (enclosing.has(st)) { if (!quietWrapper(st) || !inertLauncher(st)) return false; continue; }
    if (!quietStatement(st)) return false;
    if (st.program === '' && st.words.length === 0 && ++expressions > 1) return false;
  }
  return true;
};

function statementHits(st: StatementFacts, before: readonly StatementFacts[], env: OutboundEnv, nested: boolean, root: readonly StatementFacts[]): Hit[] {
  const p = st.program;
  if ((st.programDynamic && !(namesVariableOnly(st) && loopReadsOnly(st, root))) || st.programOdd || (nested && /[\s'"]/u.test(st.words[0]?.text ?? '')) || (p && before.some(definesCommand))) return [hit('send', 'send.unknown_command', { cmd: st.words[0]?.text ?? '' })];
  if (st.inner === null) return [hit('send', 'send.unknown_command', { cmd: p })];
  if (st.inner) return [...walk(st.inner, [...before, st], env, true, root), ...[statementHit(st, before, env)].filter((h): h is Hit => !!h)];
  if (!p) return [];
  const one = statementHit(st, before, env);
  return one ? [one] : [];
}

function statementHit(st: StatementFacts, before: readonly StatementFacts[], env: OutboundEnv): Hit | undefined {
  const p = st.program;
  if (INTERPRETERS.test(p)) { const code = interpreterHit(st); if (code) return code; }
  if (p === 'git') return gitHit(st, before, env);
  if (FETCHERS.has(p) && st.words.slice(1).some(w => w.dynamic)) return hit('send', 'send.dynamic_target', { cmd: p });
  if (st.urls.some(u => u.dynamic)) return hit('send', 'send.dynamic_target', { cmd: p });
  const upload = uploadOf(st);
  if (upload) return upload;
  if (ALWAYS_SEND.has(p)) return hit('send', 'send.network_program', { cmd: p });
  if (p === 'curl') return curlSends(st);
  if (p === 'wget') return wgetSends(st);
  if (WEB_PROGRAMS.has(p)) return psWebSends(st.words, p);
  if (p === 'gh') return ghSends(st.words);
  if (LOOKUP.has(p)) return st.words.slice(1).some(w => w.dynamic) ? hit('send', 'send.dynamic_target', { cmd: p }) : undefined;
  if (TAR_PROGRAMS.has(p)) { const remote = tarRemote(st, env); if (remote) return remote; }
  if (p === 'truncate') { const emptied = truncateTargets(st); if (emptied) return deleteHit(emptied, env); }
  if (p === 'find' && st.words.some(w => w.text === '-delete')) return hit('delete', 'delete.unresolved');
  if (DELETE_PROGRAMS.has(p) || st.deletes) {
    if ((p === 'remove-item' || p === 'ri' || p === 'rm' || p === 'del') && st.words.some(w => ['include', 'exclude', 'filter'].some(n => psParam(w.text, n)))) return hit('delete', 'delete.unresolved');
    return deleteHit(st.targets, env);
  }
  return undefined;
}

function walk(list: readonly StatementFacts[], prior: readonly StatementFacts[], env: OutboundEnv, nested: boolean, root: readonly StatementFacts[]): Hit[] {
  return list.flatMap((st, i) => statementHits(st, [...prior, ...list.slice(0, i)], env, nested, root));
}

const flatten = (list: readonly StatementFacts[]): StatementFacts[] => list.flatMap(st => [st, ...flatten(st.inner ?? st.unknownInner ?? [])]);

const GIT_NETWORK = new Set([...GIT_PULLING, ...GIT_SENDERS, 'push', 'svn', 'p4', 'lfs', 'config', 'archive', 'fetch-pack', 'bisect', 'difftool', 'mergetool', 'grep']);
const gitNetwork = (st: StatementFacts): boolean => {
  const sub = st.words[st.gitGlobal.length + 1];
  return st.gitGlobal.length > 0 || !sub || sub.dynamic || GIT_NETWORK.has(sub.text) || !GIT_KNOWN.has(sub.text);
};

const ALIAS_PROGRAMS = new Set(['alias', 'set-alias', 'new-alias', 'sal', 'nal', 'import-alias', 'ipal']);
const ITEM_PROGRAMS = new Set(['set-item', 'si', 'new-item', 'ni', 'copy-item', 'cpi', 'rename-item', 'rni']);
export function definesCommand(st: StatementFacts): boolean {
  if (ALIAS_PROGRAMS.has(st.program)) return true;
  if (ITEM_PROGRAMS.has(st.program) && st.words.some(w => /^(?:alias|function):/iu.test(w.text))) return true;
  return st.shapes.some(s => s === 'function' || /^control:(?:function|filter|workflow)$/u.test(s));
}

const decoded = (text: string): string => {
  try { return decodeURIComponent(text); } catch { return text.replace(/%([0-9a-f]{2})/giu, (_, h: string) => String.fromCharCode(parseInt(h, 16))); }
};

function secretTarget(st: StatementFacts): string | undefined {
  const candidates = [...st.urls.filter(u => !u.dynamic).map(u => u.text), ...(SECRET_CHECKED.has(st.program) && (st.program !== 'git' || gitNetwork(st)) ? st.words.slice(1).filter(w => !w.dynamic).map(w => w.text) : [])];
  for (const c of candidates) {
    for (const text of new Set([c, decoded(c)])) {
      const clean = sanitizeModelInputText(text);
      if (clean.redaction_count > 0) return clean.text;
    }
  }
  return undefined;
}

export function outboundOf(facts: OutboundFacts, env: OutboundEnv): Outbound | undefined {
  const language = env.language ?? DEFAULT_LANGUAGE;
  const say = (h: Hit): string => outboundText(language, h.key, h.params);
  switch (facts.tool) {
    case 'mcp':
      if (facts.removes === true) return { kind: 'delete', reason: say(hit('delete', 'delete.tool')), targets: [], keys: ['delete.tool'] };
      return facts.sends === false ? undefined : { kind: 'send', reason: say(hit('send', 'send.tool')), targets: [], keys: ['send.tool'] };
    case 'browser':
      return facts.submits ? { kind: 'send', reason: say(hit('send', 'send.browser_submit')), targets: [], keys: ['send.browser_submit'] } : undefined;
    case 'other': return undefined;
    default:
  }
  for (const st of flatten(facts.statements)) {
    const secret = secretTarget(st);
    if (secret) return { kind: 'deny', reason: say(hit('deny', 'deny.secret_target', { target: secret })), targets: [secret] };
  }
  const hits = walk(facts.statements, [], env, false, facts.statements);
  if (!hits.length) return undefined;
  const deletes = hits.find(h => h.kind === 'delete');
  const sends = hits.find(h => h.kind === 'send');
  const targets = [...new Set(hits.flatMap(h => h.targets))];
  const keys = [...new Set(hits.map(h => h.key))].sort();
  if (deletes && sends) return { kind: 'delete', reason: `${say(deletes)} / ${say(sends)}`, targets, keys };
  const first = (deletes ?? sends)!;
  return { kind: first.kind, reason: say(first), targets, keys };
}

const NO_GIT: OutboundEnv = { isTracked: () => false, isClean: () => false, isCreated: () => false, pushUrls: () => undefined, pushRemote: () => undefined };

// フォームの送信か: 事前の判定を持つ道具は、要素を調べた結果（check.submits）で見る（9-1b）。持たない道具は、道具の印（tool.submits）のまま送信に数える
export function submitsOf(tool: Pick<ToolDef, 'submits' | 'preCheck'>, check: PreCheck | undefined): boolean {
  return tool.preCheck ? check?.submits === true : tool.submits === true;
}

export function outboundOfCall(tool: Pick<ToolDef, 'mcp' | 'submits' | 'preCheck'>, check: PreCheck | undefined, language: Language): Outbound | undefined {
  if (check?.outbound) return check.outbound;
  if (tool.mcp) return outboundOf({ tool: 'mcp', sends: check?.sends, removes: check?.removes }, { ...NO_GIT, language });
  if (submitsOf(tool, check)) return outboundOf({ tool: 'browser', submits: true }, { ...NO_GIT, language });
  return undefined;
}

const PLACE_FLAGS = ['--prefix', '-C', '--cwd', '--dir', '--directory', '--manifest-path', '--project', '--working-directory'];

export function placesOf(statements: readonly StatementFacts[], cwd: string): string[] {
  const out = new Set<string>();
  for (const st of flatten(statements)) for (const base of new Set([...(st.cwds ?? []), st.cwd ?? cwd])) {
    out.add(base);
    for (let i = 0; i < st.words.length; i++) {
      const text = st.words[i]!.text;
      const flag = PLACE_FLAGS.find(f => text === f || text.startsWith(`${f}=`));
      if (!flag) continue;
      const value = text === flag ? st.words[i + 1] : { text: text.slice(flag.length + 1), dynamic: st.words[i]!.dynamic };
      if (!value || value.dynamic || !value.text) continue;
      const place = shellPath(base, value.text, st.msys) ?? resolve(base, value.text);
      out.add(flag === '--manifest-path' ? dirname(place) : place);
    }
    if (PUBLISHERS.has(st.program) && st.words[1]?.text === 'publish') {
      for (const word of st.words.slice(2)) if (!word.dynamic && word.text && !word.text.startsWith('-')) out.add(shellPath(base, word.text, st.msys) ?? resolve(base, word.text));
    }
  }
  return [...out];
}

const PUBLISHERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
export interface RepoBind { dir: string | null; parsed?: boolean }

const DETACHING = new Set(['shape.background', 'code.spawn']);
const HOOKLESS_SENDERS = new Set(['send-pack', 'http-push', 'send-email']);
const LOCATION_PROGRAMS = new Set(['cd', 'set-location', 'push-location', 'pushd']);
const SUBSTITUTION = /\$\(|`|@\(/u;

function literalLocation(st: StatementFacts): boolean {
  if (!LOCATION_PROGRAMS.has(st.program) || st.programDynamic || st.env.length || st.inner) return false;
  const args = st.words.slice(1);
  const rest = args[0] && /^-(?:path|literalpath)$/iu.test(args[0].text) ? args.slice(1) : args;
  return rest.length === 1 && !rest[0]!.dynamic && !rest[0]!.glob && !rest[0]!.text.startsWith('-');
}

export function pushesOf(statements: readonly StatementFacts[], reasonKeys: readonly string[] = []): RepoBind[] {
  const out: RepoBind[] = [];
  const detached = reasonKeys.some(k => DETACHING.has(k)) || flatten(statements).some(st => st.reasonKeys.some(k => DETACHING.has(k)));
  // unknown: 作業フォルダが分からない包んだコマンドの中（push は残し、宛先は決めない）
  const visit = (list: readonly StatementFacts[], prior: readonly StatementFacts[], unknown: boolean): void => list.forEach((st, i) => {
    const before = [...prior, ...list.slice(0, i)];
    if (st.inner) visit(st.inner, [...before, st], unknown);
    else if (st.unknownInner) visit(st.unknownInner, [...before, st], true);
    if (st.program !== 'git') return;
    const found = gitHit(st, before, NO_GIT);
    if (!found || (found.kind !== 'send' && found.key !== 'delete.git_remote_branch')) return;
    const sub = st.words[st.gitGlobal.length + 1]?.text ?? '';
    const parsed = found.key !== 'send.git_unknown' && sub === 'push';
    const alone = prior.length === 0 && i === list.length - 1 && before.every(literalLocation) && !st.words.some(w => w.dynamic && SUBSTITUTION.test(w.text));
    const dir = unknown || found.key === 'send.git_unknown' || HOOKLESS_SENDERS.has(sub) || pushUnconfirmable(st) || (parsed && (detached || !alone)) ? null : pushRepo(st, before);
    out.push(parsed ? { dir, parsed } : { dir });
  });
  visit(statements, [], false);
  return out;
}

const RECURSE_PINNED = new Set(['no', 'check']);

function pushUnconfirmable(st: StatementFacts): boolean {
  const subAt = st.gitGlobal.length + 1;
  if (st.words[subAt]?.text !== 'push') return false;
  const args = st.words.slice(subAt + 1);
  return args.some((w, i) => {
    if (longOption(w.text, '--no-verify')) return true;
    if (!longOption(w.text, '--recurse-submodules')) return false;
    const at = w.text.indexOf('=');
    return !RECURSE_PINNED.has(at >= 0 ? w.text.slice(at + 1) : args[i + 1]?.text ?? '');
  });
}
