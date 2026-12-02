// ブラウザの driver。playwright-core を import するのはこのファイルだけ（動的 import。無効のあいだは読み込まない）。
// 試験は偽の driver（tests/helpers/fake-browser.ts）を使う。本物は BEAT_BROWSER_LIVE=1 のときだけ動かす
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, ElementHandle, Frame, JSHandle, Locator, Page, Request, Route } from 'playwright-core';
import type { Language } from '../../config/schema.ts';
import type { MessageParams } from '../../shared/messages/define.ts';
import { isEdgeExecutable } from '../../shared/browser-path.ts';
import { guardText, type GuardMessageKey } from '../../shared/messages/guard.ts';
import { toolText, type ToolMessageKey } from '../../shared/messages/tools.ts';
import { isLoopbackUrl } from './loopback.ts';
import { listedNavigationVerdict, loopbackVerdict, navigationMethodVerdict, routeVerdict, webRuleVerdict, type RouteRefusal, type RouteVerdict, type SendGuard, type SubmitPermit, type WebRules } from './route.ts';

export type BrowserFailureCode =
  | 'disabled' | 'no_browser' | 'launch_failed' | 'profile_busy' | 'paused' | 'tab_limit' | 'no_tab'
  | 'timeout' | 'aborted' | 'lost' | 'blocked' | 'nav_failed' | 'page_changed' | 'act_failed' | 'login_open' | 'no_display' | 'ref_limit';

// 文の鍵は道具の文（tools.ts）か、守りの文（guard.ts。9-1a で足したループバックなどの文）
export type BrowserMessageKey = ToolMessageKey | GuardMessageKey;
const browserText = (language: Language, key: BrowserMessageKey, params: MessageParams): string =>
  Object.hasOwn(toolText.tables.en, key) ? toolText(language, key as ToolMessageKey, params) : guardText(language, key as GuardMessageKey, params);

// ブラウザの道具の失敗。key と params からアプリの決まった文を作る（nav_failed だけ、相手・Playwright の文字が params に入る）
export class BrowserFailure extends Error {
  readonly code: BrowserFailureCode;
  readonly key: BrowserMessageKey;
  readonly params: MessageParams;
  constructor(code: BrowserFailureCode, key: BrowserMessageKey, params: MessageParams = {}) {
    super(browserText('en', key, params));
    this.code = code; this.key = key; this.params = params;
  }

  text(language: Language): string { return browserText(language, this.key, this.params); }
  // 文が全部アプリの決まった文か（そうなら、外から読んだ内容を含まない）。blocked_rule の {host} は相手のページが決める（リダイレクト先・リンク・枠の URL）ので外の内容に数える（web_fetch の fetch.redirect_restricted と同じ）
  get appTextOnly(): boolean { return this.code !== 'nav_failed' && this.key !== 'browser.blocked_rule'; }
}

// 中止の信号と競わせる。中止されたら待たずに aborted で終える（ページの仕事は続いても、結果は誰も受け取らない）
export function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { work.catch(() => undefined); return Promise.reject(new BrowserFailure('aborted', 'browser.aborted')); }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(new BrowserFailure('aborted', 'browser.aborted')); };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => { signal.removeEventListener('abort', onAbort); });
  });
}

export const REFUSAL_KEYS: Record<RouteRefusal, BrowserMessageKey> = {
  scheme: 'browser.blocked_scheme',
  navigation: 'browser.blocked_navigation',
  downgrade: 'browser.blocked_downgrade',
  listed: 'browser.blocked_listed',
  loopback: 'browser.blocked_loopback',
  submit: 'browser.blocked_submit',
  rule: 'browser.blocked_rule',
};

// 横取りが断った遷移の失敗。rule は断った行き先のホストを添える（web_fetch の fetch.redirect_restricted と同じ）
export function refusalFailure(refusal: RouteRefusal, host: string | undefined): BrowserFailure {
  return new BrowserFailure('blocked', REFUSAL_KEYS[refusal], refusal === 'rule' ? { host: host ?? '?' } : undefined);
}

export interface LaunchOptions {
  profileDir: string;
  // どちらも undefined なら自動（手元の Chrome）。Edge は使わない
  channel: 'chrome' | undefined;
  executablePath: string | undefined;
  headless: boolean;
  proxy: { server: string; username: string; password: string };
  viewport: { width: number; height: number };
  locale: string;
  actionTimeoutMs: number;
  // 操作の一覧（tools.browser.sites）を、遷移のたびに読む関数。一覧のサイトへの確かめを出せない遷移（リダイレクトなど）を断るのに使う。
  // 省くと（ログイン用の窓など）この守りは働かない
  sites?: (() => readonly string[]) | undefined;
  // web_fetch（WebFetch）の deny・ask の決まりを、遷移のたびに読む関数。タブの中の遷移（リダイレクト・その後の移動）にも決まりを当てる（route.ts の webRuleVerdict）。
  // 省くと（ログイン用の窓など）この守りは働かない
  webRules?: (() => WebRules) | undefined;
  // 送信の守り（9-1b の D-8）。attended: 持ち主が見ている実行（送信の許しの無い GET 以外の遷移を断る）/ unattended: 人のいない実行（加えて、公開のホストへの GET・HEAD・OPTIONS 以外の要求を全部断る）。
  // 省くと（ログイン用の窓。持ち主が自分で操作する）この守りは働かない
  sendGuard?: SendGuard | undefined;
}

// 作業用のブラウザ（プロファイルを残さない chromium.launch）の起動の選択。proxy は土台の中継（公開の決まりだけ・ループバックなし）
export type WorkLaunchOptions = Pick<LaunchOptions, 'channel' | 'executablePath' | 'headless' | 'proxy'>;

// 作業用の文脈（会話ごと）。proxy はその文脈だけの中継。loopback は「許されたループバックの URL か」（許しが無ければ undefined = ループバックは全部断る）
export interface WorkContextOptions extends Pick<LaunchOptions, 'proxy' | 'viewport' | 'locale' | 'actionTimeoutMs' | 'sites' | 'webRules'> {
  loopback?: ((url: string) => boolean) | undefined;
  sendGuard: SendGuard;
}

export interface WorkBrowserHandle {
  newContext(options: WorkContextOptions): Promise<BrowserHandle>;
  onDisconnected(cb: () => void): void;
  close(): Promise<void>;
}

export interface ElementState { visible: boolean; enabled: boolean }

