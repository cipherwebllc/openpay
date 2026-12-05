// モバイル注文「受注リレー」の純ロジック (型・KV キー・直列化・入力サニタイズ・定数)。
// on-chain 検証 (verifyJpycTransferToOnChain) と KV I/O・SIWE は route 側 (app/api/order/*) の責務。
// flag NEXT_PUBLIC_ENABLE_ORDER_RELAY 既定 OFF で全経路 inert。
//
// 設計の核 (plans/swift-puzzling-sky.md):
//   - 受注は **advisory**: 金額のみオンチェーンで真正 (実着金を権威保存)・商品/テーブルは顧客申告。
//   - 冪等は **txHash のみ** (1 決済 1 注文)。
//   - 注文メタは TTL 72h・上限 200 件・資金は不触 (ノンカストディ不変)・顧客 PII は保存しない。

export const ORDER_LIST_TTL_SEC = 72 * 60 * 60; // 受注リストの寿命 (72h・表示用 advisory)
// txHash 冪等マーカーの **二段ロック** (P1-E/P1-F)。表示リスト (ORDER_LIST_TTL_SEC=72h) とは
// 寿命を完全に分離する:
//   - pending = 検証中の **短命クレーム** (ORDER_PENDING_TTL_SEC で自然失効)。maxDuration タイムアウトで
//     done 昇格前にプロセスが強制終了しても pending は自動失効する = 正規注文が最大 72h ロックされ消失する
//     事故 (P1-F) を断ち、短時間後の同一 txHash 再 POST で復旧できる。
//   - done = 検証 + 保存が完了した **ブロック** (ORDER_DONE_TTL_SEC)。同一 txHash のリプレイを拒否し
//     「1 決済 1 注文」を保証する (P1-E)。72h 失効で過去着金 tx を再送する偽注文流入を塞ぐ。
// 昇格は route が保存確定後に kvSet(usedKey, ORDER_MARK_DONE, { ttlSec: ORDER_DONE_TTL_SEC }) で値と TTL を
// 上書きする (pending→done)。
export const ORDER_MARK_PENDING = 'pending';
export const ORDER_MARK_DONE = 'done';
export const ORDER_PENDING_TTL_SEC = 120; // pending クレームの寿命 (秒)。検証 + 保存の想定所要 << 120s。
// done マーカーの寿命 = 7 日 (第 7 回レビュー C10・user 裁定 R6)。P1-E の時点では TTL 無し (恒久) だったが、
// A2a で notify に 30 分の受理窓 (block 時刻・app/api/order/notify の ORDER_PAYMENT_MAX_AGE_MS) が入り、
// 窓の外の tx は done マーカーが無くても tx_too_old で受理されない。agent 注文の finalize も 24h の予約
// (AGENT_RESERVATION_TTL_SEC) が生きている間しか走らず、Settled の照合が合わない旧 tx は settlement_mismatch。
// よってマーカーは「30 分窓 + 時計のずれ (2 分) + 再送の余裕 + 24h の予約 + 72h の受注リスト」を大きく上回れば
// よく、受注 1 件ごとに KV へ永久に残す必要はない。7 日はそれらの最大 (72h) の 2 倍超。
// 同じ Lua / route が書く paymentClaimKey・legacyBillingPaymentKey・agent の完了マーカー (digest) は TTL 無しのまま。
export const ORDER_DONE_TTL_SEC = 7 * 24 * 60 * 60;
export const ORDER_LIST_MAX = 200; // 1 merchant あたり保持上限 (kvLtrim)
// 最低着金フロア = 1 JPYC (decimals 18)。dust/誤検出を弾く最小値。**権威額は実着金合計**で、
// minValue はあくまで「正の着金があったか」のフロア (申告額には依存しない・advisory 原則)。
export const ORDER_DUST_FLOOR_WEI = 1_000_000_000_000_000_000n;
export const ORDER_ITEMS_MAX = 20; // 申告明細の件数上限
export const ORDER_ITEM_QTY_MAX = 999;
export const ORDER_ITEM_NAME_MAX = 80;
export const ORDER_TABLE_MAX = 64; // テーブル番号ラベル (checkout description 由来) の上限
export const ORDER_ID_MAX = 64;
export const ORDER_MEMO_MAX = 120;
export const ORDER_CALL_LIST_MAX = 30;
export const ORDER_CALL_LIST_TTL_SEC = 30 * 60;
export const ORDER_CALL_VISIBLE_MS = 15 * 60 * 1000;

export type StoredCall = {
  id: string;
  handle: string;
  table: string;
  ts: number;
};

