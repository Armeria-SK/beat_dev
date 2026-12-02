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

// Windows PowerShell 5.1 と 7 の標準の別名 → 正式のコマンドレット名（小文字）。deny・ask の比べは、別名も正式名も同じものとして見る（両向き）
const ALIAS_GROUPS: ReadonlyArray<readonly [string, ...string[]]> = [
  ['add-content', 'ac'], ['clear-content', 'clc'], ['clear-item', 'cli'], ['clear-itemproperty', 'clp'], ['clear-variable', 'clv'],
  ['compare-object', 'compare', 'diff'], ['copy-item', 'copy', 'cp', 'cpi'], ['copy-itemproperty', 'cpp'],
  ['foreach-object', 'foreach', '%'], ['format-custom', 'fc'], ['format-list', 'fl'], ['format-table', 'ft'], ['format-wide', 'fw'],
  ['get-alias', 'gal'], ['get-childitem', 'dir', 'gci', 'ls'], ['get-command', 'gcm'], ['get-content', 'cat', 'gc', 'type'], ['get-history', 'ghy', 'h', 'history'],
  ['get-item', 'gi'], ['get-itemproperty', 'gp'], ['get-itempropertyvalue', 'gpv'], ['get-location', 'gl', 'pwd'], ['get-member', 'gm'],
  ['get-process', 'gps', 'ps'], ['get-service', 'gsv'], ['get-unique', 'gu'], ['get-variable', 'gv'], ['group-object', 'group'],
  ['invoke-command', 'icm'], ['invoke-expression', 'iex'], ['invoke-history', 'ihy', 'r'], ['invoke-item', 'ii'], ['invoke-restmethod', 'irm'], ['invoke-webrequest', 'iwr'],
  ['measure-object', 'measure'], ['move-item', 'mi', 'move', 'mv'], ['move-itemproperty', 'mp'], ['new-alias', 'nal'], ['new-item', 'ni'], ['new-variable', 'nv'],
  ['out-host', 'oh'], ['out-string', 'oss'], ['remove-item', 'del', 'erase', 'rd', 'ri', 'rm', 'rmdir'], ['remove-itemproperty', 'rp'], ['remove-variable', 'rv'],
  ['rename-item', 'ren', 'rni'], ['rename-itemproperty', 'rnp'], ['resolve-path', 'rvpa'], ['select-object', 'select'], ['select-string', 'sls'],
  ['set-alias', 'sal'], ['set-content', 'sc'], ['set-item', 'si'], ['set-itemproperty', 'sp'], ['set-location', 'cd', 'chdir', 'sl'], ['set-variable', 'set', 'sv'],
  ['sort-object', 'sort'], ['start-process', 'saps', 'start'], ['start-service', 'sasv'], ['start-sleep', 'sleep'], ['stop-process', 'kill', 'spps'], ['stop-service', 'spsv'],
  ['tee-object', 'tee'], ['where-object', 'where', '?'], ['write-output', 'echo', 'write'],
];
const PS_COMMANDS = new Map<string, string>(ALIAS_GROUPS.flatMap(([canonical, ...aliases]) => aliases.map(alias => [alias, canonical] as const)));

// cmd.exe の組み込みコマンド（cmd /c の中）→ Unix 名。あとは restrictiveProgram が、シェルに合わせて別名の表を通す
const CMD_BUILTINS = new Map([
  ['del', 'rm'], ['erase', 'rm'], ['rd', 'rm'], ['rmdir', 'rm'], ['copy', 'cp'], ['xcopy', 'cp'], ['move', 'mv'], ['ren', 'mv'], ['rename', 'mv'], ['type', 'cat'],
]);
const CMD_REMOVERS: ReadonlySet<string> = new Set(['del', 'erase', 'rd', 'rmdir']);

