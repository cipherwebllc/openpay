// x402 facilitator の加盟店登録 + discovery の KV ストア (merchants / resources / settlements)。
// KV-only (Upstash・lib/kv)。OpenPay は他機能と同じく KV を単一データストアにする (RDB なし)。
//
// キー:
//   x402:resource:<id>            → JSON (1 resource)
//   x402:resource:urlclaim:<sha256> → active resource id (hidden も保持)
//   x402:resources:index          → list of resource id (discovery 列挙・公開中の掲載だけ)
//   x402:resources:pending        → list of resource id (hidden の掲載・公開待ちとモデレーション・RESOURCES_PENDING のコメント)
//   x402:merchant:<wallet>:resources → list of resource id (owner の一覧)
//   x402:settlement:<id>          → JSON (1 settlement・会計用・400 日で消える)
//   x402:settlements:index        → list of settlement id (今は書かない・lib/x402/settlementRetention.ts が片づける)
//
// resource は公開カタログ (誰でも GET /api/discovery で列挙)。登録は SIWE 認証で owner=接続ウォレット。

import { isAddress, getAddress } from 'viem';
import { kvGet, kvSet, kvLpush, kvLrange, kvEval } from '@/lib/kv';
import { stripControlChars, truncateSafe } from '@/lib/sanitize';
import { normalizeHost } from '@/lib/net/privateHost';
import { caip2ForChainId } from './network';
import { x402FacilitatorConfig } from './facilitatorConfig';
import { OPENPAY_FIRST_PARTY_HOSTNAMES } from './firstParty';
import {
  hiddenUrlLedgerKey,
  legacyHiddenUrlLedgerKey,
  HIDDEN_URL_LEDGER_TTL_SEC,
  HIDDEN_URL_LEDGER_VALUE,
} from './hiddenUrlLedger';
import { isPrivateHost } from './moderation';
import { normalizeResourceUrl, resourceUrlClaimKey, URL_CLAIM_GUARD } from './resourceUrlClaim.mjs';
import { checkResourceUrlForm, RESOURCE_URL_MAX_LENGTH } from './resourceUrlForm';

// 公開中 (active で hidden でない) の掲載の id の LIST。公開の一覧 (listActiveResources) と /api/discovery が先頭 500 件を読む。
// hidden の掲載は入れない (監査 R2-H-01 の b): hidden で作る・hidden になる掲載は、record を保存する同じ CAS で RESOURCES_PENDING
// へ入れる。古い版が入れた hidden (切り戻しの間・この変更の前のデータ) は、再検証がその id を見た回に RESOURCES_PENDING へ移す
// (lib/x402/reverify.ts REVERIFY_LIST_MOVE)。公開するかを決めるのは今までどおり record の hidden (公開の一覧の filter)。
export const RESOURCES_INDEX = 'x402:resources:index';
// hidden (公開待ち = pendingFirstVerification・モデレーションの hidden) の掲載の id の LIST。公開の一覧はこれを読まない。
// 再検証 (lib/x402/reverify.ts) は末尾から 5 件ずつ先頭へ回して確かめ (REVERIFY_ROTATE_PENDING)、公開した回に index へ移す
// (一度も公開されたことのない掲載は index の先頭・戻った掲載は末尾)。長さに上限は無い (1 周は 5 件 / 1 時間)。
export const RESOURCES_PENDING = 'x402:resources:pending';
export const SETTLEMENTS_INDEX = 'x402:settlements:index';
export const MAX_RESOURCES_PER_MERCHANT = 100;
const LIST_FETCH_CAP = 500; // 列挙の安全上限 (index の暴走防止)。

export function resourceKey(id: string): string {
  return `x402:resource:${id}`;
}
export function merchantResourcesKey(wallet: string): string {
  return `x402:merchant:${wallet.toLowerCase()}:resources`;
}
/** 決済記録の保存期間。公開の約束 (messages の Privacy.section4「最後の記録から 400 日間保管」) に合わせる。 */
export const X402_SETTLEMENT_TTL_SEC = 400 * 24 * 60 * 60;

export function settlementKey(id: string): string {
  return `x402:settlement:${id}`;
}

export type X402Verification = {
  lastOkAt?: string;
  lastCheckedAt: string;
  failures: number;
  // 401/403/別 origin への redirect が連続した回数 (cloaking 検出・B8)。既存レコードには存在しない
  // ため **欠落 = 0** として読む (後方互換)。0 のときは書かない = 従来と同じ JSON 形を保つ。
  authFailures?: number;
  lastRunId: string;
  probedUrl: string;
};

// dual-rail (JPYC + USDC/Base) 出品の USDC 面。指定した resource だけが CDP リレー
// (/api/x402/relay/*) を使える。payTo は出品者の受取先 (OpenPay は USDC 側の手数料を取らない)。
export type X402ResourceUsdc = {
  payTo: string; // USDC (Base) 受取先 (checksum)
  priceUsd: string; // "0.005" 形式 (USD・$ なし・小数 6 桁まで)
  serviceName?: string; // CDP Bazaar の検索・カード表示名 (任意・≤60 字)
  arc?: boolean; // Arc (Circle Gateway) でも販売する出品者の同意。受取先は payTo を共用・EOA 必須
};

