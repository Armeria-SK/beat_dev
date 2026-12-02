// ブラウザの要求の横取り（context.route）で使う判定。副の守り（本体は中継 egress-proxy.ts）。
// playwright に依存しない純関数にして、driver.ts の handler と試験が同じものを使う
import { pageUrl } from '../web/public-page.ts';
import { isLoopbackUrl } from './loopback.ts';
import { siteAllows } from './sites.ts';

export interface RouteRequest {
  url: string;
  // ページの遷移の要求か（部品の読み込み・fetch・XHR は false）
  navigation: boolean;
  mainFrame: boolean;
  // いまの main frame の URL（まだ無ければ undefined）
  pageUrl: string | undefined;
  // 許されたループバックの URL か（作業用の文脈で許しがあるときだけ。無ければループバックは全部断る）
  allowed?: ((url: string) => boolean) | undefined;
}

// scheme: 許さない種類の URL / navigation: ページの遷移として許さない / downgrade: https のページから http への遷移 /
// listed: 操作の一覧のサイトの（クエリ付き・根ページでない）URL への、確かめを出せない遷移（リダイレクト・一覧外のページからの移動） /
// loopback: 許されていないループバック、または公開のページから来たループバックへの要求 /
// submit: 送信の許しの無い GET 以外の遷移・人のいない実行の公開のホストへの GET 以外の要求（D-8） /
// rule: web_fetch（WebFetch）の deny・ask の決まりに当たるホストへの、確かめを出せない遷移
export type RouteRefusal = 'scheme' | 'navigation' | 'downgrade' | 'listed' | 'loopback' | 'submit' | 'rule';
export type RouteVerdict = { allow: true } | { allow: false; reason: RouteRefusal };

const PARTS = new Set(['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:']);

export function routeVerdict(request: RouteRequest): RouteVerdict {
  let url: URL;
  try { url = new URL(request.url); } catch { return { allow: false, reason: 'scheme' }; }
  if (!PARTS.has(url.protocol)) return { allow: false, reason: 'scheme' };
  if (!request.navigation) return { allow: true };
  // ページの遷移としての data: / blob: は断る（画像などの部品としては上で通している）
  if (url.protocol === 'data:' || url.protocol === 'blob:') return { allow: false, reason: 'navigation' };
  if (!request.mainFrame) return { allow: true };
  if (isLoopbackUrl(request.url)) {
    // ループバックの遷移は、公開の決まり（pageUrl）の代わりに許し（allowed）で決める
    if (!(request.allowed?.(request.url) ?? false)) return { allow: false, reason: 'loopback' };
  } else {
    try { pageUrl(request.url); } catch { return { allow: false, reason: 'navigation' }; }
  }
  if (url.protocol === 'http:' && request.pageUrl !== undefined && /^https:/iu.test(request.pageUrl)) return { allow: false, reason: 'downgrade' };
  return { allow: true };
}

export interface ListedNavigation {
  // 遷移の行き先（main frame の要求の URL）
  url: string;
  // リダイレクトのとき、その手前の要求の URL（リダイレクトでなければ undefined）
  redirectedFrom: string | undefined;
  // リダイレクトでないときの遷移元: いまのページの URL（まだ空なら、開いた元のページの URL）。読めなければ undefined
  sourceUrl: string | undefined;
  // browser_open が確かめ（または一覧外の判定）を済ませた入口の URL。goto の最中だけ入る
  entryUrl: string | undefined;
  // tools.browser.sites（操作の一覧）
  sites: readonly string[];
}

// 同じサイトか: ホストが同じ、または一覧の同じ 1 つの項目に両方が当たる（example.com と www.example.com など）
function sameSite(sites: readonly string[], a: string, b: string): boolean {
  let hostA: string; let hostB: string;
  try { hostA = new URL(a).hostname.toLowerCase(); hostB = new URL(b).hostname.toLowerCase(); } catch { return false; }
  if (hostA !== '' && hostA === hostB) return true;
  if (!siteAllows(sites, a) || !siteAllows(sites, b)) return false;
  return sites.some(entry => siteAllows([entry], a) && siteAllows([entry], b));
}