export function restrictiveProgram(text: string, shell: ShellKind, windows: boolean): string {
  const name = (text.split(/[\\/]/u).pop() ?? text).replace(/\.(?:exe|cmd|bat|com|ps1)$/iu, '');
  const lower = name.toLowerCase();
  if (!isPowerShell(shell)) return windows ? lower : name;
  if (shell === 'powershell' && (lower === 'curl' || lower === 'wget')) return 'invoke-webrequest';
  return PS_COMMANDS.get(lower) ?? lower;
}

type RestrictiveWord = Pick<Word, 'text'> & Partial<Pick<Word, 'dynamic' | 'glob'>>;

// PowerShell のパラメータ（共通のものを足して、前から一意に決まる短い書き方も受ける）
const COMMON_PARAMS = ['verbose', 'debug', 'erroraction', 'warningaction', 'informationaction', 'progressaction', 'errorvariable', 'warningvariable', 'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable', 'whatif', 'confirm'];
const FILE_PARAMS = ['path', 'literalpath', 'filter', 'include', 'exclude', 'force', 'credential', 'stream'];
const WEB_PARAMS = ['uri', 'method', 'body', 'infile', 'outfile', 'headers', 'contenttype', 'credential', 'usebasicparsing', 'useragent', 'proxy', 'timeoutsec', 'passthru', 'websession', 'sessionvariable', 'maximumredirection', 'skipcertificatecheck', 'form', 'token', 'authentication', 'resume', 'allowunencryptedauthentication'];
const PS_PARAMS: ReadonlyMap<string, readonly string[]> = new Map([
  ['remove-item', [...FILE_PARAMS, 'recurse']],
  ['copy-item', [...FILE_PARAMS, 'destination', 'container', 'passthru', 'recurse', 'fromsession', 'tosession']],
  ['move-item', [...FILE_PARAMS, 'destination', 'passthru']],
  ['rename-item', ['path', 'literalpath', 'newname', 'force', 'passthru', 'credential']],
  ['new-item', ['path', 'name', 'itemtype', 'value', 'force', 'credential']],
  ['set-content', [...FILE_PARAMS, 'value', 'passthru', 'nonewline', 'encoding', 'asbytestream']],
  ['add-content', [...FILE_PARAMS, 'value', 'passthru', 'nonewline', 'encoding', 'asbytestream']],
  ['clear-content', FILE_PARAMS],
  ['get-content', [...FILE_PARAMS, 'readcount', 'totalcount', 'tail', 'first', 'last', 'delimiter', 'wait', 'raw', 'encoding', 'asbytestream']],
  ['get-childitem', [...FILE_PARAMS, 'recurse', 'depth', 'name', 'attributes', 'directory', 'file', 'hidden', 'readonly', 'system']],
  ['invoke-webrequest', WEB_PARAMS],
  ['invoke-restmethod', WEB_PARAMS],
  ['invoke-expression', ['command']],
  ['start-process', ['filepath', 'argumentlist', 'workingdirectory', 'wait', 'passthru', 'verb', 'windowstyle', 'nonewwindow', 'credential', 'redirectstandardinput', 'redirectstandardoutput', 'redirectstandarderror', 'usenewenvironment', 'loaduserprofile']],
  ['stop-process', ['id', 'name', 'inputobject', 'passthru', 'force', 'includeusername']],
]);

// -Rec → -recurse（一意に決まるときだけ。決まらなければ小文字にするだけ）
function psParam(text: string, cmdlet: string): string {
  const lower = text.toLowerCase();
  const names = [...(PS_PARAMS.get(cmdlet) ?? []), ...COMMON_PARAMS];
  const key = lower.slice(1);
  if (names.includes(key)) return lower;
  if (key === 'f' && names.includes('force')) return '-force';
  const hits = names.filter(name => name.startsWith(key));
  return hits.length === 1 ? `-${hits[0]}` : lower;
}

const RM_LONG = ['recursive', 'force', 'interactive', 'one-file-system', 'no-preserve-root', 'preserve-root', 'dir', 'verbose', 'help', 'version'];
const rmLong = (text: string): string => {
  const key = text.slice(2);
  if (!key || RM_LONG.includes(key)) return text;
  const hits = RM_LONG.filter(name => name.startsWith(key));
  return hits.length === 1 ? `--${hits[0]}` : text;
};

