// tools.shell.allow の項目（security-self-api.md §11.6）。持ち主が選んだ「決まったコマンド」だけを書ける。
// 書ける形: 字句の決まりで読んだとき、ちょうど 1 つの文で、どの語も引用符・変数・ワイルドカード・置換・リダイレクト・区切りを含まない。

import { isPowerShell, lexShell, type ShellKind, type Word } from './shell-lex.ts';

const FORBIDDEN = /[;|&<>$`(){}[\]*?'"\\\r\n]/u;

function plainWords(entry: string, shell: ShellKind): string[] | null {
  const lexed = lexShell(entry, shell);
  if (!lexed.ok || lexed.statements.length !== 1) return null;
  const st = lexed.statements[0]!;
  const plain = (w: Word): boolean => w.kind === 'plain' && !w.dynamic && !w.glob && !w.quoted && !w.home;
  if (st.kind !== 'command' || st.words.length === 0 || st.redirects.length || st.assigns.length || st.shapes.length || st.pipedIn || st.pipedOut || st.background) return null;
  return st.words.every(plain) ? st.words.map(w => w.text) : null;
}

// 語の並び。書けない形なら null（設定を読むときに ConfigError で断る）
export function parseAllowEntry(entry: string): string[] | null {
  if (!entry.trim() || FORBIDDEN.test(entry)) return null;
  const bash = plainWords(entry, 'bash');
  const ps = plainWords(entry, 'powershell');
  if (!bash || !ps || bash.join('\0') !== ps.join('\0')) return null;
  return bash;
}

// 文の語の並びの頭が、項目の語の並びとちょうど同じとき。コマンドの名前は Windows では大文字小文字を問わず、引数は問う
export function entryMatches(entry: readonly string[], words: readonly Word[], windows: boolean): boolean {
  if (entry.length === 0 || words.length < entry.length) return false;
  return entry.every((e, i) => {
    const w = words[i]!;
    if (w.kind !== 'plain' || w.dynamic || w.glob || w.home || (i === 0 && w.quoted)) return false;
    return i === 0 && windows ? w.text.toLowerCase() === e.toLowerCase() : w.text === e;
  });
}

const PS_COMMANDS = new Map([
  ['rm', 'remove-item'], ['del', 'remove-item'], ['ri', 'remove-item'], ['erase', 'remove-item'], ['rd', 'remove-item'], ['rmdir', 'remove-item'],
  ['sc', 'set-content'], ['gc', 'get-content'], ['cat', 'get-content'], ['type', 'get-content'], ['iwr', 'invoke-webrequest'],
]);

export function restrictiveProgram(text: string, shell: ShellKind, windows: boolean): string {
  const name = (text.split(/[\\/]/u).pop() ?? text).replace(/\.(?:exe|cmd|bat|com|ps1)$/iu, '');
  const lower = name.toLowerCase();
  if (!isPowerShell(shell)) return windows ? lower : name;
  if (shell === 'powershell' && (lower === 'curl' || lower === 'wget')) return 'invoke-webrequest';
  return PS_COMMANDS.get(lower) ?? lower;
}

type RestrictiveWord = Pick<Word, 'text'> & Partial<Pick<Word, 'dynamic' | 'glob'>>;

export function restrictiveArgs(args: readonly RestrictiveWord[], program: string, shell: ShellKind): readonly RestrictiveWord[] {
  if (program !== 'rm' || isPowerShell(shell)) return args;
  const flags = new Set<string>();
  const rest: RestrictiveWord[] = [];
  let options = true;
  for (const arg of args) {
    const text = arg.text;
    if (text === '--') options = false;
    if (!options || arg.dynamic || arg.glob) { rest.push(arg); continue; }
    const short = text === '--recursive' ? 'r' : text === '--force' ? 'f' : /^-[dfiIrRv]+$/u.test(text) ? text.slice(1) : '';
    if (!/[frR]/u.test(short)) { rest.push(arg); continue; }
    if (short.includes('f')) flags.add('-f');
    if (/[rR]/u.test(short)) flags.add('-r');
    const other = short.replace(/[frR]/gu, '');
    if (other) rest.push({ ...arg, text: `-${other}` });
  }
  return [...[...flags].sort().map(text => ({ text })), ...rest];
}
