import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, statSync, type WriteStream } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { isSensitiveEnvName } from '../../shared/redaction.ts';

const WINDOWS = process.platform === 'win32';

const BASE_ENV = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'SystemDrive', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'PSModulePath', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM',
  'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'XDG_RUNTIME_DIR',
];

// PATH の空・'.'・相対の項目は、シェルでは「いまいる場所」を指す（cd のあとはその先）。許可の一覧は最初の場所で実体を調べるので、cd で動いた先に置いたものを見逃す。
// 子の PATH からは、絶対パスの項目だけを残す（Windows の引用符つきの項目は引用符を外す）
export function absolutePathEntries(value: string): string {
  return value.split(delimiter).map(entry => (WINDOWS ? entry.replace(/^"(.*)"$/u, '$1') : entry)).filter(entry => entry !== '' && isAbsolute(entry)).join(delimiter);
}

const isFile = (file: string): boolean => { try { return statSync(file, { throwIfNoEntry: false })?.isFile() === true; } catch { return false; } };
const dirKey = (dir: string): string => dir.replace(/[\\/]+$/u, '').toLowerCase();

// Windows の PATH では C:\WINDOWS\system32\bash.exe（WSL の起動役）が Git for Windows の bash より先に見つかる。
// PATH の最初の git.exe が Git for Windows の置き方（<Git>\cmd・<Git>\bin・<Git>\mingw64\bin）のときだけ、<Git>\bin を、ほかの bash.exe のある最初の項目の直前へ置く
// （ほかの bash が無ければ最後へ。最初の bash がもうこの Git のものなら変えない）。それより前の項目（先に見つかる git など）の順は変えない。
// <Git>\bin には bash.exe・sh.exe・git.exe の起動役しか無いので、子に増える名前はこの 3 つだけ（usr\bin の道具は bash の中でだけ見える）
export function preferGitBash(path: string, windows = WINDOWS): string {
  if (!windows) return path;
  const entries = path.split(';').filter(Boolean);
  const gitDir = entries.find(dir => isFile(join(dir, 'git.exe')))?.replace(/[\\/]+$/u, '');
  if (!gitDir) return path;
  const leaf = basename(gitDir).toLowerCase();
  const parent = dirname(gitDir);
  const root = leaf === 'cmd' || (leaf === 'bin' && basename(parent).toLowerCase() !== 'mingw64') ? parent
    : leaf === 'bin' ? dirname(parent) : undefined;
  if (!root) return path;
  const bin = join(root, 'bin');
  const usrBin = join(root, 'usr', 'bin');
  if (!isFile(join(bin, 'bash.exe')) || !isFile(join(usrBin, 'bash.exe'))) return path;
  const firstBash = entries.find(dir => isFile(join(dir, 'bash.exe')));
  if (firstBash && [bin, usrBin].some(own => dirKey(own) === dirKey(firstBash))) return path;
  const rest = entries.filter(dir => dirKey(dir) !== dirKey(bin));
  const at = firstBash ? rest.findIndex(dir => dirKey(dir) === dirKey(firstBash)) : rest.length;
  return [...rest.slice(0, at), bin, ...rest.slice(at)].join(';');
}

export function scrubEnv(extraAllow: readonly string[] = [], source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const allow = new Set([...BASE_ENV, ...extraAllow].map(k => (WINDOWS ? k.toUpperCase() : k)));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (!allow.has(WINDOWS ? key.toUpperCase() : key)) continue;
    if (isSensitiveEnvName(key) ||/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/iu.test(key)) continue;
    out[key] = key.toUpperCase() === 'PATH' ? preferGitBash(absolutePathEntries(value)) : value;
  }
  if (WINDOWS) out.NoDefaultCurrentDirectoryInExePath = '1';
  return out;
}