// 探し直す要素: ref は Playwright の印（ai の形の表の [ref=…]。その表の、その要素そのもの）。role・name は Browser の欄の表示と記録に使う。
// verify: 要素をつかんだあと、押す前に呼ぶ確かめ（ページを読み直して、番号がまだ同じ要素と同じ中身を指すか）。false なら押さない
export interface ElementTarget { ref: string; role: string; name: string; verify?: () => Promise<boolean> }
// 探し直した要素の属性（パスワード欄などの判定に使う。ariaSnapshot からは分からないので、要素そのものから読む）
export interface ElementDetail extends ElementState {
  // <input> は DOM の type（ブラウザが正規化したもの）、それ以外は type 属性。小文字。無ければ undefined
  type: string | undefined;
  autocomplete: string | undefined;
  // 要素のタグ名（小文字）。select が本物の <select> かの判定に使う（役割だけでは自前の部品と見分けられない）
  tag?: string | undefined;
  // フォームとの関係（D-5）。submits: 押すとフォームが送られる部品（form に属する submit / image、formaction・formmethod を持つボタン。label は label.control、部品の中の要素はその部品で見る）
  form: { inForm: boolean; submits: boolean };
  // 見えている範囲での要素の位置（CSS ピクセル。Browser の欄の AI の指に使う。9-2b）。読めなければ undefined
  box?: ElementBox | undefined;
}
export interface ElementBox { x: number; y: number; width: number; height: number }
// 操作のあいだに起きたページ側の出来事。数だけ（ダイアログの文などページの文字は持たない）。blocked: 送信の守り（D-8）が断った要求の数
export interface ActionEvents { dialogs: number; downloads: number; fileChoosers: number; blocked: number }

// 探し直した要素の属性とフォームとの関係を、要素から読む。ブラウザの中で動く（locator.evaluate に渡す）ので、この関数の外の名前を使わない。
// 試験は jsdom の要素で同じ関数を呼ぶ
export function elementFacts(el: Element): { type: string | null; autocomplete: string | null; inForm: boolean; submits: boolean; tag: string } {
  const tagOf = (node: Element): string => node.tagName.toLowerCase();
  const typed = tagOf(el) === 'input' ? (el as HTMLInputElement).type : el.getAttribute('type');
  const autocomplete = (el.getAttribute('autocomplete') ?? '').trim().toLowerCase() || null;
  const node: Element = tagOf(el) === 'label' && (el as HTMLLabelElement).control ? (el as HTMLLabelElement).control! : el;
  const part: Element = node.closest('button, input') ?? node;
  const tag = tagOf(part);
  const formOwner = tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea' ? (part as HTMLButtonElement).form : null;
  const kind = tag === 'button' ? (part as HTMLButtonElement).type : tag === 'input' ? (part as HTMLInputElement).type : '';
  const submitPart = tag === 'button' ? kind === 'submit' : tag === 'input' && (kind === 'submit' || kind === 'image');
  const buttonLike = tag === 'button' || (tag === 'input' && (kind === 'submit' || kind === 'image' || kind === 'button'));
  const overrides = buttonLike && (part.hasAttribute('formaction') || part.hasAttribute('formmethod'));
  const owned = formOwner !== null && formOwner !== undefined;
  return {
    type: typed ? typed.trim().toLowerCase() : null,
    autocomplete,
    inForm: owned || node.closest('form') !== null,
    submits: (owned && submitPart) || overrides,
    tag: tagOf(el),
  };
}

// browser_act の press で押せる鍵（閉じた一覧）。Enter（送信になりうる）・Space（押すのと同じになりうる）・修飾つき・削除・文字は入れない。
// 入力の確かめ（browser.ts の STEP）と、driver の press の両方がこの一覧を使う
export const PRESS_KEYS = ['Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'] as const;
export type PressKey = typeof PRESS_KEYS[number];
export const isPressKey = (key: string): key is PressKey => (PRESS_KEYS as readonly string[]).includes(key);

// キーボードの焦点がどこにあるか（press の判定に使う）。none: 焦点が無い（body）/ element: 主文書の要素（開いた shadow DOM の中も辿る）/
// frame: 枠（iframe・frame・object・embed）の中、または中を読めない部品。枠の中は見えないので、鍵は送らない。
//   中を読めない部品のうち、閉じた shadow DOM を持つ部品（div・section・body など標準の要素も持てる）は、ページの中からは見分けられない（host が焦点に見え、shadowRoot は null）ので、
//   PlaywrightPage が DevTools の道（CDP）でブラウザ自身の DOM を読んで frame にする。ここ（focusFacts）で frame にするのは、枠の要素と、
//   名前に - を含み shadowRoot が読めないカスタム要素（安全側。shadow を持たないものも断る）と、辿る段数の上限で止まった部品（奥にまだ焦点がある）だけ
// tag・type・autocomplete・hint は element のときの要素の手がかり（hint はページが付けた名前などを 200 字までつないだもの。判定と比べるだけで、出力には出さない）
export interface FocusFacts { where: 'none' | 'element' | 'frame'; tag: string | null; type: string | null; autocomplete: string | null; hint: string }
export const NO_FOCUS: FocusFacts = { where: 'none', tag: null, type: null, autocomplete: null, hint: '' };

// 焦点のある要素。ブラウザの中で動く（page.evaluateHandle に渡す）ので、この関数の外の名前を使わない。shadow DOM（開いたもの）は中まで辿る
export function activeElementOf(): Element | null {
  let active: Element | null = (globalThis as { document?: Document }).document?.activeElement ?? null;
  for (let depth = 0; active !== null && active.shadowRoot !== null && depth < 16; depth += 1) {
    const inner: Element | null = active.shadowRoot.activeElement;
    if (inner === null) break;
    active = inner;
  }
  return active;
}

// 焦点のある要素の事実。ブラウザの中で動く（handle.evaluate に渡す）ので、この関数の外の名前を使わない。試験は jsdom の要素で同じ関数を呼ぶ
export function focusFacts(el: Element): FocusFacts {
  const doc = (globalThis as { document?: Document }).document;
  if (el === doc?.body || el === doc?.documentElement) return { where: 'none', tag: null, type: null, autocomplete: null, hint: '' };
  const tag = el.tagName.toLowerCase();
  // 枠の中は見えない。閉じた shadow DOM（shadowRoot が読めない）を持ちうる部品（名前に - を含むカスタム要素）も、中を読めないので同じに扱う。
  // 辿る段数の上限（activeElementOf）で止まった部品は、開いた shadow DOM の奥にまだ焦点がある（shadowRoot.activeElement が残っている）。奥は読んでいないので同じに扱う
  if (tag === 'iframe' || tag === 'frame' || tag === 'object' || tag === 'embed' || (tag.includes('-') && el.shadowRoot === null) || (el.shadowRoot !== null && el.shadowRoot.activeElement !== null)) {
    return { where: 'frame', tag, type: null, autocomplete: null, hint: '' };
  }
  const type = tag === 'input' ? (el as HTMLInputElement).type : el.getAttribute('type');
  const autocomplete = (el.getAttribute('autocomplete') ?? '').trim().toLowerCase() || null;
  const parts: string[] = [];
  for (const name of ['aria-label', 'placeholder', 'name', 'id', 'title']) parts.push(el.getAttribute(name) ?? '');
  const labels = (el as HTMLInputElement).labels;
  if (labels) for (const label of Array.from(labels)) parts.push(label.textContent ?? '');
  const by = el.getAttribute('aria-labelledby');
  if (by !== null && doc) for (const id of by.split(/\s+/u)) parts.push(doc.getElementById(id)?.textContent ?? '');
  const hint = parts.join(' ').replace(/\s+/gu, ' ').trim().slice(0, 200);
  return { where: 'element', tag, type: type ? type.trim().toLowerCase() : null, autocomplete, hint };
}

