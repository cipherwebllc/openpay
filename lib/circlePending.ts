'use client';

// Circle Paymaster (USDC ガスレス) の **二重決済耐性 FSM + durable pending store**
// (Phase 1 計画 C1 最深)。
//
// なぜ専用 store が要るか:
//   merchant への USDC 転送は不可逆。bundler への送信 (broadcast) は RPC timeout /
//   5xx / 無応答でも「Pimlico は受理済・included しうる」= unknown 状態になりうる。
//   ここで auto-fallback したり新しい UserOp を組み直すと **二重決済**になる。
//   → broadcast の *前* に「送信意図 (submitting) + 完全な署名済 UserOp」を耐久化し、
//     復旧は (a) receipt 照会 か (b) *同一署名 op* の冪等 rebroadcast のみに限定する。
//
// なぜ best-effort の safeSet/resumeStore を流用しないか:
//   lib/storage.ts safeSet と lib/crossChain/resumeStore.ts は「書けなくても決済本体は
//   続行」(best-effort)。本 store は逆で **fail-closed** — 書込が確証できなければ送信を
//   中止する (記録なき broadcast = 復旧不能な二重決済リスク)。setItem が throw しない
//   private mode / quota silent-drop も read-back 検証で潰す。
//
// 永続層 = localStorage:
//   OpenPay は injected wallet (walletClient はブラウザ) の client-only アーキで、
//   サーバ署名は無い。よって pending store も client localStorage。localStorage 操作は
//   同期実行なので *同一タブ内* の read-modify-write はプリエンプトされず実質 atomic。
//   タブ跨ぎの真の CAS primitive は無いが、冪等キー (sender+callHash 込み) で同一決済は
//   同一レコードに収束し、submitting 到達後は「新規 op を作らない」不変条件で二重決済を
//   防ぐ (例外: 自分の最初の送信を bundler が検証で拒否し、markRejected で failed に閉じたとき)。
//   reload で paymentAttemptId が失われるケースは findRecoverable (sender+chainId
//   の二次 index スキャン) で submitting レコードを拾い receipt/rebroadcast で復旧する。
//
// FSM (横道 abandoned):
//   reserved → awaiting_signature → signed → submitting → confirmed
//                                                    └→ failed
//   submitting → failed は markRejected だけ (自分の最初の送信を bundler が検証で拒否したとき。署名済みの op は記録から消す)。
//   それ以外に failed へ遷移させる関数は無い。failed の記録の op の receipt が取れたとき (閉じたのに取り込まれた = 前提が
//   破れた) だけ、markConfirmed が confirmed に直す。
//   reserved/awaiting_signature/signed (= broadcast 前) は同一署名者が安全に abandon /
//   supersede 可能 (popup 拒否・タブ閉じ)。**submitting 到達後は abandon も新規 op 構築も
//   禁止** — recovery 経路のみ。例外は markRejected で failed に閉じた記録だけ: bundler がその op の hash を知らないと答えた
//   うえで閉じ、次の押下は新しい支払い (新しい key・署名から) になる (閉じる条件は lib/smartAccount/circleSend.ts の冒頭)。

import {
  encodeAbiParameters,
  getAddress,
  keccak256,
  type Address,
  type Hex,
} from 'viem';
import { PENDING_KEY_PREFIX } from './circlePendingPresence';
import { logger } from './logger';

export { PENDING_KEY_PREFIX };
const PENDING_SCHEMA_VERSION = 1 as const;

// sessionStorage に「進行中 attempt の attemptId」を紐付けるキー接頭辞。
// PENDING_KEY_PREFIX (localStorage の pending record) とは別 namespace・別 storage。
export const ATTEMPT_KEY_PREFIX = 'openpay.circle.attempt.';

export type PendingStatus =
  | 'reserved'
  | 'awaiting_signature'
  | 'signed'
  | 'submitting'
  | 'confirmed'
  | 'failed'
  | 'abandoned';

// broadcast 前 = 同一署名者が安全に abandon / 再署名 (supersede) 可能。
const PRE_SUBMIT_STATES: ReadonlySet<PendingStatus> = new Set<PendingStatus>([
  'reserved',
  'awaiting_signature',
  'signed',
]);

// それ以上遷移しない終端状態。
const TERMINAL_STATES: ReadonlySet<PendingStatus> = new Set<PendingStatus>([
  'confirmed',
  'failed',
  'abandoned',
]);

export function isPreSubmit(status: PendingStatus): boolean {
  return PRE_SUBMIT_STATES.has(status);
}

export function isTerminal(status: PendingStatus): boolean {
  return TERMINAL_STATES.has(status);
}

// 終端 record (confirmed/failed/abandoned) を localStorage に保持する期間。これを過ぎたら
// pruneTerminal が物理削除する。CONFIRMED_DEDUP_WINDOW_MS (90s) を十分上回る必要がある
// (confirmed を消す前に偶発二重決済の dedup 窓を確実に過ぎさせる)。
export const TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

// submitting のまま放置された孤児 record を物理削除するまでの期間。broadcast 直後に reload →
// 同一 callHash を二度と起動しないと、submitting record は gcStalePreSubmit (pre-submit のみ) にも
// pruneTerminal (terminal のみ) にも該当せず永久残留する (緩慢リーク)。基準は最後に bundler へ渡した時刻 (updatedAt)。
// 消した後の同じ内容の押下は、記録が無いので新しい支払いになる (nonce の照合もしない)。「7 日たった op はもう取り込まれない」
// という根拠は無い (op に期限は無い): 容量の回収のための線で、7 日より前に渡した op が未使用のまま残っていて、消した後に
// 取り込まれると、新しい支払いと両方成立しうる (circleSend.ts の冒頭の「古い submitting の記録」の残る限界)。
export const SUBMITTING_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** 別の key の submitting の記録を、EntryPoint の nonce を読まずに復旧してよい、最後に bundler へ渡した時刻 (updatedAt) からの
 * 経過の上限。取り込まれた op について、取り込まれた時刻からの経過の上限にも使う (circleSend.ts の冒頭の「古い submitting の記録」)。
 * **ちょうど 30 分は窓の内** (今までどおり復旧)。
 *
 * 30 分は user の裁定 (2026-11-12)。server の受注通知が「30 分以内の tx」を今回の注文の支払いとして受ける線
 * (app/api/order/notify) とそろえた値。窓ごとに失うもの:
 *   - 窓の内: 同じ内容 (同じ店・同じ額・同じウォレット・同じ chain) の **別の購入** を別のタブから押しても、前の支払いの結果が
 *     出る (署名なし)。成功を画面に出す前にタブが閉じた支払いの記録が残っている間だけ。
 *   - 窓の外: 前の支払いが成立していたのに、その成功をどの画面でも見ていない人が、同じ内容を **押し直す** と、新しい支払いに
 *     なる (2 本目)。
 * 短くすると後者 (知らずに払う 2 本目) が増え、長くすると前者 (偽の成功) が増える。 */