const whichCache = new Map<string, string | undefined>();
export function which(name: string): string | undefined {
  if (whichCache.has(name)) return whichCache.get(name);
  const exts = WINDOWS ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').map(e => e.toLowerCase()) : [''];
  let found: string | undefined;
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, WINDOWS && !name.toLowerCase().endsWith(ext) ? `${name}${ext}` : name);
      if (existsSync(candidate)) { found = candidate; break; }
    }
    if (found) break;
  }
  whichCache.set(name, found);
  return found;
}

// 子プロセスの PATH で、名前から実際に起動されるファイルを探す（キャッシュしない）。PATH の空の項目と . は作業フォルダを指す
export function findExecutable(name: string, env: Record<string, string>, cwd: string, opts: { windows?: boolean; powershell?: boolean } = {}): string | undefined {
  const windows = opts.windows ?? WINDOWS;
  const lookup = (key: string): string | undefined => env[key] ?? Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1];
  const exts = windows ? [...(lookup('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e => e.toLowerCase()), ...(opts.powershell ? ['.ps1'] : [])] : [''];
  const named = windows && /\.[A-Za-z0-9]+$/u.test(name);
  const names = windows ? [...(named ? [name] : []), ...exts.map(e => `${name}${e}`)] : [name];
  for (const raw of (lookup('PATH') ?? '').split(windows ? ';' : delimiter)) {
    const dir = raw === '' || raw === '.' ? cwd : raw;
    for (const candidate of names) {
      const file = join(dir, candidate);
      try { if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file; } catch { /* 無い */ }
    }
  }
  return undefined;
}

export type ShellChoice = 'auto' | 'pwsh' | 'powershell' | 'bash' | 'sh';
// stdin: シェルに標準入力で渡す中身（PowerShell は引数で渡すので無い）
export interface ShellSpec { name: string; file: string; args: (command: string) => string[]; stdin?: (command: string) => string }

// スクリプトは引数でなく標準入力で渡す（Windows の Git Bash は -c の引数の連続する \\ を減らす）。-s にしないのは、cat や read が続きを食べるため。固定の 1 行が標準入力を読み切って eval する。
// 外部の cat には頼らない（cat が使えないと $(cat) が空になり、eval "" が 0 で終わってスクリプトが黙って動かない）。読めなかった（空）ときは 127 で止める。
// bash の read -d '' は、入力の終わりで 1 を返す（読めていても）ので、終了コードは見ず、中身が空かどうかで決める。sh は -d が無いので、1 行ずつ読む
const BASH_BOOT = "IFS= read -r -d '' s; [ -n \"$s\" ] || exit 127; eval \"$s\"";
const SH_BOOT = 's=; n=$(printf "\\nx"); n=${n%x}; while IFS= read -r l || [ -n "$l" ]; do s="$s$l$n"; l=; done; [ -n "$s" ] || exit 127; eval "$s"';

const PS_UTF8 = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8;';
// 文字コードの設定のあと、制限モードにする。.NET の直接呼び出し（[IO.File]::...）・New-Object・Add-Type が止まり、元のモードへ戻すのも止まる
const PS_CONSTRAINED = "$ExecutionContext.SessionState.LanguageMode='ConstrainedLanguage';";
const PS_UNALIAS = 'Remove-Item Alias:curl,Alias:wget -Force -ErrorAction Ignore;';
const PS_EXIT = '\n;if(-not $?){if($LASTEXITCODE -is [int] -and $LASTEXITCODE){exit $LASTEXITCODE};exit 1}';

function psShimAliases(): string {
  const env = scrubEnv();
  let out = '';
  for (const name of ['npm', 'npx', 'pnpm', 'yarn']) {
    const file = findExecutable(name, env, process.cwd(), { powershell: true });
    if (!file || /\.ps1$/iu.test(file) || /[[\]]/u.test(file) || (WINDOWS && !/^[A-Za-z]:[\\/]/u.test(file)) || !existsSync(join(dirname(file), `${name}.ps1`))) continue;
    out += `Set-Alias ${name} '${file.replace(/['‘’‚‛]/gu, '$&$&')}' -Scope Global;`;
  }
  return out;
}

export function resolveShell(choice: ShellChoice): ShellSpec {
  const ps = (file: string, name: string): ShellSpec => ({ name, file, args: c => ['-NoProfile', '-NonInteractive', '-Command', `${PS_UTF8}${PS_UNALIAS}${psShimAliases()}${PS_CONSTRAINED}${c}${PS_EXIT}`] });
  const posix = (file: string, name: string): ShellSpec => ({ name, file, args: () => (name === 'bash' ? ['--noprofile', '--norc', '-c', BASH_BOOT] : ['-c', SH_BOOT]), stdin: c => c });
  if (choice === 'pwsh' || (choice === 'auto' && WINDOWS && which('pwsh'))) return ps(which('pwsh') ?? 'pwsh', 'pwsh');
  if (choice === 'powershell' || (choice === 'auto' && WINDOWS)) return ps(which('powershell') ?? 'powershell.exe', 'powershell');
  const childFile = (name: string): string | undefined => findExecutable(name, scrubEnv(), process.cwd());
  if (choice === 'bash' || (choice === 'auto' && which('bash'))) return posix(childFile('bash') ?? 'bash', 'bash');
  return posix(childFile('sh') ?? '/bin/sh', 'sh');
}

export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (WINDOWS) {
    if (child.exitCode === null && child.signalCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { } } }
}

export function stopTree(child: ChildProcess, graceMs: number): void {
  if (child.pid === undefined) return;
  if (WINDOWS) { killTree(child); return; }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { if (child.exitCode === null) { try { child.kill('SIGTERM'); } catch { } } }
  setTimeout(() => killTree(child), graceMs).unref();
}

const SETTLE_GRACE_MS = 500;

export interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  maxBytes: number;
  fullOutputDir?: string;
  outputId?: string;
  input?: string;
  tailBytes?: number;
  settleOnExit?: boolean;
  onSpawn?: (child: ChildProcess) => void;
}

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  totalBytes: number;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  fullOutputPath?: string;
  spawnError?: string;
  stdoutTail?: string;
  stderrTail?: string;
  rest?: { out: StreamRest; err: StreamRest };
}