// restrictiveArgs が旗を正規化して前へ寄せるコマンドか
export const flagsNormalized = (program: string, shell: ShellKind): boolean => (isPowerShell(shell) ? PS_PARAMS.has(program) : program === 'rm');

export function restrictiveArgs(args: readonly RestrictiveWord[], program: string, shell: ShellKind): readonly RestrictiveWord[] {
  if (isPowerShell(shell)) {
    if (!PS_PARAMS.has(program)) return args;
    // パラメータは大文字小文字を問わず、短い書き方も受け、位置も問わない（前へ寄せて並べる）
    const flags: RestrictiveWord[] = [];
    const rest: RestrictiveWord[] = [];
    for (const arg of args) {
      if (!arg.dynamic && !arg.glob && /^-[A-Za-z]/u.test(arg.text)) flags.push({ ...arg, text: psParam(arg.text, program) });
      else rest.push(arg);
    }
    return [...flags.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)), ...rest];
  }
  if (program !== 'rm') return args;
  const flags = new Set<string>();
  const rest: RestrictiveWord[] = [];
  let options = true;
  for (const arg of args) {
    const text = arg.text;
    if (text === '--') options = false;
    if (!options || arg.dynamic || arg.glob) { rest.push(arg); continue; }
    const long = text.startsWith('--') ? rmLong(text) : text;
    const short = long === '--recursive' ? 'r' : long === '--force' ? 'f' : /^-[dfiIrRv]+$/u.test(long) ? long.slice(1) : '';
    if (!/[frR]/u.test(short)) { rest.push(arg); continue; }
    if (short.includes('f')) flags.add('-f');
    if (/[rR]/u.test(short)) flags.add('-r');
    const other = short.replace(/[frR]/gu, '');
    if (other) rest.push({ ...arg, text: `-${other}` });
  }
  return [...[...flags].sort().map(text => ({ text })), ...rest];
}

// 1 つの文の「実際に動くコマンド」: 別名・拡張子・パスを外した名前と、旗を正規化した引数。cmd /c の中の組み込みコマンド（del・rd /s /q・copy…）も、同じ名前に寄せる
export function restrictiveCommand(words: readonly RestrictiveWord[], shell: ShellKind, windows: boolean, depth = 0): { program: string; args: readonly RestrictiveWord[] } {
  const [head, ...rest] = words;
  if (!head) return { program: '', args: [] };
  const program = restrictiveProgram(head.text, shell, windows);
  if (program === 'cmd' && depth < 3) {
    let at = 0;
    while (at < rest.length && /^\/[dsqa]$/iu.test(rest[at]!.text)) at++;
    if (at < rest.length && /^\/[ck]$/iu.test(rest[at]!.text)) {
      let inner = rest.slice(at + 1);
      if (inner.length === 1 && /\s/u.test(inner[0]!.text)) inner = inner[0]!.text.trim().split(/\s+/u).map(text => ({ text }));
      if (inner.length) {
        const name = (inner[0]!.text.split(/[\\/]/u).pop() ?? '').toLowerCase();
        const unix = CMD_BUILTINS.get(name);
        if (unix !== undefined) {
          const args: RestrictiveWord[] = [];
          for (const arg of inner.slice(1)) {
            if (/^\/[A-Za-z]$/u.test(arg.text)) {
              const flag = arg.text[1]!.toLowerCase();
              if (CMD_REMOVERS.has(name) && flag === 's') args.push({ text: '-r' });
              else if (CMD_REMOVERS.has(name) && (flag === 'q' || flag === 'f')) args.push({ text: '-f' });
            } else args.push(arg);
          }
          const mapped = restrictiveProgram(unix, shell, windows);
          return { program: mapped, args: restrictiveArgs(args, mapped, shell) };
        }
        return restrictiveCommand(inner, shell, windows, depth + 1);
      }
    }
  }
  return { program, args: restrictiveArgs(rest, program, shell) };
}
