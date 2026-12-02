// 外の実行役（Claude Code）のモデルを Background の先頭に置けるか（auth-runtime AR-11b-2）。設定の確かめ（config/store.ts）と Settings の Background の行が同じこれを見る。
// 閉じている: 本物の Claude Code での確かめ（起動の知らせの道具の一覧・小さな Build・鍵の隠し・O-C・O-D・Glob が持ち主の読まない場所を出さない・@ でファイルが生のまま添えられない）が済むまで。
// 開けるのは、この 1 行を true にするだけ（plans/beat/steps/auth-runtime/PLAN.md「11b-1 の安全審査から」）
export const RUNTIME_BACKGROUND_HEAD_OPEN = false;

// 実行役のモデルを、この並び（routing の route）の index 番目に置いてよいか。会話の先頭はいつも、Background の先頭は open のときだけ
export function runtimeModelPlaceable(route: string, index: number, open: boolean = RUNTIME_BACKGROUND_HEAD_OPEN): boolean {
  return index === 0 && (route === 'chat' || (open && route === 'background'));
}

// 外の実行役の Build の回が動いているあいだ、タスクごとに置く kv の印（値は { run, runtime }）。ワーカーが回を終えるときに消す。起動し直したときに残っていれば、その回は見張りが終わっていない
export const RUNTIME_BUILD_KV = 'runtime-build:';