export type X402Resource = {
  id: string;
  merchant: string; // owner wallet (SIWE・checksum)
  url: string;
  description: string;
  priceJpyc: string; // human JPYC 整数 (表示価格・seller 受領額)
  category: string;
  title?: string;
  trigger?: string;
  docsUrl?: string;
  license?: string;
  payTo: string; // seller 受取先 (既定 = merchant)
  network: string; // CAIP-2 (facilitator の対象 chain)
  active: boolean;
  createdAt: number;
  updatedAt?: number;
  verification?: X402Verification;
  hidden?: boolean;
  // 新規登録の probe が判定不能 (unknown: 404・3xx・timeout・5xx 等) だった掲載の印。必ず hidden: true と一緒に
  // 付け、最初の再検証が OpenPay の 402 を確かめて hidden を解くときに一緒に消える (lib/x402/reverify.ts)。
  // 公開中の掲載の URL を替える編集 (PATCH) で、替えた先の OpenPay の 402 を確かめられなかったときにも付く
  // (新規登録と同じ扱い・下の CAS_UPDATE の ARGV[15]。周りのコメントの「新規掲載」はこの掲載も含む)。
  // 通常のモデレーションの hidden になったとき (台帳の継承・台帳済 URL への PATCH・再検証の違反の閾値) にも消え、
  // 以後は印のない hidden として従来どおり扱う = 印は「一度も検証されていないから隠しているだけ」の状態にだけ残る。
  // 既存の record には無い = 従来どおり (移行なし)。hidden を使う公開面はそのまま隠し、exact-ID の照会
  // (getPublicResource) だけはこの印の hidden を返す — 出品者のゲート (SDK / スニペット) は自分の掲載を
  // ID で引いて 402 を作るので、そこで 404 にすると 402 を返せず、再検証の ok に永久に届かない。
  pendingFirstVerification?: true;
  // 一度でも公開中 (active で hidden でない) だった掲載の印 (true だけを書く・消さない)。hidden から戻るとき、index のどこへ
  // 入れるかを決める: 印が無い公開待ち (一度も公開されていない) は index の先頭、印がある掲載は末尾 (隠す → 戻すで先頭へ
  // 割り込めない)。付けるのは V で作った回 (createResource)・V を hidden にする編集 (CAS_UPDATE)・再検証が V を見た回
  // (REVERIFY_MARK_EVER_PUBLIC)。既存の record には無い (移行なし・再検証が V を見た回に付く)。公開の射影
  // (discoveryItem.ts) には出ない。
  everPublic?: true;
  // この掲載が、照合の合う OpenPay の 402 を確かめて公開された (か、再検証が ok を見た) URL の文字列。今の url と同じときだけ
  // 「確かめ済み」で、hidden URL 台帳 (hiddenUrlLedger.ts) を書く・延ばすのは確かめ済みの掲載だけ。URL を替えると自然に
  // 不一致になるので、替える側で消さない。付けるのは公開で作った回 (createResource)・URL を替えて公開のままの編集 (CAS_UPDATE)・
  // 再検証 (REVERIFY_MARK_CONFIRMED_URL)。既存の record には無い (移行なし・再検証が付ける)。公開の射影には出ない。
  confirmedUrl?: string;
  usdc?: X402ResourceUsdc;
};

export type X402ResourceInput = {
  merchant: string;
  url: string;
  description: string;
  priceJpyc: string;
  category: string;
  title?: string;
  trigger?: string;
  docsUrl?: string;
  license?: string;
  payTo: string;
  usdc?: X402ResourceUsdc;
};

export type X402Settlement = {
  id: string;
  resourceId?: string;
  payer: string;
  payTo: string;
  amount: string; // atomic JPYC (merchantValue)
  fee: string; // atomic JPYC (feeValue)
  txHash: string;
  network: string;
  receiptSig?: string;
  createdAt: number;
};

const MAX_URL = RESOURCE_URL_MAX_LENGTH;
export const MAX_DESC = 280;
export const MAX_CATEGORY = 40;
export const MAX_RESOURCE_TITLE = 60;
export const MAX_RESOURCE_TRIGGER = 200;
export const MAX_RESOURCE_DOCS_URL = 512;
export const MAX_RESOURCE_LICENSE = 60;
export const MAX_USDC_SERVICE_NAME = 60;
export const MAX_PRICE_DIGITS = 9; // ≤ 999,999,999 JPYC (fat-finger 上限)
// USD 価格 ("0.005" 形式・$ なし)。整数部 ≤6 桁 (≤ $999,999)・小数 ≤6 桁 (USDC decimals)。
// vanillaGate.usdPriceToAtomic が受理する形の部分集合 (先頭 $ を許さない = 保存形を一意に)。
export const USDC_PRICE_RE = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,6})?$/;

export type ParseResourceResult =
  | { ok: true; input: X402ResourceInput }
  | { ok: false; reason: string };

// 既知の first-party host は scheme/port を問わず予約する (www・DNS 末尾 dot も含む)。
// 既存の単一リストを使い、alias 経由の登録/公開読取で攻撃者の payTo を公式に重ねる経路を断つ。
export function isOpenPayCanonicalOriginUrl(value: string): boolean {
  try {
    const host = normalizeHost(new URL(value).hostname.toLowerCase());
    return OPENPAY_FIRST_PARTY_HOSTNAMES.some(
      (reserved) => host === normalizeHost(reserved.toLowerCase()),
    );
  } catch {
    return false;
  }
}