export const STALE_SUBMITTING_WINDOW_MS = 30 * 60 * 1000;

/** localStorage に保存する署名済 UserOp。呼出側 (circleSend) が
 * formatUserOperationRequest で RPC hex 形式に変換済の opaque blob を渡す
 * (bigint を含まず JSON 安全)。store は中身を解釈しない。 */
export type SerializedUserOp = Record<string, unknown>;

export type PendingRecord = {
  schemaVersion: typeof PENDING_SCHEMA_VERSION;
  /** 安定冪等キー (computeIdempotencyKey)。nonce/userOpHash 非依存。 */
  key: string;
  status: PendingStatus;
  chainId: number;
  /** 署名者 (lowercase 正規化済)。authorization binding に使う。 */
  sender: Address;
  /** 同じ支払いかを見分ける hash (computePaymentHash・見積もりが変わっても不変)。 */
  callHash: Hex;
  /** 決済試行 ID (1 回の「支払う」操作で固定・retry で不変)。 */
  paymentAttemptId: string;
  provider: 'circle';
  /** permit spender になる Circle paymaster (allowlist 由来)。 */
  paymaster: Address;
  createdAt: number;
  updatedAt: number;
  // signed 以降に確定 (broadcast 前に永続される)。
  signedUserOp?: SerializedUserOp;
  userOpHash?: Hex;
  /** permit の EIP-712 digest (監査での突合用・任意)。 */
  permitDigest?: Hex;
  // confirmed 時。
  txHash?: Hex;
  /** receipt の success (UserOp が revert せず実行されたか)。confirmed 時に永続。
   * resultFromConfirmed の receipt 再取得失敗時に success を捏造しないために使う。 */
  success?: boolean;
  // failed 時 (markRejected)。bundler の拒否の code と文を切り詰めたもの (監査用・画面には出さない)。
  errorMessage?: string;
};

// ---- errors ----------------------------------------------------------------

/** localStorage 自体が使えない (SSR / private mode で throw)。fail-closed で送信中止。 */
export class PendingStoreUnavailableError extends Error {
  constructor(detail: string) {
    super(`pending store 利用不可 (送信を中止): ${detail}`);
    this.name = 'PendingStoreUnavailableError';
  }
}

/** 書込が確証できない (setItem 後の read-back 不一致 = quota silent drop 等)。 */
export class PendingStoreWriteError extends Error {
  constructor(detail: string) {
    super(`pending record 書込失敗 (送信を中止): ${detail}`);
    this.name = 'PendingStoreWriteError';
  }
}

/** CAS 失敗: 期待した status から遷移できない (並行更新 / 不正遷移)。 */
export class PendingStateError extends Error {
  constructor(detail: string) {
    super(`pending FSM 遷移エラー: ${detail}`);
    this.name = 'PendingStateError';
  }
}

/** record の署名者と操作要求者が一致しない (authorization binding 違反)。 */
export class PendingAuthorizationError extends Error {
  constructor(detail: string) {
    super(`pending record authorization エラー: ${detail}`);
    this.name = 'PendingAuthorizationError';
  }
}

// ---- key derivation --------------------------------------------------------

function normalizeAddress(addr: Address): Address {
  return getAddress(addr).toLowerCase() as Address;
}

/** merchant transfer calls *のみ* の hash。permitAmount / nonce を含めない。ガス代がお客様の負担なら、送金の額が見積もりに
 * 依存しないので、quote 再生成で値が変わらない (お店の負担のときは変わる → 下の computePaymentHash)。 */
export function computeCallHash(
  calls: ReadonlyArray<{ to: Address; data: Hex; value?: bigint }>,
): Hex {
  const encoded = encodeAbiParameters(
    [
      {
        type: 'tuple[]',
        components: [
          { name: 'to', type: 'address' },
          { name: 'data', type: 'bytes' },
          { name: 'value', type: 'uint256' },
        ],
      },
    ],
    [
      calls.map((c) => ({
        to: getAddress(c.to),
        data: c.data,
        value: c.value ?? 0n,
      })),
    ],
  );
  return keccak256(encoded);
}

/** 「同じ支払いか」を見分ける hash (記録の callHash・attemptId の対応・scan が使う)。hook (対応) と executeCirclePayment
 * (key・scan・予約) は、必ずこの 1 つの値を使う (hook が計算して渡す)。
 *
 * - ガス代がお客様の負担のとき: 送金の中身 (computeCallHash) と請求の見出し。金額は見積もりに依存しない。見出しが無ければ (チップ・
 *   番号も商品名も無い QR) 送金の中身だけ。
 * - **ガス代がお店の負担のとき: 請求の中身** (token・受取人・請求額・利用料・分け方の割合・請求の見出し)。何の波及を断つか: お店の
 *   着金は請求額からガスの見積もりを引いた額で、見積もりは取り直すたびに変わりうる。送金の中身の hash では、確認待ちの後の押し直しが別の支払いに
 *   見え、同じ請求に 2 本目の署名を求める。分け方は割合で入れる (分けた後の額は見積もりで動く)。並び順は問わない。
 *   請求の見出し (billRef・Checkout の注文番号か会計の指紋、Pay のレシート番号と商品名) は、同じ店・同じ額の別の請求に、
 *   前の支払いの結果を付けないため。どちらも URL から決まり、押し直し・再読み込み・別のタブで変わらない。
 *
 * 署名して送る中身は変えない。見分け方だけ。お店の負担で saleAmount の無い呼び出しは送金の中身のまま。 */
