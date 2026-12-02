// 判定役が切のときの決め方（料金なし。許可の刷新 第 1 弾 手順 4）。
// 判定役に回るはずの呼び出しを、コードが次をすべて言い切れるときだけ通す。言い切れなければ持ち主に聞く（Pending）。
//   - シェルのコマンドで、読む・書く場所が全部分かっていて、製品のフォルダ（作業コピーならその作業コピー）か workspace の中
//   - 外へ送らない・外から取らない（outbound が send でない。fetched でない）
//   - 消すもの（outbound が delete）は、ここまでに持ち主に回っている（beat が変えたファイルの git restore は手順 5 で delete にしない）
//   - beat 自身のポート・データに触らない（code.self_touch などは別の段で持ち主へ）
//   - 中身の読めない形（Invoke-Expression・& $x・変数を bash -c に渡す・取ってきて動かす）でない: 下の鍵の一覧の外はすべて「言い切れない」
// 一覧は「意味がコードで全部分かる」理由だけ。知らない旗・形（list.flag・list.form）や、知らないコマンド（list.command）は入れない（何をするか言い切れない）

import { isInside } from './hooks/scope.ts';
import type { AskKind, PreCheck } from './types.ts';

// 判定役なしに通してよい理由の鍵（どれも、触るパスは paths・writes に出て、下で場所を確かめる）
export const NO_JUDGE_SAFE_KEYS: ReadonlySet<string> = new Set([
  // git の作業ツリー・索引だけを書く形（restore・checkout -- <ファイル>・add など。押し出し・取り込み・設定は別の鍵で外れる）
  'list.git_moves', 'list.git_write', 'list.git_old',
  // commit の作者の名前とメールだけの -c（設定は書かない。core.* などは code.git_config・list.git_config で外れる）
  'list.git_identity',
  // ファイルへのリダイレクト・PowerShell の書き込み・パイプで読む・ファイルの一覧（パスはどれも決まっている）
  'list.redirect', 'list.ps_write', 'list.ps_pipe', 'list.pipe_read', 'list.file_list', 'list.cmd_syntax', 'list.arith',
  // 読むだけの foreach・for の本体（ループの変数が決まった文字の並びを回るだけ。手順 5）
  'list.loop_read',
]);

// 確かめの種類: list.* の鍵の多くは precheck（ask-kinds.ts）。鍵の一覧で絞るので、種類は外へ出るもの（egress）・サービス（risky_command）・コード（code）などを外すためだけに見る
export const NO_JUDGE_SAFE_KINDS: ReadonlySet<AskKind> = new Set<AskKind>(['git_write', 'precheck']);

export interface NoJudgeInput {
  tool: string;
  first: PreCheck | undefined;
  askKinds: Iterable<AskKind>;
  // 書いてよい場所（製品のフォルダ・作業コピー・workspace）
  roots: readonly string[];
}

const insideAny = (path: string, roots: readonly string[]): boolean => roots.some(root => isInside(root, path));

const GIT_VALUE_GLOBALS: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--exec-path']);

// ref を消す・動かす git: tag -d / -f、branch -f / -m / -M / -C / -D、HEAD を動かす reset（コミットを名指しする形）、notes remove / prune、索引から外す rm --cached。
// 作業ツリーは書かないので鍵は list.git_write だけだが、消えた・動いた ref はコードで戻せると言い切れない。判定役が切のときは持ち主に聞く
// words: git の文の語（頭が git）。isFile: reset の最初の語が、今あるファイル（パスの指定）か
export function movesGitRefs(words: readonly string[], isFile: (arg: string) => boolean): boolean {
  let at = 1;
  for (; at < words.length && words[at]!.startsWith('-'); at++) if (GIT_VALUE_GLOBALS.has(words[at]!)) at++;
  const sub = words[at];
  const args = words.slice(at + 1);
  const has = (short: string, ...long: string[]): boolean => args.some(a => long.includes(a) || (/^-[A-Za-z]+$/u.test(a) && [...short].some(ch => a.includes(ch))));
  if (sub === 'tag') return has('df', '--delete', '--force');
  if (sub === 'branch') return has('fmMCD', '--force', '--move');
  if (sub === 'notes') return args.includes('remove') || args.includes('prune');
  if (sub === 'rm') return args.includes('--cached');
  if (sub === 'reset') {
    const end = args.indexOf('--');
    const target = (end < 0 ? args : args.slice(0, end)).find(a => !a.startsWith('-'));
    return target !== undefined && target !== 'HEAD' && target !== '@' && !isFile(target);
  }
  return false;
}

export function decidesWithoutJudge(input: NoJudgeInput): boolean {
  const { first, roots } = input;
  if (input.tool !== 'shell_run' || !first || first.decision !== 'ask' || !roots.length) return false;
  if (first.fetched === true || first.outbound?.kind === 'send' || first.outbound?.kind === 'delete' || first.outbound?.kind === 'deny') return false;
  if (first.judgeFiles !== undefined || first.preview?.length) return false;
  if (first.gitRefMove === true) return false;
  const keys = first.reasonKeys ?? [];
  if (!keys.length || !keys.every(key => NO_JUDGE_SAFE_KEYS.has(key))) return false;
  // 確かめの種類 code は、どの文も「beat が書いたファイルを名指しで戻すだけの git restore」で、理由が git の作業ツリー・索引の書き込みだけのときに限って通す（list.git_moves は、指示ファイルを書き換えうるので種類が code）
  const ownRestore = first.ownRestore === true && first.outbound === undefined && keys.every(key => key === 'list.git_moves' || key === 'list.git_write');
  if (![...input.askKinds].every(kind => NO_JUDGE_SAFE_KINDS.has(kind) || (kind === 'code' && ownRestore))) return false;
  if ((first.pathsMore ?? 0) > 0) return false;
  for (const p of first.paths ?? []) if (!p.path || !insideAny(p.path, roots)) return false;
  for (const path of [...(first.writes ?? []), ...(first.places ?? []), ...(first.readPaths ?? [])]) if (!insideAny(path, roots)) return false;
  if (first.cwd !== undefined && !insideAny(first.cwd, roots)) return false;
  return true;
}