// <select> に、そのラベルの（使える）選択肢があるか。ブラウザの中で動く（handle.evaluate に渡す）ので、この関数の外の名前を使わない
export function optionExists(el: Element, label: string): boolean {
  const options = (el as HTMLSelectElement).options;
  if (!options) return false;
  for (let i = 0; i < options.length; i += 1) {
    const option = options[i]!;
    const group = option.parentElement;
    const off = option.disabled || (group !== null && group.tagName === 'OPTGROUP' && (group as HTMLOptGroupElement).disabled);
    if (option.label === label && !off) return true;
  }
  return false;
}

// press を送ってよいページ: 焦点を判定したときの URL と文書の代（driver は、押す直前にいまのページと比べる）
export interface PressAt { url: string; documentId: number }

// いまの焦点の要素が el と同じか。activeElementOf と同じ辿り方（ブラウザの中で動く関数は互いを呼べないので、同じ形を持つ）。ブラウザの中で動く（handle.evaluate に渡す）ので、この関数の外の名前を使わない
export function isActiveElement(el: Element): boolean {
  let active: Element | null = (globalThis as { document?: Document }).document?.activeElement ?? null;
  for (let depth = 0; active !== null && active.shadowRoot !== null && depth < 16; depth += 1) {
    const inner: Element | null = active.shadowRoot.activeElement;
    if (inner === null) break;
    active = inner;
  }
  return active === el;
}

export interface PageHandle {
  url(): string;
  title(): Promise<string>;
  // 見えている本文（innerText 相当）。maxChars を超える分は切る
  text(maxChars: number): Promise<string>;
  // ai の形の ariaSnapshot（各行に Playwright の印 [ref=…]。elements.ts が読む）。ふつうの形は撮らない（撮ると印が引けなくなる）
  snapshot(): Promise<string>;
  // 文書の代。主フレームが移動するたび（再読み込み・POST の結果・pushState も）に 1 つ進む
  documentId(): number;
  goto(url: string, timeoutMs: number): Promise<{ status: number | undefined }>;
  // 印がいまも 1 つの主フレームの要素を指すときだけ、その要素の状態と属性。そうでなければ undefined
  locate(target: ElementTarget): Promise<ElementDetail | undefined>;
  // 押す / 文字を入れる（submit なら最後に Enter）。実行の直前に印を引き直し、要素をつかみ、確かめ（verify）と、引き直した要素がつかんだ要素と同じかを見て、違えば page_changed。
  // ダイアログは閉じ（beforeunload だけ離れる）、ダウンロードは断り、ファイル選択は閉じて、数を返す
  click(target: ElementTarget, timeoutMs: number): Promise<ActionEvents>;
  fill(target: ElementTarget, text: string, submit: boolean, timeoutMs: number): Promise<ActionEvents>;
  // <select> の選択肢をラベル（完全一致）で選ぶ。click と同じ道（つかむ・確かめ・同じ要素か）。有効な選択肢が無ければ act_failed（browser.select_no_option）
  select(target: ElementTarget, label: string, timeoutMs: number): Promise<ActionEvents>;
  // いまのキーボードの焦点の事実（枠の中・閉じた shadow DOM の部品・要素・無し）。読めなければ（閉じた shadow DOM の確かめが使えないときも）page_changed
  focus(): Promise<FocusFacts>;
  // 焦点に鍵（PRESS_KEYS のどれか）を押す。一覧外の鍵は blocked。押す直前に焦点を読み直し、いまのページが at（判定したときの URL と文書の代）と同じで、
  // 焦点が expected（判定したときの事実）と同じでなければ、また枠の中・閉じた shadow DOM の部品なら page_changed で押さない。
  // 焦点が要素なら、その読んだ要素に押す（ページの焦点が移っても、判定した要素に届く）
  press(key: string, expected: FocusFacts, timeoutMs: number, at: PressAt): Promise<ActionEvents>;
  // 押す・入れるのあいだだけ効く送信の許し（D-8）。any: 承認された送信 / loopback: 許されたループバックで通った操作（ループバックへの送信だけ）/ undefined: 許しなし
  permitSubmits(permit: SubmitPermit | undefined): void;
  // 見えている範囲だけの PNG
  screenshot(): Promise<Buffer>;
  // 要求の横取りが最後に断った遷移の理由（goto と、押す・入れる・選ぶ・キーの前に消し、断られたら入る）
  lastRefusal(): RouteRefusal | undefined;
  // 最後に断った遷移の行き先のホスト。持たない driver（偽物）は省ける
  lastRefusalHost?(): string | undefined;
  // そのタブで持ち主が確かめた ask のホスト（web_fetch の決まり）。browser_open が goto のあとに入れ、goto の始めに消える
  approveHost(host: string | undefined): void;
  // 主フレームのほかの枠の URL（スクリーンショットの前の確かめ）。持たない driver（偽物）は省ける
  frameUrls?(): string[];
  // 画面の大きさ（CSS ピクセル）を変える。持たない driver（偽物）は省ける
  setViewport?(size: ViewportSize): Promise<void>;
  // タブが閉じたときの知らせ（持ち主が手で閉じたとき・こちらが閉じたとき・ブラウザごと閉じたとき）。持たない driver（偽物）は省ける
  onClose?(cb: () => void): void;
  // もう閉じているか。持たない driver（偽物）は省ける。閉じた知らせを登録するより先に閉じたタブを見分ける
  isClosed?(): boolean;
  close(): Promise<void>;
}

export interface ViewportSize { width: number; height: number }

export interface BrowserHandle {
  newPage(): Promise<PageHandle>;
  pages(): PageHandle[];
  // ページ側が開いた窓（ポップアップ）。newPage で作ったものは通知しない
  onPage(cb: (page: PageHandle) => void): void;
  close(): Promise<void>;
  onDisconnected(cb: () => void): void;
}