export type StoredOrderItem = {
  name: string;
  qty: number;
  price: string;
  // 受注フルフィルメント (Phase 3・flag ENABLE_ORDER_FULFILLMENT)。商品別の進捗。保存時は常に未設定
  // (false 相当)、店主操作でのみ true 化。配列 index が安定キー (ops は index で対象を指定する)。
  cooked?: boolean; // 調理済み (キッチン)
  served?: boolean; // 配膳済み (ホール)
};

export type StoredOrder = {
  bindingMissing?: true; // Migration only: staff must manually verify before handover.
  bindingDigest?: string; // Verified v1 commitment, preserved through fulfillment/fee updates.
  // 支払いと注文内容を結びつけられない経路 (通常の送金など・A2c で受容した残余) で届いた注文。金額は検証済みで、
  // 品物 (顧客申告) をお客様と確かめてから渡すよう、その注文のカードにだけ出す (表示用・true のときだけ持つ)。
  unboundPayment?: true;
  orderId: string;
  items: StoredOrderItem[]; // 顧客申告 (表示用・突合は店主)
  table: string | null; // 顧客申告: テーブル番号ラベル (description 由来)。テイクアウトは null。
  amount: string; // **実着金 (オンチェーン検証済み・権威)** — JPYC minor units 文字列
  txHash: string;
  chainId: number;
  from: string; // 顧客申告の支払元 (**未検証・表示専用**)。route は receipt.from をこの表示値へ流用しない
                // (relay tx sender は relayer、forwarder-split の Transfer from も顧客ではない)。P1-D
  ts: number; // 受信時刻 (ms)
  fulfilled: boolean; // 「対応済み」フラグ。削除でなくフラグ化し誤操作を復旧可能に (未対応に戻せる)。
  // 受取予定時刻 (ms・Phase 4・preorder で顧客が選んだスロット)。未指定=即時/店頭。表示用 (advisory)。
  pickupAt?: number;
  // エージェント注文で、指定時刻を店舗の候補枠 (最短準備時間・ラストオーダー) の最寄りへ正規化して保存したとき
  // の指定値 (ms)。pickupAt と同じなら持たない (第 7 回レビュー B12・表示用 advisory)。
  pickupAtRequested?: number;
  // 顧客申告の注文メモ。CheckoutItem.memo / HistoryEntry.memo とは分離し、受注面だけに保存・表示する。
  customerMemo?: string;
  // 厨房モニターの **中間「調理済み」フラグ** (店主操作・調理が終わった合図)。fulfilled (対応済み) とは
  // 独立 = 調理済みにしてもオーダーは未対応のまま (ホールが配膳=対応済みにするまで残る)。厨房ボードは
  // これで active/done を分け done は折りたたみへ。保存時は true のときだけ持つ。
  // ※ ホールの「配膳済み」は別フラグを持たず **fulfilled (対応済み) そのもの** (配膳済み=対応済み)。
  kitchenDone?: boolean;
  // お渡し準備完了 (ホール操作・flag ENABLE_ORDER_PICKUP)。fulfilled (受け渡し済=対応済み) の **手前** の
  // 独立状態 = 「準備できた・受取待ち」。顧客の注文状況ページに「お渡しする準備ができました」を出すトリガ。
  // 受け渡し (fulfill) で対応済みになる。保存時は true のときだけ持つ。
  ready?: boolean;
  // ready=true にした時刻 (ms・表示用 advisory)。「HH:mm 準備完了」表示に使う。
  readyAt?: number;
  // 店舗の値引き (JPYC minor units 文字列・plans/discount-common.md)。受注時に公開 storefront の値引きを申告明細の
  // 合計に当てた額 (server 計算)。金額が合う注文だけが持つ (表示用・在るときだけ)。
  discount?: string;
  // 金額突合の advisory フラグ。true のときだけ保存し、false/欠落は同一扱い。
  amountMismatch?: boolean;
  amountUnchecked?: boolean;
  // standard 経路で店舗送金は確定したが、独立した OpenPay 手数料送金が未収の受注。true のみ保存する。
  feeUncollected?: true;
  // 公開 storefront 設定 + direct merchant 実着金から server が導いた手数料下限 (token minor units)。
  // webhook body の feeAmount は使わず、後続 POST の申告額でも上書きしない。
  // feeUncollected=true のレコードだけが持ち、徴収確認時に両フィールドを同じ CAS で除去する。
  feeExpectedAmount?: string;
  // 店舗負担の gross 逆算で同じ net に対応しうる第2候補。床除算境界の 1 minor unit だけを
  // 許容し、顧客負担 (exact 1候補) や任意の過払いへ許容範囲が波及しないよう optional にする。
  feeExpectedAmountAlt?: string;
};

