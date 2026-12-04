// Git for Windows が bash の中で見せる、中でコマンドを動かす道具（shell-facts.ts の innerSource と code-guard.ts の両方が使う）

import { psMangled } from './allowlist-ps.ts';
import type { Word } from './shell-lex.ts';

// 中のコマンドを読めない起動役。chroot は根と作業フォルダを変える、mintty は別の窓で動かす、vim の仲間は -c・+・スクリプトの `!` で動かす
export const OPAQUE_LAUNCHERS: ReadonlySet<string> = new Set([
  'chroot', 'mintty', 'vim', 'vi', 'view', 'ex', 'rvim', 'rview', 'vimdiff', 'gvim', 'gview', 'gvimdiff', 'evim', 'eview', 'nvim', 'vimx',
]);

// 包むコマンドの旗: 値を取らない短い旗・値を取る短い旗・値を取らない長い旗・値を取る長い旗。どれでもない旗は読めない扱い
interface Flags { switches: ReadonlySet<string>; values: ReadonlySet<string>; longSwitches: ReadonlySet<string>; longValues: ReadonlySet<string> }

// strace（Linux の strace と Git for Windows の MSYS の strace）。値を取る短い旗が 2 つで食い違うもの（-e・-u・-m）と、知らない旗は読めない扱い
const STRACE_SWITCHES = new Set([...'cCdDfFhHiknqrtTvVwxyYzZA']);
const STRACE_VALUES = new Set([...'abEIoOpPsSUX']);
const STRACE_LONG_SWITCHES = new Set(['--follow-forks', '--output-separately', '--summary-only', '--summary', '--summary-wall-clock', '--stack-trace', '--no-abbrev', '--instruction-pointer',
  '--decode-fds', '--decode-pids', '--quiet', '--daemonize', '--relative-timestamps', '--absolute-timestamps', '--syscall-times', '--timestamps', '--debug', '--help', '--version',
  '--no-delta', '--events', '--trace-children', '--crack-error-numbers', '--timestamp', '--toggle', '--usecs', '--new-window']);
const STRACE_LONG_VALUES = new Set(['--output', '--signal', '--status', '--env', '--pid', '--attach', '--user', '--string-limit', '--columns', '--trace-path', '--summary-sort-by',
  '--buffer-size', '--mask', '--flush-period']);

const STRACE: Flags = { switches: STRACE_SWITCHES, values: STRACE_VALUES, longSwitches: STRACE_LONG_SWITCHES, longValues: STRACE_LONG_VALUES };
// ssh-agent・ssh-pageant（Git for Windows の bash にある鍵の番人）。後ろのコマンドを、鍵を使える環境変数を付けて動かす
const AGENTS: Record<string, Flags> = {
  'ssh-agent': { switches: new Set([...'cDdks']), values: new Set([...'aEOPt']), longSwitches: new Set(), longValues: new Set() },
  'ssh-pageant': { switches: new Set([...'hvcskdqr']), values: new Set([...'aSt']), longSwitches: new Set(['--help', '--version', '--reuse']), longValues: new Set() },
};

// 旗のあと、中のコマンドが始まる位置。中のコマンドが無ければ args.length、読めない旗があれば null
function commandAt(args: readonly string[], flags: Flags): number | null {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === '--') return i + 1;
    if (!t.startsWith('-') || t === '-') return i;
    if (t.startsWith('--')) {
      if (t.includes('=') || flags.longSwitches.has(t)) continue;
      if (flags.longValues.has(t)) { i++; continue; }
      return null;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k]!;
      if (flags.switches.has(ch)) continue;
      if (!flags.values.has(ch)) return null;
      if (k === t.length - 1) i++;
      break;
    }
  }
  return args.length;
}

// strace の中のコマンドが始まる位置。中のコマンドが無い（-p で動いているものにつなぐ）・読めないなら null
export function straceStart(args: readonly string[]): number | null {
  const at = commandAt(args, STRACE);
  return at === args.length ? null : at;
}