export interface BrowserDriver {
  // 起動に失敗したら BrowserFailure を投げる
  launch(options: LaunchOptions): Promise<BrowserHandle>;
  // 作業用のブラウザ（会話ごとの文脈を作る）。起動に失敗したら BrowserFailure を投げる。持たない driver（下見のサーバーの起動しない driver）は作業用を起動できない
  launchWork?(options: WorkLaunchOptions): Promise<WorkBrowserHandle>;
}

export const LAUNCH_TIMEOUT_MS = 30_000;
export const CLOSE_TIMEOUT_MS = 10_000;

// ブラウザの子プロセスに渡す環境変数の名前（これだけ。.env の鍵などは渡さない）
const ENV_NAMES = new Set(['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']);

export function childEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && ENV_NAMES.has(key.toUpperCase())) env[key] = value;
  }
  return env;
}

// Playwright が標準で付ける --disable-features の中身（playwright-core 1.65 時点）。
// Chromium は --disable-features を 1 つしか読まず、あとから渡した引数が勝つ。こちらの --disable-features が Playwright の既定を潰さないよう、既定をここに写して足す
// （MediaRouter・OptimizationHints・NetworkTimeServiceQuerying・PreconnectToSearch などは、起動時の余計な通信を止める）。
// Playwright の版を上げたら、tests/browser-driver-static.test.ts が一覧との食い違いを見つける
const PLAYWRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync', 'DestroyProfileOnBrowserClose', 'HttpsUpgrades', 'HttpsFirstBalancedModeAutoEnable', 'LensOverlay',
  'MediaRouter', 'PaintHolding', 'ThirdPartyStoragePartitioning', 'AvoidCorsURLLoaderRestartOnRedirect', 'TcpPortRandomizationWin',
  'OptimizationHints', 'NetworkTimeServiceQuerying', 'AimEnabled', 'PreconnectToSearch', 'msForceBrowserSignIn', 'msEdgeUpdateLaunchServicesPreferredVersion',
];

// 固定の起動引数（設定で外せない）
export function launchArgs(): string[] {
  return [
    '--proxy-bypass-list=<-loopback>',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--dns-prefetch-disable',
    '--disable-background-networking',
    '--no-pings',
    '--disable-extensions',
    '--disable-sync',
    '--no-first-run',
    '--no-default-browser-check',
    '--deny-permission-prompts',
    `--disable-features=${[...PLAYWRIGHT_DISABLED_FEATURES, 'PasswordManagerOnboarding', 'AutofillServerCommunication'].join(',')}`,
  ];
}

// Playwright の起動の選択（ブラウザの分。固定。設定で変えられるのは headless・channel・executablePath だけ）
export function browserLaunchOptions(o: WorkLaunchOptions, env: Record<string, string> = childEnv()) {
  return {
    ...(o.channel ? { channel: o.channel } : {}),
    ...(o.executablePath ? { executablePath: o.executablePath } : {}),
    headless: o.headless,
    proxy: { server: o.proxy.server, username: o.proxy.username, password: o.proxy.password },
    args: launchArgs(),
    env,
    timeout: LAUNCH_TIMEOUT_MS,
  };
}

// Playwright の文脈の選択（ページの分。固定）
export function contextOptions(o: Pick<LaunchOptions, 'viewport' | 'locale'>) {
  return {
    viewport: { width: o.viewport.width, height: o.viewport.height },
    locale: o.locale,
    acceptDownloads: false,
    serviceWorkers: 'block' as const,
    bypassCSP: false,
    javaScriptEnabled: true,
    permissions: [] as string[],
    ignoreHTTPSErrors: false,
  };
}

// 持ち主のプロファイル（launchPersistentContext）の選択 = ブラウザの分 + 文脈の分
export function playwrightOptions(o: LaunchOptions, env: Record<string, string> = childEnv()) {
  return { ...browserLaunchOptions(o, env), ...contextOptions(o) };
}

// 作業用の文脈の選択。中継は文脈ごと。ループバックも文脈の中継に通す（<-loopback> を自分で書く: Playwright の環境変数に左右されない）
export function workContextOptions(o: WorkContextOptions) {
  return {
    ...contextOptions(o),
    proxy: { server: o.proxy.server, username: o.proxy.username, password: o.proxy.password, bypass: '<-loopback>' },
  };
}

export function systemLocale(): string { return Intl.DateTimeFormat().resolvedOptions().locale; }

// パスワードを覚えさせない・自動で入れさせない（プロファイルの Default/Preferences。ブラウザが閉じているあいだに書く）
export function seedPreferences(profileDir: string): void {
  const dir = join(profileDir, 'Default');
  // プロファイルはログイン情報（cookie）を持つので、持ち主だけが読める権限（0o700）にする。Windows では権限の指定は無視される
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(profileDir, 0o700); chmodSync(dir, 0o700); } catch { /* 直せなくても起動は止めない */ }
  const file = join(dir, 'Preferences');
  let prefs: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) prefs = parsed as Record<string, unknown>;
  } catch (e) {
    // 無ければ新しく作る。壊れていて読めないものは触らない（ブラウザが作り直す）
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const profile = typeof prefs['profile'] === 'object' && prefs['profile'] !== null ? prefs['profile'] as Record<string, unknown> : {};
  prefs['credentials_enable_service'] = false;
  prefs['profile'] = { ...profile, password_manager_enabled: false };
  writeFileSync(file, JSON.stringify(prefs), { encoding: 'utf8', mode: 0o600 });
}

function classifyLaunchError(error: unknown): BrowserFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (/Executable doesn't exist|is not found at|distribution '.*' is not found|Chromium distribution|no such file/iu.test(message)) return new BrowserFailure('no_browser', 'browser.no_browser');
  if (/ProcessSingleton|SingletonLock|already in use|profile appears to be in use|user data directory is already/iu.test(message)) return new BrowserFailure('profile_busy', 'browser.profile_busy');
  return new BrowserFailure('launch_failed', 'browser.launch_failed');
}

const sameFocus = (a: FocusFacts, b: FocusFacts): boolean => a.where === b.where && a.tag === b.tag && a.type === b.type && a.autocomplete === b.autocomplete && a.hint === b.hint;

const clipLine = (text: string, max: number) => text.replace(/\s+/gu, ' ').trim().slice(0, max);

// 要求を出した枠の出どころの URL。空の枠（about:blank / about:srcdoc）は親の枠、空の窓は開いた元のページの URL。読めなければ undefined
export async function frameSource(frame: Frame): Promise<string | undefined> {
  let current: Frame | null = frame;
  for (let depth = 0; current !== null && depth < 16; depth += 1) {
    const url = current.url();
    if (url !== '' && !url.startsWith('about:')) return url;
    const parent: Frame | null = current.parentFrame();
    if (parent !== null) { current = parent; continue; }
    const opener: Page | null = await current.page().opener().catch(() => null);
    current = opener === null ? null : opener.mainFrame();
  }
  return undefined;
}