/**
 * 厨房向けの「調理の締切」近似キー。preorder は受取予定時刻、店頭注文は受信時刻を使う。
 * 受信時刻が不明な店頭注文は、既知時刻の注文より後ろへ送る。
 */
export function orderDeadlineKey(o: StoredOrder): number {
  return o.pickupAt ?? (o.ts > 0 ? o.ts : Number.MAX_SAFE_INTEGER);
}

/** 厨房向け: 未調理 (cooked !== true) の品目数を注文横断で商品名ごとに集計する。 */
export function uncookedItemTotals(orders: StoredOrder[]): { name: string; qty: number }[] {
  const totals = new Map<string, number>();
  for (const order of orders) {
    for (const item of order.items) {
      if (item.cooked === true) continue;
      totals.set(item.name, (totals.get(item.name) ?? 0) + item.qty);
    }
  }
  return [...totals].map(([name, qty]) => ({ name, qty })).sort(
    (a, b) => b.qty - a.qty || a.name.localeCompare(b.name),
  );
}

/** 店主 (受取アドレス) ごとの受注リスト KV キー。受取アドレスでスコープ (read は受取ウォレット SIWE)。 */
export function orderListKey(merchant: string): string {
  return `order:list:${merchant.toLowerCase()}`;
}

/** 店主 (受取アドレス) ごとの未対応スタッフ呼び出しリスト。 */
export function callListKey(merchant: string): string {
  return `order:call:${merchant.toLowerCase()}`;
}

/** txHash 冪等鍵 (1 決済 1 注文)。merchant や items は鍵に含めない。 */
export function orderUsedKey(chainId: number, txHash: string): string {
  return `order:used:${chainId}:${txHash.toLowerCase()}`;
}

/** 支払い (authorization) ごとの冪等鍵。**1 つの取引に複数の支払いが束ねられた receipt のときだけ** route が使う
 *  (AuthorizationUsed が 1 つだけの普通の注文は、上の txHash の鍵だけで、この鍵を読みも書きもしない)。
 *  Forwarder の settle は誰でも呼べるので、第三者がお客様の settle を自分の支払いと 1 つの取引に束ねて先に通せる。
 *  そのとき txHash の鍵は取引の中の最初の注文が取るので、ほかのお店の注文は txHash では数えられない。
 *  値と寿命は txHash の鍵と同じ 2 段 (pending → done)。chainId は数字なので `order:used:<chainId>:…` と重ならない。 */
export function orderUsedAuthKey(chainId: number, token: string, authorizer: string, nonce: string): string {
  return `order:used:auth:${chainId}:${token.toLowerCase()}:${authorizer.toLowerCase()}:${nonce.toLowerCase()}`;
}

/** 顧客向け「注文状況」の逆引きポインタ KV キー (status トークン → 受注の所在)。flag ENABLE_ORDER_PICKUP。
 *  token は顧客端末が生成する不可推測の秘密 (43 文字 base64url) = 列挙不可。値は {merchant, chainId, txHash, orderId, ts} (orderId + ts = 同じ txHash の注文が 2 件あるときに 1 件を指す識別子)。
 *  これにより顧客は自分の token でのみ自分の 1 注文の状態を読める (受注リストは受取アドレスでスコープ)。 */
export function orderStatusPointerKey(token: string): string {
  return `order:sv:${token}`;
}

/** 受注リストの中の 1 件を指す組 (監査 R2-H-04)。第三者が複数の支払いを 1 つの取引に束ねると、同じお店に同じ txHash の
 *  注文が 2 件保存されうるので、txHash だけでは注文を指せない。保存の形は変えず、record が既に持つ受付番号と保存時刻
 *  (server が保存の瞬間に決め、以後の操作で変わらない) の組で指す。受付番号も保存時刻 (ミリ秒) も同じ 2 件は区別できない。 */
export type OrderIdentity = { orderId: string; ts: number };

/** untrusted な object から識別子を読む。両欄とも無い = null (識別子を持たない古い書き手)・両欄とも正しい = 識別子・
 *  片方だけ / 形が違う = 'invalid'。壊れた値を「古い書き手」と見なすと、txHash の最初の一致 (= 別の注文) へ当たるので
 *  区別する。ts は parseStoredOrder と同じ基準 (有限の数)。古い record の欠けた ts は 0 に戻るので、0 も識別子に使う。 */