export interface StreamRest { text: string; skipped: number; before: string; afterHead: string }

export const EDGE_CONTEXT_BYTES = 8192;

const charStart = (buffer: Buffer, from: number, limit: number): number => {
  let at = from;
  while (at < buffer.length && at < from + limit && (buffer[at]! & 0xc0) === 0x80) at++;
  return at;
};

function restOf(kept: Buffer, discarded: number, tailBytes: number, afterHead: Buffer): StreamRest {
  const base = Math.max(0, kept.length - tailBytes);
  let start = charStart(kept, base, 3);
  if (discarded + base > 0) {
    const newline = kept.indexOf(0x0a, start);
    const space = newline >= 0 ? -1 : kept.findIndex((byte, i) => i >= start && (byte === 0x20 || byte === 0x09));
    const cut = newline >= 0 ? newline : space;
    if (cut >= 0 && cut < kept.length - 1) start = cut + 1;
  }
  return {
    text: kept.subarray(start).toString('utf8'), skipped: discarded + start,
    before: kept.subarray(charStart(kept, 0, 3), start).toString('utf8'), afterHead: afterHead.toString('utf8'),
  };
}

export function runProcess(file: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd: opts.cwd, env: opts.env, windowsHide: true, detached: !WINDOWS, shell: false,
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ exitCode: null, stdout: '', stderr: '', truncated: false, totalBytes: 0, timedOut: false, aborted: false, durationMs: 0, spawnError: (error as Error).message });
      return;
    }
    opts.onSpawn?.(child);
    let stdout = ''; let stderr = ''; let kept = 0; let total = 0; let truncated = false;
    let full: WriteStream | undefined; let fullPath: string | undefined;
    const backlog: Array<[string, Buffer]> = [];
    const tails = { out: Buffer.alloc(0), err: Buffer.alloc(0) };
    const dropped = { out: { tail: Buffer.alloc(0), skipped: 0, next: Buffer.alloc(0) }, err: { tail: Buffer.alloc(0), skipped: 0, next: Buffer.alloc(0) } };
    const onData = (stream: 'out' | 'err') => (chunk: Buffer) => {
      total += chunk.length;
      if (opts.tailBytes) {
        const joined = Buffer.concat([tails[stream], chunk]);
        tails[stream] = joined.length > opts.tailBytes ? joined.subarray(joined.length - opts.tailBytes) : joined;
      }
      let headLength = 0;
      if (kept < opts.maxBytes) {
        const part = chunk.subarray(0, opts.maxBytes - kept);
        headLength = part.length;
        kept += part.length;
        if (stream === 'out') stdout += part.toString('utf8'); else stderr += part.toString('utf8');
        if (part.length < chunk.length) truncated = true;
      } else truncated = true;
      if (opts.tailBytes && headLength < chunk.length) {
        const rest = dropped[stream];
        const beyond = chunk.subarray(headLength);
        if (rest.next.length < EDGE_CONTEXT_BYTES) rest.next = Buffer.concat([rest.next, beyond.subarray(0, EDGE_CONTEXT_BYTES - rest.next.length)]);
        const joined = Buffer.concat([rest.tail, beyond]);
        const over = Math.max(0, joined.length - opts.tailBytes - EDGE_CONTEXT_BYTES);
        rest.skipped += over;
        rest.tail = joined.subarray(over);
      }
      if (opts.fullOutputDir && opts.outputId) {
        if (!full && truncated) {
          mkdirSync(opts.fullOutputDir, { recursive: true });
          fullPath = join(opts.fullOutputDir, `${opts.outputId}.log`);
          full = createWriteStream(fullPath);
          for (const [s, b] of backlog) full.write(s === 'err' ? Buffer.concat([Buffer.from('[stderr] '), b]) : b);
          backlog.length = 0;
        }
        if (full) full.write(stream === 'err' ? Buffer.concat([Buffer.from('[stderr] '), chunk]) : chunk);
        else backlog.push([stream, chunk]);
      }
    };
    child.stdout?.on('data', onData('out'));
    child.stderr?.on('data', onData('err'));
    if (opts.input !== undefined) {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(opts.input);
    }

    let timedOut = false; let aborted = false; let spawnError: string | undefined;
    let settled = false; let killed = false; let exited = false; let grace: ReturnType<typeof setTimeout> | undefined;
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      opts.signal.removeEventListener('abort', onAbort);
      full?.end();
      resolve({
        exitCode: code, stdout, stderr, truncated, totalBytes: total, timedOut, aborted, durationMs: Date.now() - started,
        ...(fullPath ? { fullOutputPath: fullPath } : {}), ...(spawnError ? { spawnError } : {}),
        ...(opts.tailBytes ? { stdoutTail: tails.out.toString('utf8'), stderrTail: tails.err.toString('utf8'), rest: { out: restOf(dropped.out.tail, dropped.out.skipped, opts.tailBytes, dropped.out.next), err: restOf(dropped.err.tail, dropped.err.skipped, opts.tailBytes, dropped.err.next) } } : {}),
      });
    };
    const settleSoon = (reap = false) => {
      if (settled || grace) return;
      grace = setTimeout(() => {
        if (reap) killTree(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(child.exitCode);
      }, SETTLE_GRACE_MS);
    };
    const kill = () => {
      killed = true;
      killTree(child);
      if (exited) settleSoon();
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
    const onAbort = () => { aborted = true; kill(); };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    if (opts.signal.aborted) onAbort();
    child.on('error', error => { spawnError = error.message; });
    child.on('exit', () => {
      exited = true;
      if (killed || opts.settleOnExit) settleSoon(!killed);
    });
    child.on('close', code => settle(code));
  });
}