// 押したあと、遷移や新しい窓が起きるのを少し待つ（長くは待たない）
const SETTLE_MS = 250;
const SETTLE_LOAD_MS = 1000;
const BOX_TIMEOUT_MS = 1000;
// 確かめたあと、本当の操作が待ってよい時間（操作できる形になるのは先に待つので、ふだんはすぐ終わる）
const ACT_AFTER_CHECK_MS = 1000;
// 押したあと、差分を撮る前に DOM が静まるのを待つ（P3b）: DOM が 300 ms 動かなくなるまで、最大 1.5 秒。
// 差分の取りこぼしを減らすためだけの待ちで、守りは押す・入れるの前のその場の取り直しが受け持つ
export const QUIET_MS = 300;
export const QUIET_MAX_MS = 1500;

// ページの中で DOM の変化を見張り、quietMs 動かなければ true、maxMs で false、見張りが使えなければすぐ false（ページの中で動くので、外の名前を使わない）
export function domQuiet(limits: { quietMs: number; maxMs: number }): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const Observer = (globalThis as { MutationObserver?: typeof MutationObserver }).MutationObserver;
    const root = (globalThis as { document?: Document }).document?.documentElement;
    if (typeof Observer !== 'function' || !root) { resolve(false); return; }
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let cap: ReturnType<typeof setTimeout> | undefined;
    let observer: MutationObserver | undefined;
    const stop = (value: boolean): void => { clearTimeout(quiet); clearTimeout(cap); observer?.disconnect(); resolve(value); };
    try {
      observer = new Observer(() => { clearTimeout(quiet); quiet = setTimeout(() => { stop(true); }, limits.quietMs); });
      observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch { stop(false); return; }
    quiet = setTimeout(() => { stop(true); }, limits.quietMs);
    cap = setTimeout(() => { stop(false); }, limits.maxMs);
  });
}