function withoutHash(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = '';
  return copy.href;
}

// 一覧のサイトで、開くだけの GET が操作になりうる URL か（クエリ付き、またはパスが根ページ以外）
function isActionLike(url: URL): boolean {
  return url.search !== '' || url.pathname !== '/';
}

// browser_open の確かめは、入口の URL しか見ない。ページが勝手に別の URL へ飛ばす（リダイレクト・location 代入・meta refresh）と、
// 一覧のサイトへ Cookie 付きの GET が確かめなしで走るので、確かめを出せない遷移は断る。
// 断るのは、行き先が一覧のサイトの「操作になりうる URL」で、次のどれか:
//  - リダイレクトで、手前の URL が別のサイトのとき
//  - リダイレクトでなく、遷移元が一覧外のサイト（読めない・空のページを含む）のとき
// 妨げないもの: 一覧のサイトの根ページ（クエリなし）への移動 / 同じサイトの中の移動 / 一覧のサイトのページからの移動 /
// 確かめ済みの入口の URL そのもの（リダイレクトでない最初の要求）
export function listedNavigationVerdict(nav: ListedNavigation): RouteVerdict {
  if (nav.sites.length === 0) return { allow: true };
  let target: URL;
  try { target = new URL(nav.url); } catch { return { allow: true }; }
  if (!siteAllows(nav.sites, target) || !isActionLike(target)) return { allow: true };
  const refuse: RouteVerdict = { allow: false, reason: 'listed' };
  if (nav.redirectedFrom !== undefined) return sameSite(nav.sites, nav.redirectedFrom, nav.url) ? { allow: true } : refuse;
  if (nav.entryUrl !== undefined) {
    // 要求の URL に # 以降は載らないので、# 以降を除いて比べる
    try { if (withoutHash(new URL(nav.entryUrl)) === withoutHash(target)) return { allow: true }; } catch { /* 入口が読めなければ、遷移元で決める */ }
  }
  const source = nav.sourceUrl;
  if (source === undefined || source === '' || !/^https?:/iu.test(source)) return refuse;
  if (sameSite(nav.sites, source, nav.url) || siteAllows(nav.sites, source)) return { allow: true };
  return refuse;
}

// web_fetch（WebFetch）の deny・ask の決まりに当たるホストか（config/permissions.ts の restrictedHost）
export interface WebRules { denied: (host: string) => boolean; asked: (host: string) => boolean }

export interface RuledNavigation {
  // 遷移の行き先（枠の遷移の要求の URL。Playwright の横取りはリダイレクトの 2 歩目から先を呼ばないので、リダイレクトの先はここに来ない）
  url: string;
  mainFrame: boolean;
  // browser_open が確かめを済ませた入口の URL。goto の最中の main frame だけ入る
  entryUrl: string | undefined;
  // そのタブで持ち主が確かめた ask のホスト（browser_open の入口が ask に当たったとき。次の browser_open まで）。main frame だけ入る
  approvedHost?: string | undefined;
  rules: WebRules;
}

// browser_open の決まりの確かめは入口の URL しか見ないので、タブの中のリダイレクトでない遷移（リンク・location 代入・meta refresh・送信）にも web_fetch と同じ決まりを当てる。
// リダイレクトの先は、deny を中継（egress-proxy.ts の denyRule）が、着いたページを道具の assertTabUrl が止める。
// deny のホストへは、どの枠の遷移も断る。ask のホストへは main frame で、goto の入口と同じホストか、そのタブで確かめたホスト（approvedHost）だけ通す。
// ループバックの行き先は見ない（web_fetch はループバックを読めない。許しは loopbackVerdict が決める）
export function webRuleVerdict(nav: RuledNavigation): RouteVerdict {
  let url: URL;
  try { url = new URL(nav.url); } catch { return { allow: true }; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || isLoopbackUrl(nav.url)) return { allow: true };
  const host = url.hostname.toLowerCase();
  const refuse: RouteVerdict = { allow: false, reason: 'rule' };
  if (nav.rules.denied(host)) return refuse;
  if (!nav.rules.asked(host)) return { allow: true };
  if (!nav.mainFrame) return refuse;
  if (nav.approvedHost !== undefined && nav.approvedHost === host) return { allow: true };
  if (nav.entryUrl === undefined) return refuse;
  try { return new URL(nav.entryUrl).hostname.toLowerCase() === host ? { allow: true } : refuse; } catch { return refuse; }
}