export function computePaymentHash(
  calls: ReadonlyArray<{ to: Address; data: Hex; value?: bigint }>,
  payment: {
    tokenAddress: Address;
    merchant: Address;
    feeAmount: bigint;
    saleAmount?: bigint;
    gasMode?: 'customer' | 'merchant';
    splits?: ReadonlyArray<{ to: Address; percent: number }>;
    billRef?: string;
  },
): Hex {
  if (payment.gasMode !== 'merchant') {
    const callHash = computeCallHash(calls);
    // Pay の見出しは、番号も商品名も無いと改行だけになる。
    if (!payment.billRef?.trim()) return callHash;
    return keccak256(
      encodeAbiParameters(
        [{ type: 'string' }, { type: 'bytes32' }, { type: 'string' }],
        ['openpay.circle.customer-gas.v1', callHash, payment.billRef],
      ),
    );
  }
  if (payment.saleAmount === undefined) return computeCallHash(calls);
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'string' },
        { type: 'address' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint256' },
        {
          type: 'tuple[]',
          components: [
            { name: 'to', type: 'address' },
            { name: 'percent', type: 'uint256' },
          ],
        },
        { type: 'string' },
      ],
      [
        // 送金の中身の hash と、形の違う入力どうしで重ならないための目印。
        'openpay.circle.merchant-gas.v1',
        getAddress(payment.tokenAddress),
        getAddress(payment.merchant),
        payment.saleAmount,
        payment.feeAmount,
        (payment.splits ?? [])
          .map((s) => ({ to: getAddress(s.to), percent: BigInt(s.percent) }))
          .sort((a, b) => (a.to < b.to ? -1 : 1)),
        payment.billRef ?? '',
      ],
    ),
  );
}

/** 安定冪等キー = chainId + sender + paymentAttemptId + callHash。
 * nonce / userOpHash には依存させない (quote 再生成で変わるため・C1 深)。 */
export function computeIdempotencyKey(args: {
  chainId: number;
  sender: Address;
  paymentAttemptId: string;
  callHash: Hex;
}): string {
  return [
    args.chainId,
    normalizeAddress(args.sender),
    args.paymentAttemptId,
    args.callHash,
  ].join(':');
}

// ---- stable attempt mapping (sessionStorage) -------------------------------

// sessionStorage 上の attempt マッピングキー。pending record キー (storageKey) とは
// 別 storage / 別接頭辞なので衝突しない。
function attemptStorageKey(args: {
  chainId: number;
  sender: Address;
  callHash: Hex;
}): string {
  return `${ATTEMPT_KEY_PREFIX}${args.chainId}:${normalizeAddress(args.sender)}:${args.callHash}`;
}

/** 「同一決済 intent の進行中 attempt」を表す attemptId を sessionStorage に永続化する。
 * - 同一タブの reload / 再クリックで同じ attemptId を返す → reserveOrResume の
 *   crash-resume 分岐 (自 attempt の resume) が本番で機能する。
 * - sessionStorage はタブを閉じれば消える → 古いマッピングが翌日の正規リピート決済を
 *   旧 confirmed record (TERMINAL_RETENTION_MS=24h 残存) に誤って resume させない。
 * - 別タブ/別デバイスは sessionStorage を共有しないが、その層は findLiveByCallHash の
 *   callHash スキャン (attemptId 非依存) が引き続き担う。
 * - **attemptId と、それが sessionStorage に保存されているか (saved) を返す** (第 10 回レビューの後追い r10-ss)。
 *   直す前は、保存できなくても、保存していない新しい UUID を黙って返していた (呼ぶ側は見分けられない)。
 *   何の波及を断つか: 保存していない attemptId で **新しい支払い** を送ると、その支払いが確認待ちで終わった後の押下が別の
 *   attemptId (別の key) になり、裏で確定した前の支払い (90 秒より前の confirmed) を「正規のリピート」とみなして 2 本目の
 *   署名を求める。H-V・穴 B 以降、この対応は「同じタブの続き」を見分ける本体で、無くても払える付帯のものではない。
 *   saved が false のとき、呼ぶ側 (hooks/useBatchPayment.ts の runCirclePayment) はそれを executeCirclePayment に渡し、
 *   executeCirclePayment は **新しい記録を予約する直前で** 止める (lib/smartAccount/circleSend.ts の冒頭の「対応を保存できて
 *   いない押下」・場面 (f) の error)。既にある支払いの復旧・結果の受け取り (scan) は、保存できなくても通す。そのために attemptId は必ず返す。
 *     - 既にある値を読めた → その値・saved: true (書かない)。前の押下で保存できていれば、その後に書けなくなった端末でも、
 *       確認待ちの支払いの続き (resume) はそのまま。
 *     - 無い → 新しい UUID を書き、読み戻して同じ値のときだけ saved: true。setItem が throw しない端末 (quota の silent
 *       drop) も見分ける (localStorage の記録の writeRecord・lib/paymentIntentStorage.ts の canStoreRelayIntent と同じ形)。
 *     - getItem / setItem が throw・読み戻しが違う → 保存していない新しい UUID と saved: false。throw はしない。この UUID は
 *       押すたびに変わるので、その key に記録があることは無い (前の押下の記録は、scan が「別の key の記録」として拾う)。
 *   UUID の採番 (crypto.randomUUID) は try の外: storage と関係ない失敗を「保存できない」に化けさせない。
 *   saved が false のときは warn を 1 行出す (そういう端末がどれだけあるかを見る)。入れるのは chainId と、どこで失敗したか
 *   だけ (アドレス・callHash・attemptId・error の文は入れない)。warn の失敗 (throw) は握る (下の理由)。
 * - 値は、このタブが採番した attemptId とは限らない: scan が別の key の記録 (別のタブ・閉じたタブの支払い) の結果を
 *   受け取りに行くとき、hook がその記録の paymentAttemptId に付け替える (下の setStableAttemptId)。 */