export function parseOrderIdentity(o: Record<string, unknown>): OrderIdentity | null | 'invalid' {
  if (o.orderId === undefined && o.ts === undefined) return null;
  if (
    typeof o.orderId !== 'string' ||
    o.orderId.length === 0 ||
    o.orderId.length > ORDER_ID_MAX ||
    typeof o.ts !== 'number' ||
    !Number.isFinite(o.ts)
  ) {
    return 'invalid';
  }
  return { orderId: o.orderId, ts: o.ts };
}

/** 保存する (した) 注文の識別子。受付番号は parseStoredOrder が読み戻すときと同じ長さに切る: 番号を省いた注文は
 *  66 文字の txHash を番号にして保存し、読み戻すと 64 文字になる。切らずに書くと、読み戻した注文と一致しない。 */
export function orderIdentityOf(order: Pick<StoredOrder, 'orderId' | 'ts'>): OrderIdentity {
  return { orderId: order.orderId.slice(0, ORDER_ID_MAX), ts: order.ts };
}

export function orderMatchesIdentity(
  order: Pick<StoredOrder, 'orderId' | 'ts'>,
  identity: OrderIdentity,
): boolean {
  return order.orderId === identity.orderId && order.ts === identity.ts;
}

/** 画面の中で注文 1 件を指す文字列 (React の key・編集中の注文・新着の検出)。txHash と ts に ':' は現れないので、
 *  先頭の 2 つの区切りで一意に分かれる。 */
export function orderRowKey(order: Pick<StoredOrder, 'txHash' | 'orderId' | 'ts'>): string {
  return `${order.txHash}:${order.ts}:${order.orderId}`;
}

/** 受注の操作 (POST /api/order/feed) が対象の注文を指す欄。 */
export function orderFeedTarget(
  order: Pick<StoredOrder, 'txHash' | 'orderId' | 'ts'>,
): { txHash: string } & OrderIdentity {
  return { txHash: order.txHash, orderId: order.orderId, ts: order.ts };
}

/** order:sv:<token> の値 (JSON) を検証付きで復元。不正/壊れは null (KV は untrusted 扱い)。
 *  merchant の 0x 妥当性は呼出側 (route・viem) が見る (本 lib は viem 非依存を保つ)。
 *  identity が無い = 識別子を持たない古い pointer (最長 72 時間)。片方だけ / 形が違う pointer は null (= 404)。 */
export function parseOrderStatusPointer(
  raw: string,
): { merchant: string; chainId: number; txHash: string; identity?: OrderIdentity } | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (
    typeof o.merchant !== 'string' ||
    o.merchant.length === 0 ||
    typeof o.chainId !== 'number' ||
    !Number.isInteger(o.chainId) ||
    !isTxHashLike(o.txHash)
  ) {
    return null;
  }
  const identity = parseOrderIdentity(o);
  if (identity === 'invalid') return null;
  return {
    merchant: o.merchant,
    chainId: o.chainId,
    txHash: o.txHash,
    ...(identity ? { identity } : {}),
  };
}

const HEX64 = /^0x[0-9a-fA-F]{64}$/;
const POSITIVE_DECIMAL = /^\d+(\.\d+)?$/;
const DECIMAL_INT = /^\d+$/;
const UINT256_MAX = (1n << 256n) - 1n;
const ORDER_ITEM_PRICE_MAX = 80;
const ORDER_ITEM_DECIMALS_MAX = 36;

/**
 * 署名前の受付確認 (POST /api/order/admission) の本文の上限 (byte)。読みながら数え、超えたら 413 で打ち切る。
 * 最大の正規の本文から算出する: 明細はサーバが見る ORDER_ITEMS_MAX (20) 件 (client = CheckoutForm は 10 件まで)、
 * 1 件 {"name":"…","qty":999,"price":"…"} = 名前 ORDER_ITEM_NAME_MAX (80) 文字 × 3 byte (UTF-8 の BMP が最大。
 * JSON でエスケープされる引用符・バックスラッシュは 2 byte・制御文字と孤立サロゲートは URL の parse で落ちる)
 * + 価格 ORDER_ITEM_PRICE_MAX (80) 桁 + 記号 32 = 352 byte → 20 件 7,061 byte。handle・merchant・mode・pickupAt・
 * feePayer・値引き (最大 83 桁)・鍵を足して 7,331 byte (tests/app/api/order-admission.test.ts の最大の本文)。
 * その 2 倍以上 = 16 KiB。
 */
export const ORDER_ADMISSION_MAX_BODY_BYTES = 16 * 1024;

export function isTxHashLike(v: unknown): v is string {
  return typeof v === 'string' && HEX64.test(v);
}

