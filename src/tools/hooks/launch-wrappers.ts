// Git for Windows が bash の中で見せる、中でコマンドを動かす道具（shell-facts.ts の innerSource と code-guard.ts の両方が使う）

// 中のコマンドを読めない起動役。chroot は根と作業フォルダを変える、mintty は別の窓で動かす、vim の仲間は -c・+・スクリプトの `!` で動かす
export const OPAQUE_LAUNCHERS: ReadonlySet<string> = new Set([
  'chroot', 'mintty', 'vim', 'vi', 'view', 'ex', 'rvim', 'rview', 'vimdiff', 'gvim', 'gview', 'gvimdiff', 'evim', 'eview', 'nvim', 'vimx',
]);

// strace（Linux の strace と Git for Windows の MSYS の strace）。値を取る短い旗が 2 つで食い違うもの（-e・-u・-m）と、知らない旗は読めない扱い
const STRACE_SWITCHES = new Set([...'cCdDfFhHiknqrtTvVwxyYzZA']);
const STRACE_VALUES = new Set([...'abEIoOpPsSUX']);
const STRACE_LONG_SWITCHES = new Set(['--follow-forks', '--output-separately', '--summary-only', '--summary', '--summary-wall-clock', '--stack-trace', '--no-abbrev', '--instruction-pointer',
  '--decode-fds', '--decode-pids', '--quiet', '--daemonize', '--relative-timestamps', '--absolute-timestamps', '--syscall-times', '--timestamps', '--debug', '--help', '--version',
  '--no-delta', '--events', '--trace-children', '--crack-error-numbers', '--timestamp', '--toggle', '--usecs', '--new-window']);
const STRACE_LONG_VALUES = new Set(['--output', '--signal', '--status', '--env', '--pid', '--attach', '--user', '--string-limit', '--columns', '--trace-path', '--summary-sort-by',
  '--buffer-size', '--mask', '--flush-period']);

// strace の中のコマンドが始まる位置。中のコマンドが無い（-p で動いているものにつなぐ）・読めないなら null
export function straceStart(args: readonly string[]): number | null {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === '--') return i + 1 < args.length ? i + 1 : null;
    if (!t.startsWith('-') || t === '-') return i;
    if (t.startsWith('--')) {
      if (t.includes('=') || STRACE_LONG_SWITCHES.has(t)) continue;
      if (STRACE_LONG_VALUES.has(t)) { i++; continue; }
      return null;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k]!;
      if (STRACE_SWITCHES.has(ch)) continue;
      if (!STRACE_VALUES.has(ch)) return null;
      if (k === t.length - 1) i++;
      break;
    }
  }
  return null;
}

// GNU sed の正規表現・置き換えの終わり（\ の次の字は飛ばす）
function sedPartEnd(src: string, start: number, delim: string): number {
  for (let i = start; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === delim) return i;
  }
  return -1;
}