export function stableAttemptId(args: {
  chainId: number;
  sender: Address;
  callHash: Hex;
}): { attemptId: string; saved: boolean } {
  const storageKeyName = attemptStorageKey(args);
  const unsaved = (cause: 'read' | 'write' | 'readback', attemptId: string) => {
    try {
      logger.warn('circle.attempt_mapping.unavailable', { chainId: args.chainId, cause });
    } catch {
      // 何の波及を断つか: 診断の log の失敗 (console・Sentry の throw) が、この後の、既にある支払いの復旧 (scan) と、
      // 新しい支払いを止める処理 (saved: false を呼ぶ側に返す) を巻き込むこと。warn が出なくても、返す値は同じ。
    }
    return { attemptId, saved: false };
  };
  let existing: string | null;
  try {
    existing = window.sessionStorage.getItem(storageKeyName);
  } catch {
    return unsaved('read', crypto.randomUUID());
  }
  if (existing) return { attemptId: existing, saved: true };
  const fresh = crypto.randomUUID();
  try {
    window.sessionStorage.setItem(storageKeyName, fresh);
  } catch {
    return unsaved('write', fresh);
  }
  let stored: string | null;
  try {
    stored = window.sessionStorage.getItem(storageKeyName);
  } catch {
    return unsaved('readback', fresh);
  }
  return stored === fresh ? { attemptId: fresh, saved: true } : unsaved('readback', fresh);
}

/** stableAttemptId のマッピングを破棄する (終端到達時)。次回は新規 attemptId を採番する。
 * **破棄するのは、マッピングがいまも expectedAttemptId (呼ぶ試みが、マッピングの指す先だと知っている attemptId) を指して
 * いるときだけ**。違う値なら何もしない。何の波及を断つか: マッピングは「chain・sender・内容ごとに 1 つ」で、同じタブの
 * 別の試み (同じ sessionStorage を使う別の画面) と共有する。別の試みが、まだ画面に出ていない支払いの記録へ付け替えた
 * (下の setStableAttemptId) 後に、この試みが自分の古い attemptId のつもりで消すと、次の押下が新しい key になり、その支払いが
 * 確定して 90 秒を過ぎていれば 2 本目を払う (第 10 回レビュー 穴 B の Codex の指摘)。
 * 値を読めない・消せないときは握る (best-effort・破棄失敗は決済に影響しない)。 */
export function clearStableAttemptId(
  args: {
    chainId: number;
    sender: Address;
    callHash: Hex;
  },
  expectedAttemptId: string,
): void {
  try {
    const storageKeyName = attemptStorageKey(args);
    if (window.sessionStorage.getItem(storageKeyName) === expectedAttemptId) {
      window.sessionStorage.removeItem(storageKeyName);
    }
  } catch {
    // best-effort (破棄失敗は決済に影響しない)。
  }
}

/** stableAttemptId のマッピングを、別の key の記録の paymentAttemptId に付け替える (第 10 回レビュー 穴 B = H-V の scan 版)。
 * scan が、同じ chain・sender・callHash の別の key の記録 (別のタブ・閉じたタブの支払い) の結果を受け取りに行く直前に、
 * hook (useBatchPayment の runCirclePayment) が呼ぶ。いつ呼ぶかの条件は lib/smartAccount/circleSend.ts の冒頭の「対応の
 * 付け替え」。付け替えた後、このタブの次の押下は、その記録の key を resume する (confirmed なら時間の窓なしで既払いの結果)。
 * 書けないとき (private mode・quota) は握る (best-effort)。何の波及を断つか: 付帯の書き込みの失敗が、進行中の復旧 (別の key の
 * 記録の receipt の待ち・結果の受け取り) を巻き込んで error で終わらせること。付け替えられなくても、今までと同じ動き
 * (対応はこのタブが採番した attemptId のまま) に落ちるだけで、偽の成功にはならない。
 * 書けたら true を返す。呼ぶ側 (hook) は、true のときだけ「この試みのマッピングの指す先」を渡した値に替え、
 * clearStableAttemptId に渡す (書けなかったときは、マッピングは前の値のままなので、前の値で破棄する)。 */
export function setStableAttemptId(
  args: {
    chainId: number;
    sender: Address;
    callHash: Hex;
  },
  paymentAttemptId: string,
): boolean {
  try {
    window.sessionStorage.setItem(attemptStorageKey(args), paymentAttemptId);
    return true;
  } catch {
    // best-effort (上の理由)。
    return false;
  }
}

// ---- low-level persistence (fail-closed) -----------------------------------

function storageKey(key: string): string {
  return PENDING_KEY_PREFIX + key;
}

// localStorage を取得。使えなければ throw (fail-closed: 記録なしで送信させない)。
function requireStorage(): Storage {
  if (typeof window === 'undefined') {
    throw new PendingStoreUnavailableError('window 不在 (SSR)');
  }
  try {
    const s = window.localStorage;
    // private mode 等は getItem アクセス時点で throw しうるので軽く触る。
    s.getItem(PENDING_KEY_PREFIX + '__probe__');
    return s;
  } catch (error) {
    throw new PendingStoreUnavailableError(String(error));
  }
}

// fail-closed 書込: setItem 後に read-back して書けたことを確証する。private mode の
// silent drop / quota 超過を検出し、確証できなければ throw して送信を中止させる。
function writeRecord(rec: PendingRecord): void {
  const storage = requireStorage();
  const serialized = JSON.stringify(rec);
  try {
    storage.setItem(storageKey(rec.key), serialized);
  } catch (error) {
    throw new PendingStoreWriteError(`setItem throw: ${String(error)}`);
  }
  const back = storage.getItem(storageKey(rec.key));
  if (back !== serialized) {
    throw new PendingStoreWriteError('read-back 不一致 (quota silent drop の疑い)');
  }
}