// 登録リクエストの検証 (純・route から呼ぶ)。owner = SIWE セッションのウォレット (checksum)。
// payTo 未指定は owner を既定にする。reason は invalidReason にそのまま使う。
export function parseResourceInput(
  raw: unknown,
  owner: string,
  opts: { requireAttestation?: boolean } = {},
): ParseResourceResult {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, reason: 'invalid_body' };
  }
  const r = raw as Record<string, unknown>;
  // 出品の正当性表明: 登録者が当該リソースを提供・課金する正当な権利を有し、支払いゲート
  // (HTTP 402 等) を実装していることの表明。新規登録 (POST・requireAttestation) でのみ必須。
  if (opts.requireAttestation && r.attested !== true) {
    return { ok: false, reason: 'attestation_required' };
  }
  const url = typeof r.url === 'string' ? r.url.trim() : '';
  if (!/^https?:\/\//.test(url) || url.length > MAX_URL) {
    return { ok: false, reason: 'invalid_url' };
  }
  // authority 内の backslash は parser によって host の解釈が異なるため拒否する。
  // WHATWG では外部 host でも別の consumer には OpenPay 宛と見える偽装の波及を断つ。
  if (/^https?:\/\/[^/?#]*\\/.test(url)) {
    return { ok: false, reason: 'invalid_url' };
  }
  // SSRF ガード: private/loopback/link-local 宛は登録不可 (モデレーション probe 先を public host に
  // 限定する + そもそも公開 API ではない)。canonical OpenPay origin は運営生成の first-party
  // カタログだけに予約し、第三者の payTo / Docs を公式リソースへ重ねる経路を断つ。
  // URL パース不能も弾く。
  try {
    const parsedUrl = new URL(url);
    // claim key を導出できない曖昧な authority 表記を保存層の例外 (500) に波及させない。
    normalizeResourceUrl(url);
    if (isPrivateHost(parsedUrl.hostname) || isOpenPayCanonicalOriginUrl(url)) {
      return { ok: false, reason: 'invalid_url' };
    }
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  const description = typeof r.description === 'string' ? r.description.trim() : '';
  if (description.length < 1 || description.length > MAX_DESC) {
    return { ok: false, reason: 'invalid_description' };
  }
  const priceJpyc = typeof r.priceJpyc === 'string' ? r.priceJpyc.trim() : '';
  if (!/^[1-9][0-9]*$/.test(priceJpyc) || priceJpyc.length > MAX_PRICE_DIGITS) {
    return { ok: false, reason: 'invalid_price' };
  }
  const category = typeof r.category === 'string' ? r.category.trim() : '';
  if (category.length < 1 || category.length > MAX_CATEGORY) {
    return { ok: false, reason: 'invalid_category' };
  }
  let title: string | undefined;
  if (r.title !== undefined) {
    if (typeof r.title !== 'string') {
      return { ok: false, reason: 'invalid_title' };
    }
    const cleaned = stripControlChars(r.title).trim();
    if (cleaned.length > MAX_RESOURCE_TITLE) {
      return { ok: false, reason: 'invalid_title' };
    }
    if (cleaned.length > 0) title = cleaned;
  }
  let trigger: string | undefined;
  if (r.trigger !== undefined) {
    if (typeof r.trigger !== 'string') {
      return { ok: false, reason: 'invalid_trigger' };
    }
    const cleaned = stripControlChars(r.trigger).trim();
    if (cleaned.length > MAX_RESOURCE_TRIGGER) {
      return { ok: false, reason: 'invalid_trigger' };
    }
    if (cleaned.length > 0) trigger = cleaned;
  }
  let docsUrl: string | undefined;
  if (r.docsUrl !== undefined && r.docsUrl !== '') {
    if (typeof r.docsUrl !== 'string') {
      return { ok: false, reason: 'invalid_docs_url' };
    }
    const cleaned = stripControlChars(r.docsUrl);
    if (
      cleaned.length === 0 ||
      cleaned.length > MAX_RESOURCE_DOCS_URL ||
      !URL.canParse(cleaned) ||
      new URL(cleaned).protocol !== 'https:'
    ) {
      return { ok: false, reason: 'invalid_docs_url' };
    }
    docsUrl = cleaned;
  }
  let license: string | undefined;
  if (r.license !== undefined && r.license !== '') {
    if (typeof r.license !== 'string') {
      return { ok: false, reason: 'invalid_license' };
    }
    const cleaned = stripControlChars(r.license);
    if (cleaned.length > 0) {
      license = truncateSafe(cleaned, MAX_RESOURCE_LICENSE);
    }
  }
  let payTo = getAddress(owner);
  if (r.payTo !== undefined && r.payTo !== '') {
    if (!isAddress(r.payTo as string)) {
      return { ok: false, reason: 'invalid_pay_to' };
    }
    payTo = getAddress(r.payTo as string);
  }
  // dual-rail (USDC/Base) 面 (任意)。未指定 = JPYC のみ (これまで通り)。指定時は 3 項目を検証:
  // priceUsd は保存形を一意にする ($ なし・"0" 単独は不可 = 0 額 settle を作らない)。
  // payTo 未指定は JPYC 側の payTo (= 出品者) を既定にする。
  let usdc: X402ResourceUsdc | undefined;
  if (r.usdc !== undefined && r.usdc !== null && r.usdc !== '') {
    if (typeof r.usdc !== 'object' || Array.isArray(r.usdc)) {
      return { ok: false, reason: 'invalid_usdc' };
    }
    const u = r.usdc as Record<string, unknown>;
    const priceUsd = typeof u.priceUsd === 'string' ? u.priceUsd.trim() : '';
    if (!USDC_PRICE_RE.test(priceUsd) || !/[1-9]/.test(priceUsd)) {
      return { ok: false, reason: 'invalid_usdc_price' };
    }
    let usdcPayTo = payTo;
    if (u.payTo !== undefined && u.payTo !== '') {
      if (!isAddress(u.payTo as string)) {
        return { ok: false, reason: 'invalid_usdc_pay_to' };
      }
      usdcPayTo = getAddress(u.payTo as string);
    }
    let serviceName: string | undefined;
    if (u.serviceName !== undefined && u.serviceName !== '') {
      if (typeof u.serviceName !== 'string') {
        return { ok: false, reason: 'invalid_usdc_service_name' };
      }
      const cleaned = stripControlChars(u.serviceName).trim();
      if (cleaned.length < 1 || cleaned.length > MAX_USDC_SERVICE_NAME) {
        return { ok: false, reason: 'invalid_usdc_service_name' };
      }
      serviceName = cleaned;
    }
    // Arc 同意: true のときだけ項目を付ける (undefined/false は付けない = 既存の保存形と byte 一致)。
    if (u.arc !== undefined && u.arc !== false && u.arc !== true) {
      return { ok: false, reason: 'invalid_usdc_arc' };
    }
    usdc = {
      payTo: usdcPayTo,
      priceUsd,
      ...(serviceName ? { serviceName } : {}),
      ...(u.arc === true ? { arc: true } : {}),
    };
  }
  return {
    ok: true,
    input: {
      merchant: getAddress(owner),
      url,
      description,
      priceJpyc,
      category,
      title,
      trigger,
      docsUrl,
      license,
      payTo,
      usdc,
    },
  };
}

function safeParse<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// cap 判定 + 保存 + 両 index 登録を 1 script で原子化する。LLEN(merchant index) >= cap なら -2
// (作成しない = 並列 POST が cap を擦り抜けるレースを塞ぐ)。それ以外は LPUSH(discovery index か公開待ちの LIST) +
// SET(resource) + SET(claim) + LPUSH(merchant index) を実行。戻り: 1=作成 / -2=cap 超過。
// ⚠️ 書く順: 失敗しうる命令 (key の型が壊れていると WRONGTYPE) を先に置く。Redis の script は途中で止まっても
// 書いた分を戻さないので、LIST への LPUSH を record と claim の前に置き、LIST の型が壊れている回は何も書かずに
// storage で返す (record と claim だけ残り、どちらの LIST にも持ち主の一覧にも無い掲載が URL を塞ぐのを断つ)。
// merchant index の型は先頭の LLEN が確かめ、SET は型で失敗しない。
// N-5: KEYS[4] = hidden URL 台帳。台帳に載っている URL は hidden 済 (ARGV[4]) の JSON で作成し、
// 「DELETE → 同一 URL で再登録」でモデレーション状態を洗い流す経路を塞ぐ。判定と保存を同じ
// script に閉じるので、削除と再登録を並走させても台帳を跨げない。戻り: 1=作成 / 3=hidden 継承で
// 作成 / -2=cap 超過 / -5=URL 使用中 / -6=claim 先破損 (storage)。KEYS[5] は URL claim、
// KEYS[6] は移行中の旧 full-URL 台帳 (読取のみ・TTL を延長しない)。
// 入れる LIST (監査 R2-H-01 の b): 公開中で作る掲載は discovery index (KEYS[2])、hidden で作る掲載 (ARGV[5]='1' = 公開待ち・
// 台帳の継承 = code 3) は公開待ちの LIST (KEYS[7])。どちらも先頭へ。新しい id なので、すでに入っているかは見ない。
export const CAS_CREATE =
  URL_CLAIM_GUARD +
  'local cap=tonumber(ARGV[3]); ' +
  "if redis.call('LLEN',KEYS[3])>=cap then return -2 end; " +
  'local claim=claimAvailable(KEYS[5],ARGV[2]); if claim~=1 then return claim end; ' +
  "local doc=ARGV[1]; local code=1; local list=KEYS[2]; if ARGV[5]=='1' then list=KEYS[7] end; " +
  "if redis.call('EXISTS',KEYS[4])==1 or redis.call('EXISTS',KEYS[6])==1 then doc=ARGV[4]; code=3; list=KEYS[7] end; " +
  "redis.call('LPUSH',list,ARGV[2]); " +
  "redis.call('SET',KEYS[1],doc); " +
  "redis.call('SET',KEYS[5],ARGV[2]); " +
  "redis.call('LPUSH',KEYS[3],ARGV[2]); return code";

export type CreateResourceResult =
  | { ok: true; resource: X402Resource }
  | { ok: false; reason: 'invalid_url' | 'too_many' | 'url_taken' | 'storage' };

// resource を作成して KV に保存する。id は採番 (uuid)。network は facilitator の対象 chain。
// cap 判定・保存・両 index 登録を CAS_CREATE で原子化する (cap race / orphan を防ぐ)。nowMs を引数化
// して testable に。parseResourceInput を経由しない内部呼び出しでも OpenPay origin の偽装 record を
// 永続化させない。戻り: invalid_url=予約 origin / too_many=登録上限 / storage=KV エラー / ok=作成。
// opts.pendingFirstVerification = 登録の probe が判定不能だった (hidden + 印で作り、最初の再検証の ok まで
// 公開の一覧に出さない)。台帳で hidden を継承するときは印を付けない (従来どおりの hidden・下の hiddenResource)。
export async function createResource(
  input: X402ResourceInput,
  id: string,
  nowMs: number,
  opts: { pendingFirstVerification?: boolean } = {},
): Promise<CreateResourceResult> {
  if (isOpenPayCanonicalOriginUrl(input.url)) {
    return { ok: false, reason: 'invalid_url' };
  }
  const base: X402Resource = {
    id,
    merchant: input.merchant,
    url: input.url,
    description: input.description,
    priceJpyc: input.priceJpyc,
    category: input.category,
    ...(input.title ? { title: input.title } : {}),
    ...(input.trigger ? { trigger: input.trigger } : {}),
    ...(input.docsUrl ? { docsUrl: input.docsUrl } : {}),
    ...(input.license ? { license: input.license } : {}),
    ...(input.usdc ? { usdc: input.usdc } : {}),
    payTo: input.payTo,
    network: caip2ForChainId(x402FacilitatorConfig.chainId),
    active: true,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  // 公開待ちで作るか (hidden + 印・公開待ちの LIST へ)。doc と CAS の ARGV[5] の両方をこの 1 つで決める (食い違わせない)。
  const isPending = opts.pendingFirstVerification === true;
  const resource: X402Resource = isPending
    ? { ...base, hidden: true, pendingFirstVerification: true }
    : { ...base, everPublic: true, confirmedUrl: input.url };
  // 台帳 (モデレーションで隠された URL) を継承する作成は印を付けない: 継承した hidden は本物のモデレーション状態で、
  // 印の例外 (ID の照会で返す・402 の照合の不一致を違反に数えない) を与えると、削除 → 再登録でその状態を洗い流せる。一度も公開されていないので
  // everPublic も confirmedUrl も付けない (台帳を延ばすのは、確かめ済みの掲載だけ)。
  const hiddenResource: X402Resource = { ...base, hidden: true };
  const cas = await kvEval<number>(
    CAS_CREATE,
    [
      resourceKey(id),
      RESOURCES_INDEX,
      merchantResourcesKey(input.merchant),
      hiddenUrlLedgerKey(input.url),
      resourceUrlClaimKey(input.url),
      legacyHiddenUrlLedgerKey(input.url),
      RESOURCES_PENDING,
    ],
    [
      JSON.stringify(resource),
      id,
      String(MAX_RESOURCES_PER_MERCHANT),
      JSON.stringify(hiddenResource),
      isPending ? '1' : '',
    ],
  );
  if (!cas.ok) return { ok: false, reason: 'storage' };
  if (cas.value === -5) return { ok: false, reason: 'url_taken' };
  if (cas.value === -2) return { ok: false, reason: 'too_many' };
  // 3 = 台帳に載っていた URL なので hidden を継承して作成した (公開カタログには出ない)。
  if (cas.value === 3) return { ok: true, resource: hiddenResource };
  if (cas.value !== 1) return { ok: false, reason: 'storage' };
  return { ok: true, resource };
}

/** KV に保存した掲載の record (resourceKey の値) を読む。未存在・壊れた値は null。 */
export function parseStoredResource(raw: string | null): X402Resource | null {
  return safeParse<X402Resource>(raw);
}

export async function getResource(id: string): Promise<X402Resource | null> {
  const r = await kvGet(resourceKey(id));
  if (!r.ok) return null;
  return parseStoredResource(r.value);
}

// 同時 KV GET 上限。公開カタログ (discovery) は最大 LIST_FETCH_CAP(500) 件を解決しうるため、
// 無制限 Promise.all で 500 並列を一度に発射すると Upstash のバースト制限に当たり getResource が
// 失敗 → null 除外でカタログ項目が無言で欠落しうる。バッチ単位で並列化して同時数を抑える。
const RESOLVE_CONCURRENCY = 25;

// index の id 群を chunk 並列で active resource に解決する。直列 N+1 を避けつつ同時数を
// RESOLVE_CONCURRENCY に制限する (Upstash バースト回避)。バッチは順次・バッチ内は並列なので index の
// 新しい順 (LPUSH) は維持。**1 件でも KV 取得失敗なら null** (outage を「空」と誤認させない・呼び元は
// 503)。malformed/欠落/inactive は黙ってスキップ (self-heal は別 op)。公開カタログ (listActiveResources)
// と owner 一覧 (listResourcesForMerchant) で共有する。
async function resolveActiveByIds(
  ids: string[],
  opts: { includeHidden: boolean; includePendingFirstVerification?: boolean },
): Promise<X402Resource[] | null> {
  const out: X402Resource[] = [];
  for (let i = 0; i < ids.length; i += RESOLVE_CONCURRENCY) {
    const batch = await Promise.all(
      ids.slice(i, i + RESOLVE_CONCURRENCY).map((id) => kvGet(resourceKey(id))),
    );
    for (const got of batch) {
      if (!got.ok) return null; // 取得失敗を「空」と誤認しない
      const res = safeParse<X402Resource>(got.value);
      if (
        res && res.active &&
        (opts.includeHidden || res.hidden !== true ||
          (opts.includePendingFirstVerification === true && res.pendingFirstVerification === true))
      ) {
        out.push(res);
      }
    }
  }
  return out;
}

// Exact-ID public reads bypass the bounded discovery index while preserving its visibility rules.
// 例外は最初の再検証を待つ新規掲載 (pendingFirstVerification) だけ: 出品者のゲートはこの照会で自分の accepts を
// 作るので、ここで隠すと 402 を返せず、再検証が ok を観測できない (一覧には出ない・ID を知る者しか引けない)。
export async function getPublicResource(id: string): Promise<
  { ok: true; resource: X402Resource | null } | { ok: false }
> {
  const resources = await resolveActiveByIds([id], {
    includeHidden: false,
    includePendingFirstVerification: true,
  });
  if (resources === null) return { ok: false };
  const resource = resources[0];
  return {
    ok: true,
    resource: resource && resource.id === id && !isOpenPayCanonicalOriginUrl(resource.url)
      ? resource : null,
  };
}

// owner の resource 一覧 (登録 UI 用)。active のみ — deactivate (soft-delete) 済は owner 画面からも
// 隠す (データは KV に残す: settlement が resourceId を参照・監査)。index には id が残るが filter で除外。
// **KV エラー (index 読取 or 各 record 取得) は null** を返し「空」と区別する (handleStore と同流儀)。
// outage 中に owner へ「登録ゼロ」と誤表示して重複登録や削除誤認を招かないため。呼出側 (GET) は null で 503。
export async function listResourcesForMerchant(
  wallet: string,
): Promise<X402Resource[] | null> {
  const r = await kvLrange(merchantResourcesKey(wallet), 0, LIST_FETCH_CAP - 1);
  if (!r.ok) return null;
  return resolveActiveByIds(r.value, { includeHidden: true });
}

// owner の登録総数 (active + soft-deleted)。登録上限 (濫用ガード) 判定用。index は deactivate でも
// 縮めないので「これまで作成した総数」になり、create→delete の反復で KV を無制限に増やさせない。
// **KV エラーは null** を返し「0 件」と誤認させない (上限 bypass を防ぐ・handleStore と同流儀)。
export async function countMerchantResources(wallet: string): Promise<number | null> {
  const r = await kvLrange(merchantResourcesKey(wallet), 0, LIST_FETCH_CAP - 1);
  if (!r.ok) return null;
  return r.value.length;
}

// owner 認可つき CAS の共通前段: 取得 → decode → 形検査 → owner 一致確認。一致時は decoded table を
// ローカル o に残し、続く本処理 (更新 / 無効化) が o を書き換える。途中脱出の戻り値は両 CAS で共通:
// -1=未存在 / -2=malformed / 0=owner 不一致。
export const CAS_OWNER_GUARD =
  "local c=redis.call('GET',KEYS[1]); if not c then return -1 end; " +
  'local ok,o=pcall(cjson.decode,c); if not ok then return -2 end; ' +
  "if type(o)~='table' or type(o.merchant)~='string' then return -2 end; " +
  'if string.lower(o.merchant)~=string.lower(ARGV[1]) then return 0 end; ';

// owner 一致時のみ編集可能フィールド (url/description/priceJpyc/category/title/trigger/docsUrl/license/payTo/usdc) を更新する CAS。
// read→write を atomic にし (handleStore と同流儀)、特に soft-delete (active:false) との競合で
// 削除済 resource を復活させない — active/id/merchant/network/createdAt は Lua が現値を保持する。
// soft-delete 済 (active:false) は編集不可 (-3) = 保持した監査データ (settlement が参照する当時の
// payTo/価格) を後から書き換えさせない。
// ⚠️ URL 変更時にリセットするのは **verification (連続失敗カウンタ) だけ**で、`hidden` は残す。
// hidden は cron 再検証 (lib/x402/reverify.ts) が付けたモデレーション状態であり、owner が別 URL へ
// PATCH → 元 URL へ PATCH し直すだけで解除できると自動 hidden が無意味になる (B6)。復帰は
// 「再検証が ok_402_openpay を観測する」正規経路のみ (reverify の CAS が hidden=false に倒す)。
// ARGV[15]='1' (替えた先の URL で、登録と同じ照合つきの OpenPay の 402 を確かめていない) の URL 変更は、公開中の掲載を
// 新規登録の判定不能と同じ hidden + pendingFirstVerification にする (B3-3: 検証済みで公開中の掲載が、確かめていない URL を
// 公開のまま指す経路を断つ)。URL が変わらない編集では何もしない。印を付けるのは公開中の掲載だけ:
//   - すでに hidden の掲載 (モデレーション・台帳の継承) には付けない。付けると、隠された掲載が URL を替えるだけで印の例外
//     (ID の照会で返す・違反に数えない) を得て、モデレーション状態を洗い流せる。
//   - 台帳済 URL への変更は従来どおり台帳が勝つ (印なしの hidden)。
//   - すでに印つきの hidden (公開待ち) はそのまま (印も hidden も残る)。
// この CAS で公開中の掲載を hidden にした回 (確かめていない URL への変更 = 公開待ち・台帳済 URL への変更 = モデレーションの
// hidden) は、掲載を discovery index (KEYS[6]) から公開待ちの LIST (KEYS[7]) へ移す (監査 R2-H-01 の b: index は公開中だけ)。
// 再検証は公開待ちの LIST を末尾から回すので、index のどこにいた掲載でも再検証が届く (PR #1081 の Codex P2 の窓の問題が無い)。
// 移すときは「公開待ちの LIST に無ければ先頭へ入れる → index から消す」の順 (途中で止まっても、どちらかの LIST に残る)。
// 印 everPublic を付ける (一度公開された掲載なので、戻るときは index の末尾)。すでに hidden の掲載の編集は LIST を動かさない。
// 動かすのは掲載の record を保存した後 (保存の前に失敗しても LIST だけが動かない)。
// KEYS[2/3]=新/旧 claim、KEYS[4/5]=変更先の新/旧 hidden 台帳、KEYS[6]=discovery index、KEYS[7]=公開待ちの LIST、
// ARGV[13/14]=読取時 URL/id。
// 戻り: JSON=成功 / -1=未存在 / -2=malformed / -3=削除済 / -4=URL 競合 / -5=URL 使用中
// / -6=claim 先破損 / 0=owner 不一致。URL 競合時は無変更で storage (503・再試行可能)。
export const CAS_UPDATE =
  CAS_OWNER_GUARD +
  'if o.active==false then return -3 end; ' +
  // JS で求めた旧 claim key が現在の URL に対応することを CAS 内で確認する。
  // 並走 PATCH/DELETE の古い読取が別 URL の claim を解放する波及を断つ。
  'if o.url~=ARGV[13] then return -4 end; ' +
  URL_CLAIM_GUARD +
  // 同じ正規化 URL の編集では claim に触れない。旧重複データの最初の編集者を
  // 勝者として固定し、他の所有者の価格・説明編集まで拒否する波及を防ぐ。
  'if KEYS[2]~=KEYS[3] then local claim=claimAvailable(KEYS[2],ARGV[14]); if claim~=1 then return claim end; end; ' +
  // clean な掲載から台帳済 URL に PATCH するだけで hidden を洗い流し、公開に戻す経路を断つ。
  // URL 変更時だけ継承し、同じ URL の価格/説明編集で再検証済の掲載を hidden に戻さない。
  // 継承した hidden はモデレーション状態なので、最初の再検証を待つ印 (pendingFirstVerification) は外す
  // (印の例外 = ID の照会で返す・402 の照合の不一致を違反に数えない、をモデレーション済みの URL に持ち込まない)。
  'local wasVisible=(o.hidden~=true); if o.url~=ARGV[2] then o.verification=nil; ' +
  "if redis.call('EXISTS',KEYS[4])==1 or redis.call('EXISTS',KEYS[5])==1 then o.hidden=true; o.pendingFirstVerification=nil " +
  // ⚠️ この連結の中でテンプレートリテラルを使わない (lib/x402/reverify.ts REVERIFY_COUNTER_TRANSITION の注意)。
  "elseif ARGV[15]=='1' and o.hidden~=true then o.hidden=true; o.pendingFirstVerification=true end; end; " +
  'local toPending=(wasVisible and o.hidden==true); if toPending then o.everPublic=true end; ' +
  // URL を替えて公開のまま = 呼び元が替えた先の 402 を確かめた。hidden なら触らない (前の URL の値なので不一致になる)。
  'if o.url~=ARGV[2] and o.hidden~=true then o.confirmedUrl=ARGV[2] end; ' +
  'o.url=ARGV[2]; o.description=ARGV[3]; o.priceJpyc=ARGV[4]; o.category=ARGV[5]; o.payTo=ARGV[6]; ' +
  "if ARGV[7]=='' then o.docsUrl=nil else o.docsUrl=ARGV[7] end; " +
  "if ARGV[8]=='' then o.license=nil else o.license=ARGV[8] end; " +
  // usdc (dual-rail 面) は検証済み input を JSON で受け取り丸ごと置換 (空 = 面を外す)。
  "if ARGV[10]=='' then o.usdc=nil else o.usdc=cjson.decode(ARGV[10]) end; " +
  "if ARGV[11]=='' then o.title=nil else o.title=ARGV[11] end; " +
  "if ARGV[12]=='' then o.trigger=nil else o.trigger=ARGV[12] end; " +
  'o.updatedAt=tonumber(ARGV[9]); ' +
  'local updated=cjson.encode(o); ' +
  // 公開待ちの LIST を record の SET より前に読む (CAS_CREATE と同じ「失敗しうる命令を先に」)。LIST の型が壊れている回は
  // 何も書かずに storage で返す (先に record を hidden で保存して止まると、編集をやり直しても toPending が立たず、
  // index の窓の外にいる掲載は公開待ちの LIST へ入らない)。
  "local inPending=false; if toPending then inPending=redis.call('LPOS',KEYS[7],ARGV[14]) end; " +
  "redis.call('SET',KEYS[1],updated); " +
  "if toPending then if not inPending then redis.call('LPUSH',KEYS[7],ARGV[14]) end; " +
  "redis.call('LREM',KEYS[6],0,ARGV[14]) end; " +
  "if KEYS[2]~=KEYS[3] then redis.call('SET',KEYS[2],ARGV[14]); " +
  "if KEYS[3]~='' and redis.call('GET',KEYS[3])==ARGV[14] then redis.call('DEL',KEYS[3]) end; end; " +
  'return updated';

// owner 一致時のみ soft-delete (active:false) する CAS。既に無効なら 2 (冪等)。
// discovery index は active 一覧用なので LREM で掃除する。merchant index は登録総数 cap 用に残す。
// 公開待ちの LIST (KEYS[5]・RESOURCES_PENDING) からも同じく消す (初回の削除でも、削除済みへの再 DELETE でも)。残すと、
// 削除済みの id が再検証の公開待ちの枠を使い続ける。
// KEYS[4]=claim、ARGV[5]=読取時 URL。戻り: 1=無効化 / 2=既に無効 / -1=未存在
// / -2=malformed / -4=URL 競合 / 0=owner 不一致。
export const CAS_DEACTIVATE_BODY =
  "if KEYS[4]~='' and redis.call('GET',KEYS[4])==ARGV[2] then redis.call('DEL',KEYS[4]) end; " +
  "if o.active==false then redis.call('LREM',KEYS[2],0,ARGV[2]); redis.call('LREM',KEYS[5],0,ARGV[2]); return 2 end; " +
  "o.active=false; redis.call('SET',KEYS[1],cjson.encode(o)); " +
  "redis.call('LREM',KEYS[2],0,ARGV[2]); redis.call('LREM',KEYS[5],0,ARGV[2]); return 1";

// N-5: hidden 済の掲載を削除するときだけ URL 台帳 (KEYS[3]) に印を残す。owner が
// 「DELETE → 同一 URL で再登録」で hidden を消せないようにする (createResource が継承する)。
// hidden の判定は権威レコード (o.hidden) 側で行うので、呼び元の読取と競合しても誤って印を残さない。
// 台帳の規則: hidden かつ印 (pendingFirstVerification) なし、かつ今の URL が確かめ済み (confirmedUrl) のときだけ書く。印は「一度も検証されていないから隠して
// いるだけ」の状態にしか残らない — 台帳を継承した作成は印を付けず (createResource)、台帳済 URL への PATCH
// (CAS_UPDATE) と再検証の確定違反・締め出しの閾値 (reverify.ts) で印を外し、URL を替える編集の印 (CAS_UPDATE の
// ARGV[15]) は公開中の掲載にしか付けない。だから印つきの hidden には洗い流す
// モデレーション状態が無く、台帳を書くと新しい掲載を違反扱いにしてしまう (作り直した掲載が印のない hidden になり、
// ID の照会が 404 → 出品者のゲートが 402 を返せず、再検証の ok に届かない)。再登録はどのみち登録時の probe を通る。
// 削除済みへの再 DELETE では書かない (台帳は最初の削除で書いてある。繰り返しの DELETE で期限を延ばさない)。
export const CAS_DEACTIVATE_WITH_LEDGER =
  CAS_OWNER_GUARD +
  'if o.url~=ARGV[5] then return -4 end; ' +
  "if o.active~=false and o.hidden==true and o.pendingFirstVerification~=true and o.confirmedUrl==o.url then redis.call('SET',KEYS[3],ARGV[3],'EX',ARGV[4]) end; " +
  CAS_DEACTIVATE_BODY;

export type UpdateResourceResult =
  | { ok: true; resource: X402Resource }
  | { ok: false; reason: 'not_found' | 'forbidden' | 'url_taken' | 'storage' }
  // URL を替える編集で、替えた先の書き方が標準の形でない (resourceUrlForm.ts)。canonical = 入れ直せば通る形。
  | { ok: false; reason: 'url_not_canonical'; canonical?: string };

// editableBy(owner) = 読んだ時点で、owner が編集できる掲載か (merchant が同じ・削除済みでない)。権威は CAS で、これは
// CAS の前の検査 (URL の書き方) を、CAS が forbidden / not_found を返す掲載に先に当てないために使う。
async function readResourceClaim(id: string): Promise<
  | { ok: true; url: string; key: string | null; editableBy: (owner: string) => boolean }
  | { ok: false; reason: 'not_found' | 'storage' }
> {
  const got = await kvGet(resourceKey(id));
  if (!got.ok) return { ok: false, reason: 'storage' };
  if (got.value === null) return { ok: false, reason: 'not_found' };
  const resource = safeParse<X402Resource>(got.value);
  if (!resource || typeof resource.url !== 'string') return { ok: false, reason: 'storage' };
  const editableBy = (owner: string) =>
    resource.active !== false &&
    typeof resource.merchant === 'string' && resource.merchant.toLowerCase() === owner.toLowerCase();
  try {
    return { ok: true, url: resource.url, key: resourceUrlClaimKey(resource.url), editableBy };
  } catch {
    // 旧 parser が受理した URL に新 claim を導出できない場合、所有者の修正・削除まで
    // 永久に 503 にしない。存在し得ない旧 claim は操作せず、raw URL の CAS と認可は保つ。
    // WHATWG 等による代替 key は作らない (別 URL の claim を解放する波及を防ぐ)。
    return { ok: true, url: resource.url, key: null, editableBy };
  }
}

// owner 限定で編集可能フィールド (url/description/priceJpyc/category/title/trigger/docsUrl/license/payTo/usdc) を更新する。
// id/merchant/network/createdAt/active は不変。**merchant !== owner は forbidden** = 他人の掲載や
// payTo (送金先) を書き換えさせない (認可の要)。owner 確認と書込を CAS で原子化し、KV エラー/破損は
// not_found ではなく storage に倒す (outage を「未存在」と誤魔化さない)。input は検証済を渡す。
// opts.pendingIfUrlChanged = 呼び元が input.url で、登録と同じ照合つきの OpenPay の 402 を確かめていない。この更新で URL が
// 変わるなら、公開中の掲載を hidden + pendingFirstVerification にして、discovery index から公開待ちの LIST へ移す (URL が変わったかは
// CAS が権威の record で判定する・規則は CAS_UPDATE のコメント)。
export async function updateResource(
  id: string,
  owner: string,
  input: X402ResourceInput,
  nowMs = Date.now(),
  opts: { pendingIfUrlChanged?: boolean } = {},
): Promise<UpdateResourceResult> {
  const previous = await readResourceClaim(id);
  if (!previous.ok) return previous;
  // URL を替えるときだけ、替えた先の書き方を確かめる (今ある掲載の URL を変えない編集は、古い書き方のままでも通す)。
  // 「替えたか」は保存されている record の URL で決める (route の事前の読取が null でも、ここは通る)。
  // 他人の掲載と削除済みの掲載には当てない: その応答は今までどおり CAS が決める (forbidden / not_found)。merchant は
  // 変わらず、削除済みは戻らないので、ここを通らなかった編集が CAS で保存されることは無い。
  if (previous.url !== input.url && previous.editableBy(owner)) {
    const form = checkResourceUrlForm(input.url);
    if (!form.ok) return { ok: false, reason: 'url_not_canonical', ...(form.canonical ? { canonical: form.canonical } : {}) };
  }
  const cas = await kvEval<number | string>(CAS_UPDATE, [
    resourceKey(id), resourceUrlClaimKey(input.url), previous.key ?? '',
    hiddenUrlLedgerKey(input.url), legacyHiddenUrlLedgerKey(input.url), RESOURCES_INDEX, RESOURCES_PENDING,
  ], [
    getAddress(owner),
    input.url,
    input.description,
    input.priceJpyc,
    input.category,
    input.payTo,
    input.docsUrl ?? '',
    input.license ?? '',
    String(nowMs),
    input.usdc ? JSON.stringify(input.usdc) : '',
    input.title ?? '',
    input.trigger ?? '',
    previous.url,
    id,
    opts.pendingIfUrlChanged ? '1' : '',
  ]);
  if (!cas.ok) return { ok: false, reason: 'storage' };
  if (cas.value === -5) return { ok: false, reason: 'url_taken' };
  // -1=未存在 / -3=削除済 → どちらも「編集可能な resource は無い」= not_found。
  if (cas.value === -1 || cas.value === -3) return { ok: false, reason: 'not_found' };
  if (cas.value === 0) return { ok: false, reason: 'forbidden' };
  if (typeof cas.value !== 'string') return { ok: false, reason: 'storage' }; // -2 (破損 JSON) 等
  const updated = safeParse<X402Resource>(cas.value);
  if (!updated) return { ok: false, reason: 'storage' };
  // 成功の応答は Lua が更新した resource の JSON (対象 id・merchant・今回の url を持つ object) だけ。"1" 等の文字列も
  // JSON として parse できるので、形と対象 id を確かめずに返すと、未更新なのに { ok: true, resource: 1 } を返す偽成功になる。
  if (
    typeof updated !== 'object' || Array.isArray(updated) || updated.id !== id ||
    typeof updated.merchant !== 'string' || updated.url !== input.url
  ) {
    return { ok: false, reason: 'storage' };
  }
  return { ok: true, resource: updated };
}

export type DeactivateResourceResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'forbidden' | 'storage' };

// owner 限定で soft-delete (active:false)。公開カタログ + owner 一覧から消えるがデータは KV 保持
// (settlement の resourceId 参照・監査のため)。owner 確認と書込を CAS で原子化。既に無効なら冪等に ok。
export async function deactivateResource(
  id: string,
  owner: string,
): Promise<DeactivateResourceResult> {
  // SHA-256 は JS で計算し、Lua 内で URL が読取時から変わっていないことを確認する。
  const previous = await readResourceClaim(id);
  if (!previous.ok) return previous;
  const cas = await kvEval<number>(
    CAS_DEACTIVATE_WITH_LEDGER,
    [resourceKey(id), RESOURCES_INDEX, hiddenUrlLedgerKey(previous.url), previous.key ?? '', RESOURCES_PENDING],
    [
      getAddress(owner),
      id,
      HIDDEN_URL_LEDGER_VALUE,
      String(HIDDEN_URL_LEDGER_TTL_SEC),
      previous.url,
    ],
  );
  if (!cas.ok) return { ok: false, reason: 'storage' };
  if (cas.value === -1) return { ok: false, reason: 'not_found' };
  if (cas.value === -2 || cas.value === -4) return { ok: false, reason: 'storage' }; // 破損 / URL 競合
  if (cas.value === 0) return { ok: false, reason: 'forbidden' };
  // kvEval は Redis の値の形までしか確かめない。1 / 2 以外 (nil・文字列・配列等) を削除成功と読まない
  // (掲載が残っているのに削除済みと返す偽成功を断つ)。
  if (cas.value !== 1 && cas.value !== 2) return { ok: false, reason: 'storage' };
  return { ok: true }; // 1 (無効化) / 2 (既に無効・冪等)
}

// 公開カタログ (discovery)。active かつ hidden でないもののみ・新しい順 (最初の再検証を待つ新規掲載も hidden なので
// 出ない)。index には公開中の掲載だけを入れる (hidden は公開待ちの LIST・RESOURCES_INDEX のコメント) が、古い版が入れた hidden が
// 残っていることがあるので、record の hidden で絞る filter は残す (どの版・どの切り戻しでも hidden を公開しない)。**KV エラーは null**
// (呼び元 discovery は 503 を返し、空カタログと誤認・キャッシュさせない)。
export async function listActiveResources(): Promise<X402Resource[] | null> {
  const r = await kvLrange(RESOURCES_INDEX, 0, LIST_FETCH_CAP - 1);
  if (!r.ok) return null;
  return resolveActiveByIds(r.value, { includeHidden: false });
}

// settle 成功の settlement を記録 (会計用)。fail-quiet (money-path を壊さない・bool を返す)。
export async function recordSettlement(s: X402Settlement): Promise<boolean> {
  const set = await kvSet(settlementKey(s.id), JSON.stringify(s), { ttlSec: X402_SETTLEMENT_TTL_SEC });
  return set.ok;
}