class PlaywrightPage implements PageHandle {
  readonly page: Page;
  refusal: RouteRefusal | undefined;
  refusedHost: string | undefined;
  // そのタブで持ち主が確かめた ask のホスト（approveHost）
  approvedHost: string | undefined;
  // goto の最中だけ入る、browser_open が確かめを済ませた入口の URL（その最初の要求は、一覧のサイトの URL でも断らない）
  entry: string | undefined;
  // 送信の許し（permitSubmits）。押す・入れるの終わり（遷移を待つ間も）まで効く
  permit: SubmitPermit | undefined;
  #events: ActionEvents = { dialogs: 0, downloads: 0, fileChoosers: 0, blocked: 0 };
  #document = 0;
  constructor(page: Page) {
    this.page = page;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) this.#document += 1; });
    // ページ側の出来事には、いつも自分で答える（放っておくとページが止まる）。中身は読まない
    page.on('dialog', dialog => {
      this.#events.dialogs++;
      // beforeunload（離れてよいか）だけは、離れるのを妨げないよう受ける。ほかの alert / confirm / prompt は閉じる（承諾しない）
      void (dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
    });
    page.on('download', download => { this.#events.downloads++; void download.cancel().catch(() => undefined); });
    page.on('filechooser', () => { this.#events.fileChoosers++; });
  }

  url(): string { return this.page.url(); }
  title(): Promise<string> { return this.page.title(); }
  async text(maxChars: number): Promise<string> {
    const text = await this.page.locator('body').innerText();
    return text.length > maxChars ? text.slice(0, maxChars) : text;
  }

  snapshot(): Promise<string> { return this.page.ariaSnapshot({ mode: 'ai' }); }
  documentId(): number { return this.#document; }

  async goto(url: string, timeoutMs: number): Promise<{ status: number | undefined }> {
    this.refusal = undefined;
    this.refusedHost = undefined;
    this.approvedHost = undefined;
    try { this.entry = new URL(url).href; } catch { this.entry = undefined; }
    try {
      const response = await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      return { status: response?.status() };
    } catch (e) {
      if (this.refusal) throw refusalFailure(this.refusal, this.refusedHost);
      const message = e instanceof Error ? e.message : String(e);
      if ((e as { name?: string }).name === 'TimeoutError') throw new BrowserFailure('timeout', 'browser.timeout', { sec: Math.round(timeoutMs / 1000) });
      throw new BrowserFailure('nav_failed', 'browser.nav_failed', { reason: clipLine(message.replace(/^page\.goto:\s*/iu, ''), 200) });
    } finally {
      this.entry = undefined;
    }
  }

  // 印の要素。最後の表に無い印は 0 件（数えずに押すと時間切れまで待つので、先に数える）。1 件で、主フレームの要素のときだけ
  async #locator(target: ElementTarget): Promise<Locator | undefined> {
    const one = this.page.getByRef(target.ref);
    if (await one.count() !== 1) return undefined;
    const handle = await one.elementHandle({ timeout: BOX_TIMEOUT_MS }).catch(() => null);
    if (!handle) return undefined;
    try {
      return (await handle.ownerFrame()) === this.page.mainFrame() ? one : undefined;
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }

  async locate(target: ElementTarget): Promise<ElementDetail | undefined> {
    const one = await this.#locator(target);
    if (!one) return undefined;
    const attrs = await one.evaluate(elementFacts);
    let box: ElementBox | null = null;
    try { box = await one.boundingBox({ timeout: BOX_TIMEOUT_MS }); } catch { box = null; }
    return {
      ...(box ? { box: { x: box.x, y: box.y, width: box.width, height: box.height } } : {}),
      visible: await one.isVisible(), enabled: await one.isEnabled(), type: attrs.type ?? undefined, autocomplete: attrs.autocomplete ?? undefined, ...(attrs.tag ? { tag: attrs.tag } : {}),
      // 読めない形なら送信とみなす（迷ったら聞く側）
      form: { inForm: attrs.inForm === true, submits: attrs.submits !== false },
    };
  }

  // 確かめ（verify）のあと、印を引き直した要素が、つかんだ要素と同じものか
  async #samePinned(target: ElementTarget, pinned: ElementHandle): Promise<boolean> {
    const again = await this.#locator(target);
    const handle = again ? await again.elementHandle({ timeout: BOX_TIMEOUT_MS }).catch(() => null) : null;
    if (!handle) return false;
    try {
      return await pinned.evaluate((a, b) => a === b, handle).catch(() => false);
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }

  // 操作の前に出来事の数を 0 に戻し、あとで返す
  // 印の要素をつかんで（ElementHandle）操作する。まず操作できる形になるまで待ち（ready: 試しの押し・入れられる状態。長く待ちうる）、
  // そのあとで確かめ（ページを読み直して番号がまだ同じ要素と中身を指すか）と、引き直した要素がつかんだ要素と同じかを見て（どちらかが違えば押さない）、
  // 最後に短い時間の上限（ACT_AFTER_CHECK_MS）で本当の操作をする（確かめてから操作までのあいだを短くする）
  async #act(target: ElementTarget, timeoutMs: number, ready: (one: ElementHandle) => Promise<void>, work: (one: ElementHandle, timeout: number) => Promise<void>): Promise<ActionEvents> {
    const one = await this.#locator(target);
    if (!one) throw new BrowserFailure('page_changed', 'browser.page_changed');
    const pinned = await one.elementHandle({ timeout: BOX_TIMEOUT_MS }).catch(() => null);
    if (!pinned) throw new BrowserFailure('page_changed', 'browser.page_changed');
    try {
      await this.#step(timeoutMs, () => ready(pinned));
      const confirmed = (target.verify === undefined || await target.verify().catch(() => false)) && await this.#samePinned(target, pinned).catch(() => false);
      if (!confirmed) throw new BrowserFailure('page_changed', 'browser.page_changed');
      this.#events = { dialogs: 0, downloads: 0, fileChoosers: 0, blocked: 0 };
      this.refusal = undefined;
      this.refusedHost = undefined;
      const after = Math.min(timeoutMs, ACT_AFTER_CHECK_MS);
      await this.#step(after, () => work(pinned, after));
    } finally {
      await pinned.dispose().catch(() => undefined);
    }
    return this.#settled();
  }

  // 操作のあと、遷移や新しい窓・ダイアログが起きるのを少し待ち、DOM が静まるのを待って、起きた出来事の数を返す
  async #settled(): Promise<ActionEvents> {
    await new Promise<void>(resolve => { setTimeout(resolve, SETTLE_MS); });
    await this.page.waitForLoadState('domcontentloaded', { timeout: SETTLE_LOAD_MS }).catch(() => undefined);
    await this.#quiet();
    return { ...this.#events };
  }

  // DOM が静まるまでの待ち。ページの中の時計に頼らず、こちらの時計でも 1.5 秒で止める。見張りが動かない（投げる・移動で消える）ときは待たない
  async #quiet(): Promise<void> {
    let cap: ReturnType<typeof setTimeout> | undefined;
    const capped = new Promise<void>(resolve => { cap = setTimeout(resolve, QUIET_MAX_MS); });
    const watched = (async () => { await this.page.evaluate(domQuiet, { quietMs: QUIET_MS, maxMs: QUIET_MAX_MS }); })().catch(() => undefined);
    try {
      await Promise.race([capped, watched]);
    } finally {
      clearTimeout(cap);
    }
  }

  // Playwright の失敗を beat の失敗にする（Playwright の文にはページの文字が入りうるので、そのままは出さない）
  async #step(timeoutMs: number, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (e) {
      if (e instanceof BrowserFailure) throw e;
      if ((e as { name?: string }).name === 'TimeoutError') throw new BrowserFailure('timeout', 'browser.timeout', { sec: Math.max(1, Math.round(timeoutMs / 1000)) });
      throw new BrowserFailure('act_failed', 'browser.act_failed');
    }
  }

  click(target: ElementTarget, timeoutMs: number): Promise<ActionEvents> {
    return this.#act(target, timeoutMs, one => one.click({ trial: true, timeout: timeoutMs }), (one, timeout) => one.click({ timeout }));
  }

  fill(target: ElementTarget, text: string, submit: boolean, timeoutMs: number): Promise<ActionEvents> {
    return this.#act(target, timeoutMs, async one => {
      await one.waitForElementState('stable', { timeout: timeoutMs });
      await one.waitForElementState('editable', { timeout: timeoutMs });
    }, async (one, timeout) => {
      await one.fill(text, { timeout });
      if (submit) await one.press('Enter', { timeout });
    });
  }

  // 選ぶのはラベルだけ（値・番号では選ばない）。操作できる形になるのを待ったあと、有効な選択肢があることを先に見る（無いまま Playwright に任せると、時間切れまで待つ）
  select(target: ElementTarget, label: string, timeoutMs: number): Promise<ActionEvents> {
    return this.#act(target, timeoutMs, async one => {
      await one.waitForElementState('stable', { timeout: timeoutMs });
      await one.waitForElementState('enabled', { timeout: timeoutMs });
      if (!await one.evaluate(optionExists, label)) throw new BrowserFailure('act_failed', 'browser.select_no_option');
    }, async (one, timeout) => { await one.selectOption({ label }, { timeout }); });
  }

  // 焦点のある要素が閉じた shadow DOM を持つか。ページの中からは読めない（host が焦点に見え、中の入力欄・枠は見えない）ので、
  // DevTools の道（CDP）でブラウザ自身の DOM を読む（activeElementOf と同じ要素を引き、DOM.describeNode の shadowRoots に closed があるか）。
  // 道が使えない（Chromium でない）・要素が返らないときは投げる（読めなかったものは通さない）。道は必ず閉じる
  async #hostsClosedShadow(): Promise<boolean> {
    const session = await this.page.context().newCDPSession(this.page);
    try {
      const { result } = await session.send('Runtime.evaluate', { expression: `(${activeElementOf.toString()})()` });
      if (result.objectId === undefined) throw new Error('no active element');
      const { node } = await session.send('DOM.describeNode', { objectId: result.objectId });
      return (node.shadowRoots ?? []).some(root => root.shadowRootType === 'closed');
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  // 焦点のある要素をつかんで、その事実を読む。要素が無ければ（焦点が無い）つかむものは無い。
  // 読んだ要素が閉じた shadow DOM を持つなら frame にする（中の焦点は読めない）。確かめのあいだに焦点が動いていたら（別の要素を確かめたかもしれない）読めなかったことにする。
  // 読めなければ（ページが閉じた・移った・確かめの道が使えない）page_changed
  async #focused(): Promise<{ facts: FocusFacts; element: ElementHandle<Element> | null }> {
    let js: JSHandle | undefined;
    let element: ElementHandle<Element> | null = null;
    try {
      js = await this.page.evaluateHandle(activeElementOf);
      element = js.asElement() as ElementHandle<Element> | null;
      if (element === null) { await js.dispose().catch(() => undefined); return { facts: NO_FOCUS, element: null }; }
      let facts = await element.evaluate(focusFacts);
      if (facts.where !== 'frame') {
        const closed = await this.#hostsClosedShadow();
        if (!await element.evaluate(isActiveElement)) throw new Error('focus moved');
        if (closed) facts = { where: 'frame', tag: facts.tag, type: null, autocomplete: null, hint: '' };
      }
      return { facts, element };
    } catch {
      await (element ?? js)?.dispose().catch(() => undefined);
      throw new BrowserFailure('page_changed', 'browser.page_changed');
    }
  }

  async focus(): Promise<FocusFacts> {
    const { facts, element } = await this.#focused();
    await element?.dispose().catch(() => undefined);
    return facts;
  }

  async press(key: string, expected: FocusFacts, timeoutMs: number, at: PressAt): Promise<ActionEvents> {
    if (!isPressKey(key)) throw new BrowserFailure('blocked', 'browser.press_key');
    const { facts, element } = await this.#focused();
    try {
      // 判定したときと同じページ（URL と文書の代）でなければ、焦点が同じでも押さない（通り方も許しも、判定したページのものなので）。
      // 焦点を読んだあとに見る（読むあいだに移ったものも拾う）
      if (this.page.url() !== at.url || this.#document !== at.documentId) throw new BrowserFailure('page_changed', 'browser.page_changed');
      // 判定したときと同じ焦点でなければ押さない。枠の中・閉じた shadow DOM の部品は、同じでも押さない
      if (facts.where === 'frame' || !sameFocus(facts, expected)) throw new BrowserFailure('page_changed', 'browser.page_changed');
      this.#events = { dialogs: 0, downloads: 0, fileChoosers: 0, blocked: 0 };
      this.refusal = undefined;
      this.refusedHost = undefined;
      const after = Math.min(timeoutMs, ACT_AFTER_CHECK_MS);
      await this.#step(after, async () => {
        if (facts.where === 'element' && element !== null) await element.press(key, { timeout: after });
        else await this.page.keyboard.press(key);
      });
    } finally {
      await element?.dispose().catch(() => undefined);
    }
    return this.#settled();
  }

  permitSubmits(permit: SubmitPermit | undefined): void { this.permit = permit; }
  // 送信の守りが、このページ（とその枠）の要求を断った
  noteBlocked(): void { this.#events.blocked++; }
  screenshot(): Promise<Buffer> { return this.page.screenshot({ type: 'png', fullPage: false }); }
  lastRefusal(): RouteRefusal | undefined { return this.refusal; }
  lastRefusalHost(): string | undefined { return this.refusedHost; }
  approveHost(host: string | undefined): void { this.approvedHost = host; }
  frameUrls(): string[] { return this.page.frames().filter(frame => frame !== this.page.mainFrame()).map(frame => frame.url()); }
  setViewport(size: ViewportSize): Promise<void> { return this.page.setViewportSize({ width: size.width, height: size.height }); }
  onClose(cb: () => void): void { this.page.on('close', cb); }
  isClosed(): boolean { return this.page.isClosed(); }
  async close(): Promise<void> { await this.page.close({ runBeforeUnload: false }); }
}