/** key で record を読む。存在しなければ undefined。storage 自体が使えなければ throw
 * (CAS の前提が崩れるため fail-closed)。corrupt JSON は warn して undefined。 */
export function loadPendingRecord(key: string): PendingRecord | undefined {
  const storage = requireStorage();
  const raw = storage.getItem(storageKey(key));
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as PendingRecord;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== PENDING_SCHEMA_VERSION
    ) {
      logger.warn('circle.pending.corrupt-record', { key });
      return undefined;
    }
    return parsed;
  } catch (error) {
    logger.warn('circle.pending.parse-failed', { key, error });
    return undefined;
  }
}

function assertSender(rec: PendingRecord, sender: Address): void {
  if (rec.sender !== normalizeAddress(sender)) {
    throw new PendingAuthorizationError(
      `record sender=${rec.sender} ≠ requester=${normalizeAddress(sender)}`,
    );
  }
}

// ---- FSM transitions -------------------------------------------------------

export type ReserveResult = {
  record: PendingRecord;
  /** 既存レコードを再利用した (resume) なら true、新規作成なら false。 */
  resumed: boolean;
};

/** create-if-absent。既存があれば sender 検証の上 resume として返す。
 * - 既存が submitting/terminal → resume=true で返し、呼出側は **新規 op を作らず**
 *   recovery (receipt 照会 / 冪等 rebroadcast) に回す責務を負う。
 * - 既存が pre-submit → resume=true で返し、呼出側は再署名して継続して良い (未 broadcast)。
 * 書込が確証できなければ throw (fail-closed)。 */
export function reserveOrResume(init: {
  key: string;
  chainId: number;
  sender: Address;
  callHash: Hex;
  paymentAttemptId: string;
  paymaster: Address;
  now: number;
}): ReserveResult {
  const existing = loadPendingRecord(init.key);
  if (existing) {
    assertSender(existing, init.sender);
    return { record: existing, resumed: true };
  }
  const record: PendingRecord = {
    schemaVersion: PENDING_SCHEMA_VERSION,
    key: init.key,
    status: 'reserved',
    chainId: init.chainId,
    sender: normalizeAddress(init.sender),
    callHash: init.callHash,
    paymentAttemptId: init.paymentAttemptId,
    provider: 'circle',
    paymaster: getAddress(init.paymaster),
    createdAt: init.now,
    updatedAt: init.now,
  };
  writeRecord(record);
  return { record, resumed: false };
}

/** CAS 遷移: 現在 status が `from` のいずれかであることを確認してから `to` に進める。
 * sender binding を検証。並行更新 / 不正遷移は throw。書込は fail-closed。 */
function transition(args: {
  key: string;
  sender: Address;
  from: PendingStatus | ReadonlyArray<PendingStatus>;
  to: PendingStatus;
  now: number;
  patch?: Partial<
    Pick<
      PendingRecord,
      | 'signedUserOp'
      | 'userOpHash'
      | 'permitDigest'
      | 'txHash'
      | 'success'
      | 'errorMessage'
    >
  >;
  /** 渡されたら、記録の userOpHash がこの値であることも確かめる (違えば PendingStateError)。await の後の書き込み
   * (送り直しの前の時刻・confirmed・failed) が、待つ間に別の op の記録に替わっていたものを書き換えないため。 */
  expectUserOpHash?: Hex;
  /** 渡されたら、記録の updatedAt がこの値であることも確かめる (違えば PendingStateError)。確かめられるのは「読んだ時点の
   * 記録が、その時刻に書かれたまま」だけ。読み → 比べる → 書くは同じタブの中では割り込まれないが、別のタブとの間では原子的で
   * ない (localStorage に lock は無い)。 */
  expectUpdatedAt?: number;
  /** true なら、署名済みの op (signedUserOp) を記録から消して書く。 */
  dropSignedUserOp?: boolean;
}): PendingRecord {
  const current = loadPendingRecord(args.key);
  if (!current) {
    throw new PendingStateError(`record 不在: ${args.key}`);
  }
  assertSender(current, args.sender);
  const fromSet = Array.isArray(args.from) ? args.from : [args.from];
  if (!fromSet.includes(current.status)) {
    throw new PendingStateError(
      `${args.key}: status=${current.status} は [${fromSet.join(',')}] からの遷移ではない (期待 → ${args.to})`,
    );
  }
  if (
    args.expectUserOpHash !== undefined &&
    current.userOpHash !== args.expectUserOpHash
  ) {
    throw new PendingStateError(
      `${args.key}: userOpHash=${current.userOpHash} は期待した ${args.expectUserOpHash} ではない (期待 → ${args.to})`,
    );
  }
  if (
    args.expectUpdatedAt !== undefined &&
    current.updatedAt !== args.expectUpdatedAt
  ) {
    throw new PendingStateError(
      `${args.key}: updatedAt=${current.updatedAt} は期待した ${args.expectUpdatedAt} ではない (期待 → ${args.to})`,
    );
  }
  const next: PendingRecord = {
    ...current,
    ...args.patch,
    status: args.to,
    updatedAt: args.now,
  };
  if (args.dropSignedUserOp) delete next.signedUserOp;
  writeRecord(next);
  return next;
}

/** reserved → awaiting_signature (permit/UserOp 署名 popup を出す直前)。
 * `signed` からの再入も許可する: broadcast 前 (PRE_SUBMIT_STATES) は同一署名者が安全に
 * **再署名 (supersede)** できるという FSM の設計意図どおりの遷移。markSigned と
 * markSubmitting の間でタブを閉じると record は `signed` のまま残り、同一 attemptId で
 * 再開すると circleSend の通常フローが markAwaitingSignature を呼ぶ。ここに `signed` が
 * 無いと PendingStateError で恒久的に詰む (送金は一切起きていないのに再開不能)。 */
export function markAwaitingSignature(args: {
  key: string;
  sender: Address;
  now: number;
}): PendingRecord {
  return transition({
    key: args.key,
    sender: args.sender,
    from: ['reserved', 'awaiting_signature', 'signed'],
    to: 'awaiting_signature',
    now: args.now,
  });
}