export interface LoopbackRequest {
  // 要求の URL（行き先がループバックの書き方のものだけをここで見る）
  url: string;
  navigation: boolean;
  // 要求を出した枠の URL（空の枠は親の枠、空の窓は開いた元のページの URL）。読めなければ undefined
  frameUrl: string | undefined;
  // 遷移がリダイレクトなら、その手前の URL
  redirectedFrom: string | undefined;
  // リダイレクトでない遷移の遷移元（枠のいまの URL。空なら親・開いた元）
  sourceUrl: string | undefined;
  // browser_open の goto の最中だけ入る、入口の URL
  entryUrl: string | undefined;
  allowed: (url: string) => boolean;
}

function sameUrl(a: string, b: string): boolean {
  try { return withoutHash(new URL(a)) === withoutHash(new URL(b)); } catch { return false; }
}

// 公開のページからループバックへ行かせない（副の守り。本体は中継の Sec-Fetch-Site / Origin の確かめ）。
// 通すのは、行き先が許されたループバックで、出どころも許されたループバックのとき（遷移はリダイレクトの手前・遷移元）、または入口の URL そのもの
export function loopbackVerdict(request: LoopbackRequest): RouteVerdict {
  const refuse: RouteVerdict = { allow: false, reason: 'loopback' };
  if (!isLoopbackUrl(request.url)) return { allow: true };
  if (!request.allowed(request.url)) return refuse;
  const from = (source: string | undefined): RouteVerdict => (source !== undefined && request.allowed(source) ? { allow: true } : refuse);
  if (!request.navigation) return from(request.frameUrl);
  if (request.redirectedFrom !== undefined) return from(request.redirectedFrom);
  if (request.entryUrl !== undefined && sameUrl(request.entryUrl, request.url)) return { allow: true };
  return from(request.sourceUrl);
}

// 送信の許し: any = 承認された送信の押す・入れる / loopback = その実行の開発サーバーのページで通った押す・入れる（送信の遷移はループバックへだけ）
export type SubmitPermit = 'any' | 'loopback';
// 送信の守りの種類: attended = 持ち主が見ている実行 / unattended = 人のいない実行（タスク・子の担当）
export type SendGuard = 'attended' | 'unattended';

export interface MethodRequest {
  method: string;
  navigation: boolean;
  url: string;
  // そのページの、いまの送信の許し
  permit: SubmitPermit | undefined;
  guard: SendGuard;
  // 許されたループバックの URL か（無ければ () => false）
  allowed: (url: string) => boolean;
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

// D-8: 要素の形で見分けられない送信（type="button" から form.submit() など）の受け皿。
// GET・HEAD は通す。行き先が許されたループバックなら、スクリプトの送信は通し（開発サーバーの画面が動くため）、送信の遷移は許し（loopback / any）があるときだけ通す。
// 人のいない実行は、ほかの行き先への GET・HEAD 以外を、遷移でもスクリプトの fetch / XHR / sendBeacon でも断る（許しがあっても）。
// 持ち主が見ている実行は、遷移だけを見て、承認された送信の最中（any）でなければ断る（スクリプトの fetch / XHR は止めない: R-3）
export function navigationMethodVerdict(request: MethodRequest): RouteVerdict {
  const refuse: RouteVerdict = { allow: false, reason: 'submit' };
  if (READ_METHODS.has(request.method.toUpperCase())) return { allow: true };
  if (isLoopbackUrl(request.url)) {
    if (!request.allowed(request.url)) return refuse;
    return !request.navigation || request.permit !== undefined ? { allow: true } : refuse;
  }
  if (request.guard === 'unattended') return refuse;
  if (!request.navigation) return { allow: true };
  return request.permit === 'any' ? { allow: true } : refuse;
}
