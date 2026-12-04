import { execFile } from 'node:child_process';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export const TOOLCHAIN = ['node', 'npm', 'deno', 'bun', 'python', 'python3', 'go', 'cargo', 'rustc', 'java', 'dotnet', 'ruby', 'php'] as const;
export const VERSION_TIMEOUT_MS = 3000;
export const LINK_DEPTH = 8;
const VERSION_ARGS: ReadonlyMap<string, readonly string[]> = new Map([['go', ['version']]]);

export type ToolState = 'installed' | 'found' | 'alias' | 'missing' | 'failed';

export interface ToolCheck { name: string; state: ToolState; path: string | null; version: string | null }

export interface RunOptions { timeout: number; shell: false; windowsHide: true; cwd: string; env: NodeJS.ProcessEnv }

export type VersionRunner = (file: string, args: readonly string[], options: RunOptions) => Promise<string>;

export interface ToolchainOptions {
  platform?: NodeJS.Platform | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  run?: VersionRunner | undefined;
  readlink?: ((file: string) => string | null) | undefined;
  realpath?: ((file: string) => string) | undefined;
}

const runVersion: VersionRunner = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, { ...options, encoding: 'utf8', maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
    if (error) reject(error); else resolve(`${stdout}\n${stderr}`);
  });
});

const present = (path: string): boolean => {
  try { return !lstatSync(path).isDirectory(); } catch { return false; }
};

export function findExecutable(name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const pathVar = (windows ? Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] : env.PATH) ?? '';
  const exts = windows ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const dir of pathVar.split(windows ? ';' : ':')) {
    if (!dir.trim() || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = path.join(dir, name + ext.toLowerCase());
      if (present(file)) return file;
    }
  }
  return null;
}

const underWindowsApps = (file: string): boolean => file.split(/[\\/]/u).some(part => part.toLowerCase() === 'windowsapps');

const linkTarget = (file: string): string | null => {
  try { return lstatSync(file).isSymbolicLink() ? readlinkSync(file) : null; } catch { return null; }
};

function storeAlias(file: string, readlink: (file: string) => string | null): boolean {
  const seen = new Set<string>();
  let current = file;
  for (let depth = 0; depth <= LINK_DEPTH; depth++) {
    if (underWindowsApps(current) || seen.has(current.toLowerCase())) return true;
    seen.add(current.toLowerCase());
    const target = readlink(current);
    if (target === null) return false;
    current = win32.resolve(win32.dirname(current), target);
  }
  return true;
}

function realAlias(file: string, realpath: (file: string) => string): boolean {
  try { return underWindowsApps(realpath(file)); } catch { return true; }
}

export async function checkToolchain(names: readonly string[] = TOOLCHAIN, options: ToolchainOptions = {}): Promise<ToolCheck[]> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const run = options.run ?? runVersion;
  const readlink = options.readlink ?? linkTarget;
  const realpath = options.realpath ?? realpathSync.native;
  return Promise.all(names.map(async (name): Promise<ToolCheck> => {
    const file = /^[A-Za-z0-9_-]+$/u.test(name) ? findExecutable(name, platform, env) : null;
    if (file === null) return { name, state: 'missing', path: null, version: null };
    const alias = platform === 'win32' && (storeAlias(file, readlink) || realAlias(file, realpath));
    const stub: ToolCheck = { name, state: 'alias', path: file, version: null };
    if (alias && !name.startsWith('python')) return stub;
    if (platform === 'win32' && !/\.(?:exe|com)$/iu.test(file)) return alias ? stub : { name, state: 'found', path: file, version: null };
    try {
      const out = await run(file, VERSION_ARGS.get(name) ?? ['--version'], { timeout: VERSION_TIMEOUT_MS, shell: false, windowsHide: true, cwd: homedir(), env: { ...env, GOTOOLCHAIN: 'local' } });
      const version = out.split(/\r?\n/u).map(line => line.trim()).find(Boolean)?.slice(0, 200) ?? null;
      // The Store stub fails or prints a message; a real Store Python behind the same alias prints "Python x.y.z"
      if (alias && !/^Python \d/u.test(version ?? '')) return stub;
      return { name, state: 'installed', path: file, version };
    } catch {
      return alias ? stub : { name, state: 'failed', path: file, version: null };
    }
  }));
}