// 試験のために export（本物の BrowserContext の代わりに偽物を渡して、窓の見分けを試す）
export class PlaywrightBrowser implements BrowserHandle {
  readonly #context: BrowserContext;
  readonly #wrappers = new WeakMap<Page, PlaywrightPage>();
  readonly #own = new WeakSet<Page>();
  #onPage: ((page: PageHandle) => void) | undefined;
  // newPage の最中（数えるのは、同時に呼ばれても崩れないため）。そのあいだに届いた opener の無い窓は、戻りを待ってから見分ける
  #creating = 0;
  readonly #undecided = new Set<Page>();

  readonly #sites: () => readonly string[];
  // 許されたループバックの URL か（作業用の文脈で許しがあるときだけ）。持ち主のプロファイル・許しの無い文脈は、ループバックを全部断る
  readonly #loopback: (url: string) => boolean;
  // 送信の守り（D-8）。undefined なら働かない（ログイン用の窓）
  readonly #sendGuard: SendGuard | undefined;
  // web_fetch の決まり（遷移のたびに読む）。undefined なら働かない（ログイン用の窓）
  readonly #webRules: (() => WebRules) | undefined;

  constructor(context: BrowserContext, sites: () => readonly string[] = () => [], loopback?: ((url: string) => boolean) | undefined, sendGuard?: SendGuard | undefined, webRules?: (() => WebRules) | undefined) {
    this.#context = context; this.#sites = sites; this.#loopback = loopback ?? (() => false); this.#sendGuard = sendGuard; this.#webRules = webRules;
  }