/** awaiting_signature → signed。**完全な署名済 UserOp + userOpHash を永続**する
 * (broadcast 前)。これにより submitting 後の復旧で *同一署名 op* を rebroadcast できる。 */
export function markSigned(args: {
  key: string;
  sender: Address;
  signedUserOp: SerializedUserOp;
  userOpHash: Hex;
  permitDigest?: Hex;
  now: number;
}): PendingRecord {
  return transition({
    key: args.key,
    sender: args.sender,
    from: ['awaiting_signature', 'signed'],
    to: 'signed',
    now: args.now,
    patch: {
      signedUserOp: args.signedUserOp,
      userOpHash: args.userOpHash,
      permitDigest: args.permitDigest,
    },
  });
}

/** signed → submitting (= broadcast_intent / may-have-broadcast)。
 * **bundler 呼び出しの直前に必ず成功させる**。署名済 op が無いまま submitting にはしない
 * (復旧不能になるため fail-closed)。この遷移以降は新規 op 構築・fallback 禁止。 */
export function markSubmitting(args: {
  key: string;
  sender: Address;
  now: number;
}): PendingRecord {
  const current = loadPendingRecord(args.key);
  if (!current) throw new PendingStateError(`record 不在: ${args.key}`);
  if (!current.signedUserOp || !current.userOpHash) {
    throw new PendingStateError(
      `${args.key}: 署名済 UserOp が無いまま submitting にできない (復旧不能防止)`,
    );
  }
  return transition({
    key: args.key,
    sender: args.sender,
    // submitting からの再入 (rebroadcast retry) を冪等に許可する。
    from: ['signed', 'submitting'],
    to: 'submitting',
    now: args.now,
  });
}

/** submitting → submitting (復旧の送り直しの **直前**)。記録がいまも「submitting で、userOpHash が送り直す op のもの」で
 * あることを確かめてから、送る時刻 (updatedAt) を書く。確かめられなければ PendingStateError (呼び出し側は送り直さない)。
 * 呼び出し側は receipt を待った (await の) 後にここへ来るので、待つ前に読んだ記録を信じない: 待つ間に別の試みが confirmed に
 * していた・記録が消えていた・別の op の記録に替わっていた、のどれでも送り直さない。now は呼ぶ直前に評価した時刻を渡す
 * (待つ前に取った時刻を渡すと updatedAt が巻き戻る)。markSubmitting (signed → submitting・自分の最初の送信の直前) とは別の関数。 */
export function markResending(args: {
  key: string;
  sender: Address;
  userOpHash: Hex;
  now: number;
}): PendingRecord {
  return transition({
    key: args.key,
    sender: args.sender,
    from: 'submitting',
    to: 'submitting',
    now: args.now,
    expectUserOpHash: args.userOpHash,
  });
}

/** submitting → confirmed (receipt 取得)。success は receipt.success を永続する
 * (resultFromConfirmed が receipt 再取得に失敗しても success を捏造しないため)。
 *
 * userOpHash (任意): receipt を取った op の hash。渡されたら、記録の userOpHash が同じであることも確かめる (違えば
 * PendingStateError)。receipt を待つ間に別の op の記録に替わっていたら、その記録を confirmed にしない。
 * userOpHash が一致するときだけ、failed → confirmed も許す: receipt がある = その op は取り込まれた、が真実で、failed の
 * ままだと scan の dedup と resume がこの支払いを「払っていない」と扱う。failed は markRejected (最初の送信の検証拒否) が書く。
 * 「閉じたのに取り込まれた」は前提 (bundler がその hash を知らないと答えた op は取り込まれない) が破れた状態なので error の
 * log を残す。 */
export function markConfirmed(args: {
  key: string;
  sender: Address;
  txHash: Hex;
  success: boolean;
  now: number;
  userOpHash?: Hex;
}): PendingRecord {
  const expectUserOpHash = args.userOpHash;
  if (expectUserOpHash !== undefined) {
    const current = loadPendingRecord(args.key);
    if (current?.status === 'failed' && current.userOpHash === expectUserOpHash) {
      logger.error('circle.pending.confirmed-after-failed', {
        userOpHash: expectUserOpHash,
        txHash: args.txHash,
      });
    }
  }
  return transition({
    key: args.key,
    sender: args.sender,
    from:
      expectUserOpHash !== undefined
        ? ['submitting', 'confirmed', 'failed']
        : ['submitting', 'confirmed'],
    to: 'confirmed',
    now: args.now,
    patch: { txHash: args.txHash, success: args.success },
    expectUserOpHash,
  });
}

// failed の記録に残す errorMessage の長さの上限 (文字数)。
const REJECTED_MESSAGE_MAX = 200;

/** submitting → failed。**自分の最初の送信を bundler が検証で拒否し、bundler がその op の hash を知らないと答えた** ときに、
 * その試みだけが呼ぶ (lib/smartAccount/circleSend.ts。検証の拒否だけでは「この op は mempool に入っていない」と言えないので、
 * 呼ぶ前に、閉じる資格 = 自分の op の記録を自分で signed → submitting にしたこと・bundler にその op の状態を聞いて not_found
 * だったこと・時間の柵 = 自分の markSubmitting から 30 秒未満であることを確かめる)。ここでは、記録がいまも次の 3 つを全部満たす
 * ことを、書く直前に同期で読み直して確かめる (どれかが違えば PendingStateError・呼び出し側は閉じずに確認待ちへ進む):
 *   - status が submitting (ほかの試みが confirmed にしていない)
 *   - userOpHash が拒否された op のもの (別の op の記録に替わっていない)
 *   - updatedAt が submittedAt = 自分の markSubmitting が返した時刻 (読んだ時点の記録が、自分の書いたまま。今のコードの
 *     送り直しは送る前に markResending で時刻を書くので、その後なら外れる)
 * 拒否の応答は await の後に届くので、送る前に読んだ記録を信じない。何の波及を断つか: 拒否の処理が遅れる間にほかの試みが
 * 同じ op を送り直して受理されていたのに failed にすると、scan と resume がその支払いを「払っていない」と扱い、取り込まれた
 * 後に 2 本目が開く。**この 3 つの確認だけでは防ぎ切れない**: 読み → 比べる → 書くは別のタブとの間で原子的でなく
 * (localStorage に lock は無い)、#1079 より前のコードのタブは送り直しの **後** に時刻を書く。その窓は、呼び出し側の時間の柵が
 * 閉じる (ほかの試みが送り直すのは receipt の待ちが timeout した後で、その待ちは記録が submitting になった後にしか始まらない)。
 * failed にするとき、署名済みの op (signedUserOp) を記録から消す (閉じた記録の op を、後から誰も送り直せないようにする。
 * userOpHash は残す: 万一その op の receipt が取れたとき、markConfirmed が confirmed に直す手がかり)。
 * errorMessage は上限で切って保存する (呼び出し側は秘密・署名を入れない。bundler の文は 16 進の長い連なりを伏せてから渡す)。 */