/** 未収手数料の on-chain 突合に使える正の uint256 decimal だけを canonical string で返す。 */
export function parseFeeExpectedAmount(v: unknown): string | undefined {
  if (
    typeof v !== 'string' ||
    v.length === 0 ||
    v.length > 78 ||
    !DECIMAL_INT.test(v)
  ) {
    return undefined;
  }
  const value = BigInt(v);
  if (value <= 0n || value > UINT256_MAX) return undefined;
  return value.toString();
}

/**
 * 申告明細をサニタイズ (webhook payload は顧客側で改ざん可能 → 表示用に最小整形・上限 clamp)。
 * 名前必須・正の整数 qty 必須・price は正の十進文字列のみ (不正は空文字)。件数は ORDER_ITEMS_MAX で打切。
 */
export function sanitizeOrderItems(
  raw: unknown,
  opts: { preserveStatus?: boolean } = {},
): StoredOrderItem[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredOrderItem[] = [];
  for (const it of raw) {
    if (out.length >= ORDER_ITEMS_MAX) break;
    if (typeof it !== 'object' || it === null) continue;
    const o = it as Record<string, unknown>;
    const name = typeof o.name === 'string' ? o.name.trim().slice(0, ORDER_ITEM_NAME_MAX) : '';
    if (!name) continue;
    // Number() は、数にも文字列にも直せない object ({"valueOf":1,"toString":1} など・JSON で書ける) で TypeError を投げる。
    // 1 つの品物の壊れた qty が、受注リスト全体の読み取り (お店の受注の画面・お客様の注文状況) と受付の要求を落とす
    // 波及を断つ: 数でない qty ({} や 'abc') と同じく、その品物だけを落とす。今まで読めていた qty の読み方は変えない。
    let qtyNum: number;
    try {
      qtyNum = typeof o.qty === 'number' ? o.qty : Number(o.qty);
    } catch {
      qtyNum = NaN;
    }
    const qty =
      Number.isFinite(qtyNum) && qtyNum > 0
        ? Math.min(Math.floor(qtyNum), ORDER_ITEM_QTY_MAX)
        : 0;
    if (qty <= 0) continue;
    const price =
      typeof o.price === 'string' && POSITIVE_DECIMAL.test(o.price) ? o.price : '';
    const item: StoredOrderItem = { name, qty, price };
    // 進捗フラグ (cooked/served) は **保存データ (parseStoredOrder) からのみ** 復元する。webhook
    // (顧客申告) からは受け取らない = 顧客が調理済み/配膳済みを偽装注入できない。
    if (opts.preserveStatus) {
      if (o.cooked === true) item.cooked = true;
      if (o.served === true) item.served = true;
    }
    out.push(item);
  }
  return out;
}

/** 申告明細の合計を token minor units に厳密変換する。変換不能なら null (= 突合不可)。 */
export function declaredItemsTotalMinor(
  items: StoredOrderItem[],
  decimals: number,
): bigint | null {
  if (
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > ORDER_ITEM_DECIMALS_MAX
  ) {
    return null;
  }

  let total = 0n;
  for (const item of items) {
    if (
      !Number.isInteger(item.qty) ||
      item.qty < 1 ||
      item.qty > ORDER_ITEM_QTY_MAX
    ) {
      return null;
    }
    if (typeof item.price !== 'string') return null;
    const price = item.price;
    if (
      price.length === 0 ||
      price.length > ORDER_ITEM_PRICE_MAX ||
      !POSITIVE_DECIMAL.test(price)
    ) {
      return null;
    }

    const [integerPart, fractionPart = ''] = price.split('.');
    if (fractionPart.length > decimals) return null;
    const paddedFraction = fractionPart.padEnd(decimals, '0');
    const minorText = paddedFraction.length > 0
      ? `${integerPart}${paddedFraction}`
      : integerPart;
    total += BigInt(minorText) * BigInt(item.qty);
  }
  return total;
}

export function evaluateOrderAmount(
  declaredMinor: bigint | null,
  receiptMinor: bigint,
  floorMinor: bigint,
  bpsCap: number,
): { mismatch: boolean; unchecked: boolean } {
  if (declaredMinor === null) return { mismatch: false, unchecked: true };

  const safeFloor = floorMinor > 0n ? floorMinor : 0n;
  const safeBps = Number.isFinite(bpsCap) && bpsCap > 0 ? Math.floor(bpsCap) : 0;
  const bpsAllowance = (declaredMinor * BigInt(safeBps)) / 10000n;
  const allowance = safeFloor > bpsAllowance ? safeFloor : bpsAllowance;
  const expectedMinNetRaw = declaredMinor - allowance;
  const expectedMinNet = expectedMinNetRaw > 0n ? expectedMinNetRaw : 0n;
  return { mismatch: receiptMinor < expectedMinNet, unchecked: false };
}