// ssh-agent・ssh-pageant の中のコマンドが始まる位置。番人でない・中のコマンドが無い（環境変数を出すだけ・-k で止めるだけ）なら undefined、読めない旗があれば null
export function agentStart(program: string, args: readonly string[]): number | null | undefined {
  const flags = AGENTS[program];
  const at = flags ? commandAt(args, flags) : undefined;
  return at === args.length ? undefined : at;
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

type SedWord = Partial<Pick<Word, 'dynamic' | 'glob' | 'kind' | 'split' | 'loose'>> & { text: string; vars?: ReadonlyArray<readonly [number, number]> | undefined };
// 語の from から後ろ（-e… の値）
const after = (w: SedWord, from: number): SedWord => ({ ...w, text: w.text.slice(from) });
// 語の [from, to) で始まる展開があるか（旗の名前の位置の変数）。位置の無い語は $ の字で見分ける
const expands = (w: SedWord, from: number, to: number): boolean => w.dynamic !== false && (w.vars ? w.vars.some(([s]) => s >= from && s < to) : w.text.slice(from, to).includes('$'));

// ファイルの語が、展開で - から始まる語（GNU sed は場所を問わず旗と読む）になりうるか。先頭がワイルドカード・{・変数のもの
const dashable = (w: SedWord): boolean => (w.glob === true || (w.dynamic ?? /[$`]/u.test(w.text))) && /^[*?[{$`]/u.test(w.text);

// sed の呼び出しがコマンドを動かしうるか。-e の分は GNU と同じに改行でつないで読む。-f のスクリプト（ファイルの中身は読めない）と、変数・置換の入ったスクリプト（値しだいで旗や e になる）は動かしうる扱い。
// -- より前のワイルドカード・{ , } の語（別の語に化け、GNU sed は後ろの -e… も旗と読む。ファイルの語は dashable のものだけ）・スクリプトの位置のワイルドカード・旗の名前の位置の変数・
// PowerShell 5.1 が読みと違う並びで渡す語（'' が消える）も動かしうる扱い
export function sedRuns(args: readonly SedWord[], ps = false): boolean {
  if (ps && args.some(w => psMangled(w))) return true;
  const scripts: SedWord[] = [];
  const operands: SedWord[] = [];
  let first: SedWord | undefined;
  let end = args.length;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (t === '--') { first ??= args[i + 1]; end = i; break; }
    if (!t.startsWith('-') || t === '-') { first ??= w; operands.push(w); continue; }
    if (t.startsWith('--')) {
      const name = t.slice(2).split('=')[0]!;
      if (expands(w, 2, name.length + 2)) return true;
      const value = t.includes('=') ? after(w, t.indexOf('=') + 1) : undefined;
      if (name.length > 0 && 'file'.startsWith(name)) return true;
      if (name.length > 0 && 'expression'.startsWith(name)) { const v = value ?? args[++i]; if (!v) return true; scripts.push(v); continue; }
      if (name.length > 0 && 'line-length'.startsWith(name) && !value) i++;
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k]!;
      if (expands(w, k, k + 1)) return true;
      if (ch === 'i') break;
      if (ch === 'f') return true;
      if (ch === 'e' || ch === 'l') {
        const rest = t.slice(k + 1);
        const v = rest ? after(w, k + 1) : args[++i];
        if (!v) return true;
        if (ch === 'e') scripts.push(v);
        break;
      }
    }
  }
  const script = scripts.length ? undefined : first;
  if (script?.glob || args.slice(0, end).some(w => (w !== script && operands.includes(w) ? dashable(w) : w.glob === true))) return true;
  if (scripts.length === 0) { if (!first) return false; scripts.push(first); }
  return scripts.some(s => s.dynamic === true) || sedScriptRuns(scripts.map(s => s.text).join('\n'));
}

type PlainWord = { text: string; dynamic?: boolean; glob?: boolean };
// find の始まり（-H・-L・-P・-D x・-O… のあと、式の最初の語の前。無ければ .）がすべて字のままか。そうなら出す名前には始まりが頭に付き、- で始まらない
export function findStartsPlain(args: readonly PlainWord[]): boolean {
  let i = 0;
  while (/^-(?:[HLPD]|O\d*)$/u.test(args[i]?.text ?? '')) i += args[i]!.text === '-D' ? 2 : 1;
  for (; i < args.length && !/^[-(!]/u.test(args[i]!.text); i++) if (args[i]!.dynamic || args[i]!.glob) return false;
  return true;
}
// パイプの前の find -print0 から、ファイルを読まない xargs -0 が受け取る名前（始まりがすべて字のままなら - で始まらない）
export const findNulNames = (find: readonly PlainWord[], xargs: readonly PlainWord[]): boolean => find[0]?.text === 'find' && findStartsPlain(find.slice(1))
  && find.some(w => w.text === '-print0') && !find.some(w => /^-(?:f?printf?|f?ls|exec(?:dir)?|ok(?:dir)?|fprint0)$/u.test(w.text))
  && xargs.some(w => /^(?:-0|--null)$/u.test(w.text)) && !xargs.some(w => /^(?:-a|--arg-file)/u.test(w.text));