export function markRejected(args: {
  key: string;
  sender: Address;
  userOpHash: Hex;
  /** 自分の markSubmitting が返した記録の updatedAt。 */
  submittedAt: number;
  errorMessage: string;
  now: number;
}): PendingRecord {
  return transition({
    key: args.key,
    sender: args.sender,
    from: 'submitting',
    to: 'failed',
    now: args.now,
    patch: { errorMessage: args.errorMessage.slice(0, REJECTED_MESSAGE_MAX) },
    expectUserOpHash: args.userOpHash,
    expectUpdatedAt: args.submittedAt,
    dropSignedUserOp: true,
  });
}

/** pre-submit を abandoned にする (popup 拒否・タブ閉じ・supersede)。
 * **submitting 以降は abandon 不可** (broadcast 済みかもしれないので宙吊りにしない)。 */
export function abandon(args: {
  key: string;
  sender: Address;
  now: number;
}): PendingRecord {
  return transition({
    key: args.key,
    sender: args.sender,
    from: ['reserved', 'awaiting_signature', 'signed'],
    to: 'abandoned',
    now: args.now,
  });
}

// ---- recovery scan ---------------------------------------------------------

// PENDING_KEY_PREFIX の全 record を走査し predicate に合うものを返す共有ヘルパ。
function scanPending(match: (r: PendingRecord) => boolean): PendingRecord[] {
  const storage = requireStorage();
  const out: PendingRecord[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (!k || !k.startsWith(PENDING_KEY_PREFIX)) continue;
    const record = loadPendingRecord(k.slice(PENDING_KEY_PREFIX.length));
    if (record && match(record)) out.push(record);
  }
  return out;
}

/** reload 後など paymentAttemptId を失った状況で、復旧対象 (submitting のまま宙吊り)
 * の record を sender + chainId の二次 index でスキャンする。呼出側は各 record を
 * userOpHash receipt 照会 → 無ければ *同一署名 op* の冪等 rebroadcast で確定させる。 */
export function findRecoverable(args: {
  sender: Address;
  chainId: number;
}): PendingRecord[] {
  const sender = normalizeAddress(args.sender);
  return scanPending(
    (r) =>
      r.status === 'submitting' &&
      r.sender === sender &&
      r.chainId === args.chainId,
  );
}

/** 同一決済 (sender+chainId+callHash) の「生きている」record (abandoned/failed 以外 =
 * reserved/awaiting_signature/signed/submitting/confirmed) を列挙する。cross-invocation の
 * 二重決済ガードに使う: paymentAttemptId が呼出毎に変わっても callHash で別 attempt を検出し、
 * confirmed なら既支払い・submitting なら recover (最後に渡してから 30 分より後の記録は、呼出側が先に EntryPoint の nonce で
 * 確かめる)・pre-submit なら並行署名中として扱う。
 * excludeKey で自 attempt の record を除外する (reserveOrResume の同一キー resume と二重に扱わない)。 */
export function findLiveByCallHash(args: {
  sender: Address;
  chainId: number;
  callHash: Hex;
  excludeKey?: string;
}): PendingRecord[] {
  const sender = normalizeAddress(args.sender);
  return scanPending(
    (r) =>
      r.sender === sender &&
      r.chainId === args.chainId &&
      r.callHash === args.callHash &&
      r.key !== args.excludeKey &&
      r.status !== 'abandoned' &&
      r.status !== 'failed',
  );
}

/** いまの内容 (chain・sender・callHash) で前に送った支払いのうち、結果を確かめ直すべき記録を返す。無ければ undefined。
 * 読むだけ (記録も attemptId の対応も書かない・stableAttemptId は無い対応を作るので使わない)。localStorage が使えなければ throw。
 *   1. このタブの対応が指す記録: submitting (最後に渡してからの時間を問わない = 同じ key の resume と同じ)、または、まだ画面に
 *      出していない confirmed (成功が画面に出ると対応は消える)。revert (success: false) は支払いが起きていないので入れない。
 *   2. 別の key の submitting で、最後に渡してから STALE_SUBMITTING_WINDOW_MS 以内。複数あれば新しい順。
 * 署名の途中の記録・別の key の confirmed は入れない (送っていない・見終わった支払いを「確認中」にしない)。保持期間を過ぎた
 * 記録も入れない (executeCirclePayment が入口で消すので、当てにすると、確かめる記録が無くなる)。 */