/** テーブル番号ラベル (checkout description) のサニタイズ。空/非文字列は null。 */
export function sanitizeTable(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().slice(0, ORDER_TABLE_MAX);
  return t.length > 0 ? t : null;
}

/** KV の呼び出し entry を allowlist 復元する。table は注文と同じ sanitizeTable を共有する。 */
export function parseStoredCall(raw: string): StoredCall | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  const table = sanitizeTable(o.table);
  if (
    typeof o.id !== 'string' ||
    o.id.length === 0 ||
    typeof o.handle !== 'string' ||
    o.handle.length === 0 ||
    !table ||
    typeof o.ts !== 'number' ||
    !Number.isFinite(o.ts) ||
    o.ts <= 0
  ) {
    return null;
  }
  return {
    id: o.id.slice(0, 128),
    handle: o.handle.slice(0, 30),
    table,
    ts: Math.floor(o.ts),
  };
}

/** 顧客申告の注文メモ。空/非文字列は除外し、制御文字を落として最大 120 コードポイントに制限する。 */
export function sanitizeOrderMemo(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const chars = [...raw.trim()].filter((ch) => {
    const code = ch.charCodeAt(0);
    return !((code >= 0 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f));
  });
  const memo = chars.slice(0, ORDER_MEMO_MAX).join('');
  return memo.length > 0 ? memo : undefined;
}

export function serializeOrder(o: StoredOrder): string {
  return JSON.stringify(o);
}

/** KV から読んだ生文字列 → StoredOrder (不正は null)。read 時も検証 (KV は untrusted 扱い)。 */
export function parseStoredOrder(raw: string): StoredOrder | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.orderId !== 'string' || o.orderId.length === 0) return null;
  if (typeof o.amount !== 'string' || !DECIMAL_INT.test(o.amount)) return null;
  if (!isTxHashLike(o.txHash)) return null;
  if (typeof o.chainId !== 'number' || !Number.isInteger(o.chainId)) return null;
  const order: StoredOrder = {
    orderId: o.orderId.slice(0, ORDER_ID_MAX),
    items: sanitizeOrderItems(o.items, { preserveStatus: true }),
    table: sanitizeTable(o.table),
    amount: o.amount,
    txHash: o.txHash,
    chainId: o.chainId,
    from: typeof o.from === 'string' ? o.from : '',
    ts: typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : 0,
    fulfilled: o.fulfilled === true,
  };
  // 受取予定時刻 (任意・正の有限数のみ・preorder)。不正は黙って除外 (旧データは未設定=即時)。
  if (typeof o.pickupAt === 'number' && Number.isFinite(o.pickupAt) && o.pickupAt > 0) {
    order.pickupAt = o.pickupAt;
    // 正規化前の指定値 (pickupAt があるときだけ意味を持つ・正の有限数のみ)。
    if (
      typeof o.pickupAtRequested === 'number' && Number.isFinite(o.pickupAtRequested) &&
      o.pickupAtRequested > 0 && o.pickupAtRequested !== o.pickupAt
    ) {
      order.pickupAtRequested = o.pickupAtRequested;
    }
  }
  const customerMemo = sanitizeOrderMemo(o.customerMemo);
  if (customerMemo) order.customerMemo = customerMemo;
  // 厨房の調理済み (true のときだけ保持・旧データは未設定=未完了)。
  if (o.kitchenDone === true) order.kitchenDone = true;
  // お渡し準備完了 (true のときだけ保持・旧データは未設定)。readyAt は ready=true かつ正の有限数のみ
  // (表示用 advisory・ready 無しの readyAt は無意味なので落とす)。
  if (o.ready === true) {
    order.ready = true;
    if (typeof o.readyAt === 'number' && Number.isFinite(o.readyAt) && o.readyAt > 0) {
      order.readyAt = o.readyAt;
    }
  }
  if (o.bindingMissing === true) order.bindingMissing = true;
  if (o.unboundPayment === true) order.unboundPayment = true;
  if (typeof o.bindingDigest === 'string' && /^0x[0-9a-fA-F]{64}$/.test(o.bindingDigest)) order.bindingDigest = o.bindingDigest;
  if (o.amountMismatch === true) order.amountMismatch = true;
  if (o.amountUnchecked === true) order.amountUnchecked = true;
  if (typeof o.discount === 'string' && DECIMAL_INT.test(o.discount) && BigInt(o.discount) > 0n) {
    order.discount = o.discount;
  }
  if (o.feeUncollected === true) {
    order.feeUncollected = true;
    const feeExpectedAmount = parseFeeExpectedAmount(o.feeExpectedAmount);
    if (feeExpectedAmount) {
      order.feeExpectedAmount = feeExpectedAmount;
      const feeExpectedAmountAlt = parseFeeExpectedAmount(
        o.feeExpectedAmountAlt,
      );
      if (
        feeExpectedAmountAlt &&
        BigInt(feeExpectedAmountAlt) === BigInt(feeExpectedAmount) + 1n
      ) {
        order.feeExpectedAmountAlt = feeExpectedAmountAlt;
      }
    }
  }
  return order;
}