  wrap(page: Page): PlaywrightPage {
    let wrapper = this.#wrappers.get(page);
    if (!wrapper) { wrapper = new PlaywrightPage(page); this.#wrappers.set(page, wrapper); }
    return wrapper;
  }

  async install(): Promise<void> {
    await this.#context.route('**/*', route => this.#intercept(route));
    this.#context.on('page', page => { void this.#classify(page); });
  }

  // 新しい窓の見分け: opener（開いた元のページ）を持つものは、ページが開いた popup。
  // opener の無いものは、自分の newPage の窓か、noopener で開かれた窓。newPage の外で届いたものと、newPage の戻りで自分の窓と分かった以外は popup
  async #classify(page: Page): Promise<void> {
    let opener: Page | null;
    // opener が読めない（窓がもう閉じた・接続が切れた等）ときは、安全側に倒して「opener の無い窓」として扱う。
    // 自分の newPage の窓でなければ popup になる（黙って自分のタブ扱いにはしない）
    try { opener = await page.opener(); } catch { opener = null; }
    if (opener === null && this.#own.has(page)) return;
    if (opener === null && this.#creating > 0) { this.#undecided.add(page); return; }
    this.#onPage?.(this.wrap(page));
  }

  // 副の守り。判定できないものは断る（本体は中継）
  async #intercept(route: Route): Promise<void> {
    try {
      const request = route.request();
      const frame = request.frame();
      const owner = this.#wrappers.get(frame.page());
      const verdict = routeVerdict({ url: request.url(), navigation: request.isNavigationRequest(), mainFrame: frame.parentFrame() === null, pageUrl: frame.page().url() || undefined, allowed: this.#loopback });
      const mainNavigation = request.isNavigationRequest() && frame.parentFrame() === null;
      let final: RouteVerdict = verdict;
      if (final.allow && isLoopbackUrl(request.url())) final = await this.#loopbackVerdict(request, frame, mainNavigation ? owner : undefined);
      if (final.allow && request.isNavigationRequest() && this.#webRules !== undefined) final = webRuleVerdict({ url: request.url(), mainFrame: mainNavigation, entryUrl: mainNavigation ? owner?.entry : undefined, approvedHost: mainNavigation ? owner?.approvedHost : undefined, rules: this.#webRules() });
      if (final.allow && mainNavigation) final = await this.#listedVerdict(request, frame.page(), owner);
      if (final.allow && this.#sendGuard !== undefined) {
        final = navigationMethodVerdict({ method: request.method(), navigation: request.isNavigationRequest(), url: request.url(), permit: owner?.permit, guard: this.#sendGuard, allowed: this.#loopback });
        if (!final.allow) owner?.noteBlocked();
      }
      if (final.allow) { await route.continue(); return; }
      if (owner && mainNavigation) {
        owner.refusal = final.reason;
        try { owner.refusedHost = new URL(request.url()).hostname; } catch { owner.refusedHost = undefined; }
      }
      await route.abort('blockedbyclient');
    } catch {
      await route.abort('blockedbyclient').catch(() => undefined);
    }
  }

  // ループバックへの要求の出どころを確かめる（副の守り。判定は route.ts の loopbackVerdict）
  async #loopbackVerdict(request: Request, frame: Frame, owner: PlaywrightPage | undefined): Promise<RouteVerdict> {
    const navigation = request.isNavigationRequest();
    const redirectedFrom = navigation ? request.redirectedFrom()?.url() : undefined;
    const source = redirectedFrom === undefined ? await frameSource(frame) : undefined;
    return loopbackVerdict({ url: request.url(), navigation, frameUrl: source, redirectedFrom, sourceUrl: source, entryUrl: owner?.entry, allowed: this.#loopback });
  }

  // 一覧のサイトへの、確かめを出せない遷移（リダイレクト・一覧外のページからの移動）を断る。判定は route.ts の listedNavigationVerdict
  async #listedVerdict(request: Request, page: Page, owner: PlaywrightPage | undefined): Promise<RouteVerdict> {
    const sites = this.#sites();
    if (sites.length === 0) return { allow: true };
    const redirectedFrom = request.redirectedFrom()?.url();
    let sourceUrl: string | undefined;
    if (redirectedFrom === undefined) {
      sourceUrl = page.url();
      // 開いたばかりの窓（まだ空）は、開いた元のページを遷移元とする
      if (sourceUrl === '' || sourceUrl === 'about:blank') sourceUrl = (await page.opener().catch(() => null))?.url();
    }
    return listedNavigationVerdict({ url: request.url(), redirectedFrom, sourceUrl, entryUrl: owner?.entry, sites });
  }

  async newPage(): Promise<PageHandle> {
    this.#creating += 1;
    try {
      const page = await this.#context.newPage();
      this.#own.add(page);
      this.#undecided.delete(page);
      return this.wrap(page);
    } finally {
      this.#creating -= 1;
      if (this.#creating === 0) {
        // 自分の窓でなかったもの（noopener の popup など）は、popup として知らせる
        const rest = [...this.#undecided];
        this.#undecided.clear();
        for (const page of rest) this.#onPage?.(this.wrap(page));
      }
    }
  }

  pages(): PageHandle[] { return this.#context.pages().map(page => this.wrap(page)); }
  onPage(cb: (page: PageHandle) => void): void { this.#onPage = cb; }
  onDisconnected(cb: () => void): void { this.#context.on('close', cb); }

  async close(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_TIMEOUT_MS); timer.unref(); });
    try { await Promise.race([this.#context.close(), limit]); } finally { if (timer) clearTimeout(timer); }
  }
}

// 起動を試す channel の順。自動は Chrome だけ（Edge は試さない）。executablePath があればそれを使う（channel は付けない）
export function launchAttempts(options: Pick<LaunchOptions, 'channel' | 'executablePath'>): Array<LaunchOptions['channel']> {
  return options.channel || options.executablePath ? [options.channel] : ['chrome'];
}

export class PlaywrightDriver implements BrowserDriver {
  async launch(options: LaunchOptions): Promise<BrowserHandle> {
    // 設定の検証をすり抜けても、Edge の実行ファイルは起動しない（プロファイルの準備・playwright の読み込みより前に断る）
    if (options.executablePath && isEdgeExecutable(options.executablePath)) throw new BrowserFailure('no_browser', 'browser.edge_refused');
    let chromium: typeof import('playwright-core').chromium;
    try { ({ chromium } = await import('playwright-core')); } catch { throw new BrowserFailure('launch_failed', 'browser.launch_failed'); }
    seedPreferences(options.profileDir);
    const attempts = launchAttempts(options);
    let failure: BrowserFailure | undefined;
    for (const channel of attempts) {
      try {
        const context = await chromium.launchPersistentContext(options.profileDir, playwrightOptions({ ...options, channel }));
        context.setDefaultTimeout(options.actionTimeoutMs);
        const browser = new PlaywrightBrowser(context, options.sites, undefined, options.sendGuard, options.webRules);
        try { await browser.install(); } catch (e) { await context.close().catch(() => undefined); throw e; }
        return browser;
      } catch (e) {
        failure = e instanceof BrowserFailure ? e : classifyLaunchError(e);
        if (failure.code !== 'no_browser') break;
      }
    }
    throw failure ?? new BrowserFailure('launch_failed', 'browser.launch_failed');
  }

  // 作業用のブラウザ: プロファイルを残さない chromium.launch。起動の引数・子の環境・Edge を断る・channel の試し方は持ち主のものと同じ。
  // 起動のときは土台の中継（文脈の外の通信もそのまま外へ出さない）。会話ごとの文脈は newContext で、その文脈だけの中継を付ける
  async launchWork(options: WorkLaunchOptions): Promise<WorkBrowserHandle> {
    if (options.executablePath && isEdgeExecutable(options.executablePath)) throw new BrowserFailure('no_browser', 'browser.edge_refused');
    let chromium: typeof import('playwright-core').chromium;
    try { ({ chromium } = await import('playwright-core')); } catch { throw new BrowserFailure('launch_failed', 'browser.launch_failed'); }
    let failure: BrowserFailure | undefined;
    for (const channel of launchAttempts(options)) {
      try {
        return new PlaywrightWorkBrowser(await chromium.launch(browserLaunchOptions({ ...options, channel })));
      } catch (e) {
        failure = e instanceof BrowserFailure ? e : classifyLaunchError(e);
        if (failure.code !== 'no_browser') break;
      }
    }
    throw failure ?? new BrowserFailure('launch_failed', 'browser.launch_failed');
  }
}

class PlaywrightWorkBrowser implements WorkBrowserHandle {
  readonly #browser: Browser;
  constructor(browser: Browser) { this.#browser = browser; }

  async newContext(options: WorkContextOptions): Promise<BrowserHandle> {
    const context = await this.#browser.newContext(workContextOptions(options));
    try {
      context.setDefaultTimeout(options.actionTimeoutMs);
      const handle = new PlaywrightBrowser(context, options.sites, options.loopback, options.sendGuard, options.webRules);
      await handle.install();
      return handle;
    } catch (e) {
      await context.close().catch(() => undefined);
      throw e;
    }
  }

  onDisconnected(cb: () => void): void { this.#browser.on('disconnected', cb); }

  async close(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_TIMEOUT_MS); timer.unref(); });
    try { await Promise.race([this.#browser.close(), limit]); } finally { if (timer) clearTimeout(timer); }
  }
}