export function findUnsettled(args: {
  chainId: number;
  sender: Address;
  callHash: Hex;
  now: number;
}): PendingRecord | undefined {
  const age = (rec: PendingRecord) => args.now - rec.updatedAt;
  let mapped: string | null = null;
  try {
    mapped = window.sessionStorage.getItem(attemptStorageKey(args));
  } catch {
    // 何の波及を断つか: sessionStorage だけが読めない端末で、localStorage にある記録 (下の 2) まで見つけられなくなること。
  }
  if (mapped) {
    const own = loadPendingRecord(computeIdempotencyKey({ ...args, paymentAttemptId: mapped }));
    if (own?.status === 'submitting' && age(own) <= SUBMITTING_RETENTION_MS) return own;
    if (
      own?.status === 'confirmed' &&
      own.success !== false &&
      age(own) <= TERMINAL_RETENTION_MS
    ) {
      return own;
    }
  }
  return findLiveByCallHash(args)
    .filter((rec) => rec.status === 'submitting' && age(rec) <= STALE_SUBMITTING_WINDOW_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

/** 宙吊りの pre-submit 孤児 (reserved/awaiting_signature/signed のまま submitting に
 * 到達せず放置された **別 attempt** の record) を abandoned にする (best-effort)。
 * reload/タブ閉じで見捨てられた orphan が localStorage に無限に溜まるのを防ぐ
 * **容量管理**が目的。pre-submit は未 broadcast なので abandon しても二重決済リスクは無い
 * (submitting/terminal には触れない)。abandoned 化後の物理削除は pruneTerminal が担う。
 * - olderThanMs: updatedAt からの経過がこれを超えた pre-submit のみ対象。**どんな正規の
 *   署名フローも到達しない十分長い値**を渡すこと (GC は全 callHash 横断で走るため、短いと
 *   別タブの低速だが正規な in-flight 署名を巻き込み markSigned CAS を壊す)。同一 callHash の
 *   並行中ブロック判断は呼出側 guard が別途短い閾値で行う (GC はその責務を持たない)。
 * - excludeKey: 実行中の自 attempt key。GC が自分のレコードを巻き込まないため除外する。
 * 書込は best-effort (CAS/sender 検証を経ない直接 write・自タブ localStorage 限定の
 * housekeeping なので認可問題は無い)。失敗は握り潰す (決済に影響させない)。 */
export function gcStalePreSubmit(
  olderThanMs: number,
  now: number,
  excludeKey?: string,
): number {
  let storage: Storage;
  try {
    storage = requireStorage();
  } catch {
    return 0;
  }
  // 走査中の write で index がずれないよう、対象キーを先に確定する。
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (k && k.startsWith(PENDING_KEY_PREFIX)) keys.push(k);
  }
  let count = 0;
  for (const k of keys) {
    const recordKey = k.slice(PENDING_KEY_PREFIX.length);
    if (recordKey === excludeKey) continue;
    const record = loadPendingRecord(recordKey);
    if (!record || !isPreSubmit(record.status)) continue;
    if (now - record.updatedAt <= olderThanMs) continue;
    try {
      storage.setItem(
        k,
        JSON.stringify({ ...record, status: 'abandoned', updatedAt: now }),
      );
      count += 1;
    } catch {
      // best-effort (GC 失敗は決済に影響しない)。
    }
  }
  return count;
}

/** submitting のまま放置された孤児 record を物理削除する (任意・容量管理)。
 * broadcast 直後に reload → 同一 callHash を二度と起動しないと、submitting record は
 * gcStalePreSubmit (pre-submit のみ) にも pruneTerminal (terminal のみ) にも該当せず
 * localStorage に永久残留する (緩慢リーク)。これを回収するための GC。
 *
 * 基準は updatedAt = 最後に bundler へ渡した時刻 (markSubmitting・markResending だけが書く)。
 *
 * 消すと失うもの: submitting の物理削除は recover 手段 (receipt 照会 / 同一署名 op の冪等 rebroadcast) と、別の key の押下が
 * 「この op はもう取り込まれたか」を EntryPoint の nonce で確かめる手がかり (lib/smartAccount/circleSend.ts の冒頭の「古い
 * submitting の記録」) を失わせる。消した後の同じ内容の押下は、記録が無いので新しい支払いになる。
 * 「maxAgeMs (7 日) たった op はもう取り込まれない」という根拠は無い (op に期限は無い)。EntryPoint の nonce が 1 回にするのは
 * **同じ署名済み op** の取り込みだけで、消した後に作る新しい op (別の nonce の key) との二重払いは止めない: 7 日より前に渡した
 * op が未使用のまま残っていて、消した後に取り込まれると、両方成立しうる (残る限界)。ここでの削除は容量回収が目的で、7 日は
 * 「それより前に最後に渡した op が、まだ mempool に残っていることはまず無い」という運用上の線。
 * 30 分より後・7 日より前の記録は、別の key の押下のたびに circleSend が nonce を読む (使用済みで古ければ飛ばすだけで、記録は
 * 書かない) ので、押すたびに時刻が進んでここに届かない、ということは起きない (時刻が進むのは同じ op を送り直したときだけ)。 */
export function pruneStaleSubmitting(maxAgeMs: number, now: number): void {
  let storage: Storage;
  try {
    storage = requireStorage();
  } catch {
    return;
  }
  const toRemove: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (!k || !k.startsWith(PENDING_KEY_PREFIX)) continue;
    const record = loadPendingRecord(k.slice(PENDING_KEY_PREFIX.length));
    if (!record) continue;
    if (record.status === 'submitting' && now - record.updatedAt > maxAgeMs) {
      toRemove.push(k);
    }
  }
  for (const k of toRemove) {
    try {
      storage.removeItem(k);
    } catch {
      // best-effort prune (掃除失敗は決済に影響しない)。
    }
  }
}

/** confirmed / failed / abandoned の終端 record を掃除する (任意・容量管理)。
 * submitting / pre-submit は消さない (復旧情報を失わないため)。 */
export function pruneTerminal(olderThanMs: number, now: number): number {
  let storage: Storage;
  try {
    storage = requireStorage();
  } catch {
    return 0;
  }
  const toRemove: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (!k || !k.startsWith(PENDING_KEY_PREFIX)) continue;
    const record = loadPendingRecord(k.slice(PENDING_KEY_PREFIX.length));
    if (!record) continue;
    if (isTerminal(record.status) && now - record.updatedAt > olderThanMs) {
      toRemove.push(k);
    }
  }
  for (const k of toRemove) {
    try {
      storage.removeItem(k);
    } catch {
      // best-effort prune (掃除失敗は決済に影響しない)。
    }
  }
  return toRemove.length;
}