// ── 受注フィードの状態更新オペレーション (Phase 3・/api/order/feed POST)。txHash (+ 受付番号と保存時刻) で
//    対象注文を指定し、op で何を変えるかを表す。旧 { txHash, fulfilled } も受理 (後方互換)。 ──
export type OrderFeedOp =
  | { kind: 'fulfill'; value: boolean } // 注文「対応済み」(削除でなくフラグ)
  | { kind: 'itemCooked'; index: number; value: boolean } // 商品別「調理済み」(キッチン)
  | { kind: 'itemServed'; index: number; value: boolean } // 商品別「配膳済み」(ホール)
  | { kind: 'kitchenDone'; value: boolean } // 注文単位「調理済み」(厨房モニター・中間・折りたたみへ)
  | { kind: 'markReady'; value: boolean } // お渡し準備完了 (ホール・顧客通知トリガ・flag ENABLE_ORDER_PICKUP)
  | { kind: 'setTable'; table: string | null }; // テーブル訂正
// ※ ホールの「配膳済み」は専用 op を持たず fulfill (対応済み) を使う (配膳済み=対応済み)。

function isItemIndex(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < ORDER_ITEMS_MAX;
}

/** untrusted な POST body → { txHash, op, identity? } | null。新 {op:...} と旧 {fulfilled} の両方を受理。
 *  identity = body の orderId と ts (どちらの形でも同じ規則)。両方無い = 更新前の画面 (今までどおり txHash だけで指す)・
 *  片方だけ / 形が違う = null (invalid_op)。 */
export function parseOrderFeedOp(
  body: unknown,
): { txHash: string; op: OrderFeedOp; identity?: OrderIdentity } | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (!isTxHashLike(b.txHash)) return null;
  const identity = parseOrderIdentity(b);
  if (identity === 'invalid') return null;
  const op = parseOrderFeedOpBody(b);
  return op ? { txHash: b.txHash, op, ...(identity ? { identity } : {}) } : null;
}

function parseOrderFeedOpBody(b: Record<string, unknown>): OrderFeedOp | null {
  const raw = b.op;
  // 旧 schema: { txHash, fulfilled? } (op 無し) → fulfill op (既定 true)。
  if (raw === undefined) {
    return { kind: 'fulfill', value: b.fulfilled !== false };
  }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  switch (o.kind) {
    case 'fulfill':
      return typeof o.value === 'boolean'
        ? { kind: 'fulfill', value: o.value }
        : null;
    case 'itemCooked':
      return isItemIndex(o.index) && typeof o.value === 'boolean'
        ? { kind: 'itemCooked', index: o.index, value: o.value }
        : null;
    case 'itemServed':
      return isItemIndex(o.index) && typeof o.value === 'boolean'
        ? { kind: 'itemServed', index: o.index, value: o.value }
        : null;
    case 'kitchenDone':
      return typeof o.value === 'boolean'
        ? { kind: 'kitchenDone', value: o.value }
        : null;
    case 'markReady':
      return typeof o.value === 'boolean'
        ? { kind: 'markReady', value: o.value }
        : null;
    case 'setTable':
      // table は **明示的に string か null のみ** 受理 (未指定/数値等の誤入力で既存テーブルを
      // 黙ってクリアしない)。null は意図的なクリア (テイクアウト化)。
      if (o.table !== null && typeof o.table !== 'string') return null;
      return { kind: 'setTable', table: sanitizeTable(o.table) };
    default:
      return null;
  }
}

/** op を純粋適用した新しい StoredOrder を返す (元は不変・変化が無ければ同等値)。nowMs は markReady の
 *  readyAt を刻む server 時刻 (route が Date.now() を注入・純粋性のため引数で受ける)。 */