// GNU sed のスクリプトがコマンドを動かしうるか（e の命令・s の e の旗）。読み切れない形も動かしうる扱い。\0 は変数の置き場で、番地の数としてだけ読む
// b・t・T・:・v の名前は空白でも終わり、区切りなしで次の命令が続く（GNU sed 4.9）
export function sedScriptRuns(script: string): boolean {
  const n = script.length;
  let i = 0;
  const blank = (): void => { while (i < n && (script[i] === ' ' || script[i] === '\t')) i++; };
  const toLineEnd = (): void => { while (i < n && script[i] !== '\n') i++; };
  const toLabelEnd = (): void => { while (i < n && !/[\s;]/u.test(script[i]!)) i++; };
  const digits = (): void => { while (i < n && /[0-9\0]/u.test(script[i]!)) i++; };
  for (;;) {
    while (i < n && /[\s;}]/u.test(script[i]!)) i++;
    if (i >= n) return false;
    if (script[i] === '#') { toLineEnd(); continue; }
    for (let part = 0; part < 2; part++) {
      blank();
      const c = script[i];
      if (c === '$') i++;
      else if (c !== undefined && /[0-9\0]/u.test(c)) { digits(); if (script[i] === '~') { i++; digits(); } }
      else if (c === '/' || c === '\\') {
        const delim = c === '/' ? '/' : script[i + 1];
        if (delim === undefined || delim === '\n' || delim === '\\') return true;
        const end = sedPartEnd(script, i + (c === '/' ? 1 : 2), delim);
        if (end < 0) return true;
        i = end + 1;
        while (script[i] === 'I' || script[i] === 'M') i++;
      } else if (part === 1 && (c === '+' || c === '~')) { i++; digits(); }
      else if (part === 0) break;
      else return true;
      blank();
      if (part === 0 && script[i] === ',') { i++; continue; }
      break;
    }
    blank();
    while (script[i] === '!') { i++; blank(); }
    const cmd = script[i++];
    if (cmd === undefined) return true;
    if (cmd === '{') continue;
    if (cmd === 'e') return true;
    if (cmd === 's' || cmd === 'y') {
      const delim = script[i++];
      if (delim === undefined || delim === '\n' || delim === '\\') return true;
      const e1 = sedPartEnd(script, i, delim);
      const e2 = e1 < 0 ? -1 : sedPartEnd(script, e1 + 1, delim);
      if (e2 < 0) return true;
      i = e2 + 1;
      if (cmd === 's') {
        for (; i < n; i++) {
          const f = script[i]!;
          if (f === 'e') return true;
          if (f === 'w') { toLineEnd(); break; }
          if (!/[gpiImM0-9]/u.test(f)) break;
        }
      }
    } else if ('aic'.includes(cmd)) {
      for (;;) {
        toLineEnd();
        let back = 0;
        while (script[i - 1 - back] === '\\') back++;
        if (back % 2 === 1 && i < n) { i++; continue; }
        break;
      }
    } else if ('rRwW'.includes(cmd)) toLineEnd();
    else if ('btT:v'.includes(cmd)) { blank(); toLabelEnd(); continue; }
    else if ('qQlL'.includes(cmd)) { blank(); digits(); }
    else if (!'pdDnNPhHgGxzF='.includes(cmd)) return true;
    blank();
    if (i < n && !/[;\n}#]/u.test(script[i]!)) return true;
  }
}

// 変数の語の $NAME・${NAME} を \0 に置く。置けない展開（$( )・`・$1 など）が残れば null
const VARIABLE = /\$\{[^}]*\}|\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*/gu;
const neutral = (text: string): string | null => {
  const out = text.replace(VARIABLE, '\0');
  return /\$\(|`|\$[0-9@*#?!$-]/u.test(out) ? null : out;
};

// sed の呼び出しがコマンドを動かしうるか。-e の分は GNU と同じに改行でつないで読む。-f のスクリプト（ファイルの中身は読めない）と、置けない展開の残る変数の語は動かしうる扱い
export function sedRuns(args: ReadonlyArray<{ text: string; dynamic?: boolean | undefined }>): boolean {
  const scripts: Array<{ text: string; dynamic?: boolean | undefined }> = [];
  let first: { text: string; dynamic?: boolean | undefined } | undefined;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (t === '--') { first ??= args[i + 1]; break; }
    if (!t.startsWith('-') || t === '-') { first ??= w; continue; }
    if (t.startsWith('--')) {
      const name = t.slice(2).split('=')[0]!;
      const value = t.includes('=') ? { text: t.slice(t.indexOf('=') + 1), dynamic: w.dynamic } : undefined;
      if (name.length > 0 && 'file'.startsWith(name)) return true;
      if (name.length > 0 && 'expression'.startsWith(name)) { const v = value ?? args[++i]; if (!v) return true; scripts.push(v); continue; }
      if (name.length > 0 && 'line-length'.startsWith(name) && !value) i++;
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k]!;
      if (ch === 'i') break;
      if (ch === 'f') return true;
      if (ch === 'e' || ch === 'l') {
        const rest = t.slice(k + 1);
        const v = rest ? { text: rest, dynamic: w.dynamic } : args[++i];
        if (!v) return true;
        if (ch === 'e') scripts.push(v);
        break;
      }
    }
  }
  if (scripts.length === 0) { if (!first) return false; scripts.push(first); }
  const texts = scripts.map(s => (s.dynamic === true ? neutral(s.text) : s.text));
  return texts.some(t => t === null) || sedScriptRuns(texts.join('\n'));
}