export function applyOrderOp(
  order: StoredOrder,
  op: OrderFeedOp,
  nowMs?: number,
): StoredOrder {
  switch (op.kind) {
    case 'fulfill':
      return { ...order, fulfilled: op.value };
    case 'kitchenDone':
      return { ...order, kitchenDone: op.value };
    case 'markReady':
      // ready=true で readyAt を server 時刻 (nowMs) で刻む。**既に ready または fulfilled 済なら order を
      // そのまま返す = 冪等/no-op**: ①再クリックで readyAt を再スタンプしない (準備完了時刻は初回確定・
      // CAS も走らない) ②受け渡し済 (fulfilled) を ready に逆行させない — CAS で fulfill が先に勝った後の
      // markReady が ready を立て、後で un-fulfill すると stale な準備完了通知に regress するのを防ぐ
      // (Codex)。false で両方クリア (受取待ち解除)。nowMs 未指定なら既存 readyAt を保つ (表示用 advisory)。
      return op.value
        ? order.ready || order.fulfilled
          ? order
          : { ...order, ready: true, readyAt: nowMs !== undefined ? nowMs : order.readyAt }
        : { ...order, ready: false, readyAt: undefined };
    case 'setTable':
      return { ...order, table: op.table };
    case 'itemCooked':
    case 'itemServed': {
      if (op.index >= order.items.length) return order; // 範囲外は no-op
      const items = order.items.map((it, i) =>
        i !== op.index
          ? it
          : op.kind === 'itemCooked'
            ? { ...it, cooked: op.value }
            : { ...it, served: op.value },
      );
      return { ...order, items };
    }
  }
}

// ── 顧客向け「お渡し準備通知」の状態 (flag ENABLE_ORDER_PICKUP)。/api/order/status が返す coarse な
//    state で、顧客の注文状況ページが「受付済み/調理中/お渡し準備完了/受け渡し済」を出し分ける。 ──
export type OrderPickupState = 'received' | 'preparing' | 'ready' | 'done';

/** 受注の顧客向け状態を導出。優先順: 受け渡し済 (fulfilled) > お渡し準備完了 (ready) > 調理中
 *  (kitchenDone または一部 cooked) > 受付済み。fulfilled が ready より優先 = 受け渡し後は done 表示。 */
export function orderPickupState(order: StoredOrder): OrderPickupState {
  if (order.fulfilled) return 'done';
  if (order.ready) return 'ready';
  if (order.kitchenDone === true || order.items.some((it) => it.cooked === true)) {
    return 'preparing';
  }
  return 'received';
}

const ORDER_PICKUP_RANK: Record<OrderPickupState, number> = { received: 0, preparing: 1, ready: 2, done: 3 };

/** 注文状況の照会 (GET /api/order/status) が返す 1 件を、受注リスト (新しい順) から選ぶ。無ければ null (= 404)。
 *  - 識別子の無い古い pointer (最長 72 時間): 今までと同じ txHash + chainId の最初の一致。下のまとめ読みもしない
 *    (最初の一致が別の注文のことがあり、その注文の写しの状態まで返すと、今までより悪くなる)。
 *  - 識別子のある pointer: 受付番号 + 保存時刻も一致する行を起点にする。同じ txHash の別の注文へは落とさない
 *    (監査 R2-H-04)。起点と**同じ結びつけ (bindingDigest) を持つ行**が渡されたリストの中にあれば、その中で最も
 *    進んだ状態の行を返す (同じ状態なら起点)。同じ注文が 2 行に保存されることがある (保存の応答が失われた後の
 *    送り直し・昇格の失敗の後の再送)。お店がどちらの行を「準備完了」にしても、お客様に届けるため (起点の行だけを
 *    見ると、もう片方への操作が届かない)。bindingDigest は注文の内容と status token から決まる検証済みの値なので、
 *    同じ値を持つ行は、同じ token と同じ注文内容に結びついた行だけ (token を知らない人には作れない)。
 *    結びつけの無い注文 (通常の送金など) は、起点の 1 行だけを見る。 */
export function selectOrderForStatus(
  orders: readonly StoredOrder[],
  loc: { txHash: string; chainId: number; identity?: OrderIdentity },
): StoredOrder | null {
  const txLower = loc.txHash.toLowerCase();
  const sameTx = orders.filter((o) => o.txHash.toLowerCase() === txLower && o.chainId === loc.chainId);
  const identity = loc.identity;
  if (identity === undefined) return sameTx[0] ?? null;
  const target = sameTx.find((o) => orderMatchesIdentity(o, identity));
  if (!target) return null;
  if (target.bindingDigest === undefined) return target;
  let best = target;
  for (const o of sameTx) {
    if (
      o.bindingDigest === target.bindingDigest &&
      ORDER_PICKUP_RANK[orderPickupState(o)] > ORDER_PICKUP_RANK[orderPickupState(best)]
    ) {
      best = o;
    }
  }
  return best;
}
