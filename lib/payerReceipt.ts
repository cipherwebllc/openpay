// 顧客向け「電子レシート / 支払い控え」を支払い側ブラウザの LocalStorage に保存する。
//
// 店舗側の売上履歴 (lib/history.ts / openpay:history:v1) とは **別ストア**。direction:'paid' /
// kind:'payment_receipt' で区別し、顧客が支払いを完了した控えとして /scan に表示する。
// 正式な領収書・税務証憑ではなく支払い確認の補助 (UI 文言は「電子レシート / 支払い控え」)。
//
// サーバ送信なし・秘密情報なし (txHash・アドレス・金額・商品名のみ)。端末のブラウザ scope のみ。
// 設計は lib/history.ts の load/migrate/append/CustomEvent パターンを踏襲 (壊れたデータは drop)。

import { formatUnits, parseUnits } from 'viem';
import { lineItemsDiscountWei } from './discount';
import { safeGet, safeSet } from './storage';
import { logger } from './logger';
import { randomId } from './id';
import { chainNameForId, txExplorerUrl } from './chains';
import {
  entryTotals,
  HISTORY_ASSET_DECIMALS,
  HISTORY_ASSET_DISPLAY,
  type HistoryEntry,
  type HistoryLineItem,
} from './history';
import { displaySymbolFor, type TokenSymbol } from './tokens';
import { lineItemsTax, taxDisplayDecimals, type TaxCategory } from './tax';
import { normalizeInvoiceRegistrationNumber } from './invoice';

export const PAYER_RECEIPTS_STORAGE_KEY = 'openpay:payerReceipts:v1';
export const PAYER_RECEIPTS_CHANGED_EVENT = 'openpay:payer-receipts-changed';
export const PAYER_RECEIPTS_MAX = 200;
export const PAYER_RECEIPT_SCHEMA_VERSION = 1 as const;

export type PayerReceiptStatus = 'confirmed' | 'pending' | 'failed' | 'unknown';

export type PayerReceipt = {
  /** 内部 migration 用 (store した entry は常に LATEST)。 */
  schemaVersion: number;
  /** dedupe 鍵。txHash > userOpHash > ランダム。 */
  receiptId: string;
  receiptNo?: string;
  /** モバイル注文の StoredOrder 束縛キー。receiptNo とは別物。 */
  orderId?: string;
  /** ISO 文字列。 */
  createdAt: string;
  paidAt?: string;
  direction: 'paid';
  kind: 'payment_receipt';
  status: PayerReceiptStatus;
  gatewayTransferSpecHash?: string;
  txHash?: string;
  chainId?: number;
  chainName?: string;
  tokenSymbol: string;
  tokenAddress?: string;
  /** 支払総額 (人間可読 decimal・token 単位)。 */
  amount: string;
  currency: string;
  merchantName?: string;
  /** 店舗が設定したインボイス登録番号 (T + 13 桁・正規化済み)。OpenPay は登録状況を確かめない。 */
  merchantInvoiceNo?: string;
  merchantAddress: string;
  payerAddress?: string;
  paymentMode?: string;
  gasMode?: string;
  /** 共通の売上明細型を再利用 (店舗側 lineItems と同型)。 */
  lineItems?: HistoryLineItem[];
  /** 値引き前の小計 (値引きがあるときは 合計 + 値引き)。 */
  subtotalAmount?: string;
  /** レジの値引きの合計 (token 単位・明細の discount の合計)。値引きの無い控えは省略。 */
  discountAmount?: string;
  totalTaxAmount?: string;
  totalAmount?: string;
  /** 合計 (totalAmount) のうち OpenPay の利用料 (token 単位)。利用料を上乗せして払う経路 (売上の移動・/create#move) だけが
   *  付ける (届く額と利用料を別の項目で残す)。ほかの経路の控えは省略。 */
  feeAmount?: string;
  memo?: string;
  explorerUrl?: string;
  /** 異通貨建て (FX 換算 QR) の元価格。顧客が QR で見た請求建ての金額 / 表示シンボル /
   *  適用レート。settled 金額 (amount) は実支払額のまま、こちらは参考表示。通常決済は省略。 */
  anchorAmount?: string;
  anchorSymbol?: string;
  fxRate?: string;
  sourceRoute?: string;
  locale?: string;
};

export type BuildPayerReceiptInput = {
  gatewayTransferSpecHash?: string;
  txHash?: string | null;
  userOpHash?: string | null;
  chainId?: number;
  asset: TokenSymbol;
  tokenAddress?: string | null;
  /** 支払総額 (人間可読 decimal)。 */
  amount: string;
  merchantAddress: string;
  merchantName?: string | null;
  merchantInvoiceNo?: string | null;
  payerAddress?: string | null;
  paymentMode?: string | null;
  gasMode?: string | null;
  lineItems?: HistoryLineItem[] | null;
  subtotalAmount?: string;
  discountAmount?: string | null;
  totalTaxAmount?: string;
  totalAmount?: string;
  /** 合計のうち OpenPay の利用料 (PayerReceipt.feeAmount)。利用料を上乗せして払う経路だけが渡す。 */
  feeAmount?: string | null;
  memo?: string | null;
  receiptNo?: string | null;
  orderId?: string | null;
  status?: PayerReceiptStatus;
  /** 異通貨建ての元価格 (請求建て金額 / 表示シンボル / レート)。通常決済は省略。 */
  anchorAmount?: string | null;
  anchorSymbol?: string | null;
  fxRate?: string | null;
  sourceRoute?: string;
  locale?: string;
};

const VIRTUAL_FALLBACK_NAME = 'OpenPay payment';

/** lineItems が無い単純送金/旧 QR でも 1 行は出るよう仮想明細を組む。 */
function virtualLineItem(input: BuildPayerReceiptInput): HistoryLineItem {
  return {
    name: input.merchantName?.trim() || VIRTUAL_FALLBACK_NAME,
    quantity: 1,
    unitPrice: input.amount,
    amount: input.amount,
    taxRate: null,
    taxCategory: 'out_of_scope',
    taxAmount: '0',
    memo: null,
  };
}

/** 平坦な input から PayerReceipt を生成 (純関数・now は注入可)。 */
export function buildPayerReceipt(
  input: BuildPayerReceiptInput,
  now: Date = new Date(),
): PayerReceipt {
  const txHash = input.txHash ?? undefined;
  const chainId = input.chainId;
  const lineItems =
    input.lineItems && input.lineItems.length > 0
      ? input.lineItems
      : [virtualLineItem(input)];
  const tokenSymbol = HISTORY_ASSET_DISPLAY[input.asset];
  const iso = now.toISOString();
  return {
    schemaVersion: PAYER_RECEIPT_SCHEMA_VERSION,
    receiptId: input.gatewayTransferSpecHash ? `gateway:${chainId}:${input.gatewayTransferSpecHash.toLowerCase()}` : txHash || input.userOpHash || randomId(),
    gatewayTransferSpecHash: input.gatewayTransferSpecHash,
    receiptNo: input.receiptNo ?? undefined,
    orderId: input.orderId ?? undefined,
    createdAt: iso,
    paidAt: txHash ? iso : undefined,
    direction: 'paid',
    kind: 'payment_receipt',
    status: input.status ?? 'confirmed',
    txHash,
    chainId,
    chainName: chainId != null ? chainNameForId(chainId) : undefined,
    tokenSymbol,
    tokenAddress: input.tokenAddress ?? undefined,
    amount: input.amount,
    currency: tokenSymbol,
    merchantName: input.merchantName?.trim() || undefined,
    merchantInvoiceNo: normalizeInvoiceRegistrationNumber(input.merchantInvoiceNo) ?? undefined,
    merchantAddress: input.merchantAddress,
    payerAddress: input.payerAddress ?? undefined,
    paymentMode: input.paymentMode ?? undefined,
    gasMode: input.gasMode ?? undefined,
    lineItems,
    subtotalAmount: input.subtotalAmount ?? input.totalAmount ?? input.amount,
    ...(input.discountAmount ? { discountAmount: input.discountAmount } : {}),
    totalTaxAmount: input.totalTaxAmount ?? '0',
    totalAmount: input.totalAmount ?? input.amount,
    ...(input.feeAmount ? { feeAmount: input.feeAmount } : {}),
    memo: input.memo?.trim() || undefined,
    explorerUrl:
      chainId != null && txHash ? txExplorerUrl(chainId, txHash) : undefined,
    anchorAmount: input.anchorAmount ?? undefined,
    anchorSymbol: input.anchorSymbol ?? undefined,
    fxRate: input.fxRate ?? undefined,
    sourceRoute: input.sourceRoute,
    locale: input.locale,
  };
}

export type PayerReceiptSaleInput = {
  asset: TokenSymbol;
  /** 支払総額 (人間可読 decimal・商品の請求額 gross)。 */
  gross: string;
  /** 保存された明細 (/checkout・値引きや商品名のある /pay)。無い・空なら単品の 1 行 (single) で組む。 */
  lineItems?: readonly HistoryLineItem[] | null;
  /** 明細の無い単品 QR の 1 行の元。商品名も税率も無ければ行を組まない (buildPayerReceipt の仮想行・対象外)。 */
  single: {
    productName: string | null;
    taxRate: number | null;
    taxCategory: TaxCategory | null;
    memo: string | null;
    /** 商品名が無いときの行の名前 (店名)。 */
    name: string | null;
  };
  /** 行の id の接頭辞 (店舗側履歴の entry.id)。無ければ id の無い行は id を持たない。 */
  idPrefix?: string;
};

export type PayerReceiptSale = {
  lineItems: HistoryLineItem[];
  subtotalAmount: string;
  discountAmount: string | null;
  totalTaxAmount: string;
};

/**
 * 控えの明細と合計欄 (小計・値引き・消費税) を組む。同一チェーンの控え (payerReceiptFromHistoryEntry) と
 * /pay の cross-chain の控えが共有する (経路で控えの形を変えない・第 7 回レビュー F1)。
 *   - 明細があれば各行の通貨と税額を補う。税額は税率ごとに 1 回の端数処理 (lib/tax.ts の lineItemsTax)。
 *   - 明細が無い単品 QR は支払総額の 1 行 (税率・商品名を引き継ぐ。店舗側の entryLineItems は手取り額で組むので
 *     使わない: 店主がガス代を負担すると総額とずれる)。商品名も税率も無ければ [] (仮想行に任せる)。
 *   - 値引き (明細に配った額の合計) があれば 小計 = 支払総額 + 値引き。壊れた値引きは出さない。
 */
export function payerReceiptSale(input: PayerReceiptSaleInput): PayerReceiptSale {
  const { asset, gross, single, idPrefix } = input;
  const decimals = HISTORY_ASSET_DECIMALS[asset];
  const stored = input.lineItems && input.lineItems.length > 0 ? input.lineItems : null;
  const lines: readonly HistoryLineItem[] = stored
    ?? (!single.productName && single.taxRate == null
      ? []
      : [
          {
            name: single.productName || single.name?.trim() || VIRTUAL_FALLBACK_NAME,
            quantity: 1,
            unitPrice: gross,
            amount: gross,
            taxRate: single.taxRate,
            taxCategory: single.taxCategory,
            memo: single.memo,
          },
        ]);
  const { lineTax, totalTax } = lineItemsTax(lines, decimals, taxDisplayDecimals(asset));
  const lineItems = lines.map((li, i) => {
    const id = li.id ?? (idPrefix !== undefined ? `${idPrefix}-${i}` : undefined);
    return { ...li, ...(id !== undefined ? { id } : {}), currency: li.currency ?? asset, taxAmount: lineTax[i] };
  });
  const discountWei = stored ? (lineItemsDiscountWei(stored, decimals) ?? 0n) : 0n;
  return {
    lineItems,
    subtotalAmount: discountWei > 0n ? formatUnits(parseUnits(gross, decimals) + discountWei, decimals) : gross,
    discountAmount: discountWei > 0n ? formatUnits(discountWei, decimals) : null,
    totalTaxAmount: totalTax,
  };
}

/** 店舗側 HistoryEntry (sale 成功 leg) → 顧客向け PayerReceipt 写像。 */
export function payerReceiptFromHistoryEntry(
  entry: HistoryEntry,
  opts: {
    sourceRoute?: string;
    locale?: string;
    orderId?: string;
    /** 控えに出す店名 (店舗側履歴の storeName が空の経路用。履歴・会計 CSV の取引先は変えない)。 */
    merchantName?: string | null;
    invoiceNo?: string | null;
    now?: Date;
  } = {},
): PayerReceipt {
  // 顧客控えの総額は「商品の請求額 (gross sale)」を使う。店主が gas を吸収する gasMode では
  // merchantAmount は gas 控除後の手取りとなり、顧客が支払った商品代金 (= 明細合計 = saleAmount)
  // と一致しない。saleAmount を優先し、無い leg は merchantAmount にフォールバック。
  const grossRaw = entry.saleAmount ?? entry.merchantAmount;
  const grossTotal = /^\d+$/.test(grossRaw)
    ? formatUnits(BigInt(grossRaw), HISTORY_ASSET_DECIMALS[entry.asset])
    : entryTotals(entry).total;
  const sale = payerReceiptSale({
    asset: entry.asset,
    gross: grossTotal,
    lineItems: entry.lineItems,
    single: {
      productName: entry.productName,
      taxRate: entry.taxRate,
      taxCategory: entry.taxCategory,
      memo: entry.memo,
      name: entry.storeName?.trim() || opts.merchantName?.trim() || null,
    },
    idPrefix: entry.id,
  });
  const status: PayerReceiptStatus =
    entry.status === 'success'
      ? 'confirmed'
      : entry.status === 'pending'
        ? 'pending'
        : 'unknown';
  return buildPayerReceipt(
    {
      txHash: entry.txHash,
      userOpHash: entry.userOpHash,
      chainId: entry.chainId,
      asset: entry.asset,
      tokenAddress: entry.tokenAddress,
      amount: grossTotal,
      merchantAddress: entry.merchant,
      merchantName: entry.storeName.trim() || opts.merchantName,
      merchantInvoiceNo: opts.invoiceNo,
      payerAddress: entry.customer,
      paymentMode: entry.payMode,
      gasMode: entry.gasMode,
      ...sale,
      totalAmount: grossTotal,
      memo: entry.memo,
      receiptNo: entry.receiptNo,
      orderId: opts.orderId,
      status,
      // 異通貨建ては元価格 (anchor) を顧客控えにも反映 (HistoryRow と同じ表示資産)。
      anchorAmount: entry.anchorAmount,
      anchorSymbol: entry.anchorSymbol ? displaySymbolFor(entry.anchorSymbol) : null,
      fxRate: entry.fxRateUsdcJpy,
      sourceRoute: opts.sourceRoute,
      locale: opts.locale,
    },
    opts.now,
  );
}

// --- ストア (LocalStorage) ----------------------------------------------------

function isValidLineItems(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  // 描画 / CSV で無ガードに参照する必須フィールドを型まで検証し、破損データ
  // (quantity/unitPrice/amount 欠落) が undefined のまま表示・出力されるのを防ぐ。
  return value.every((li) => {
    if (li === null || typeof li !== 'object') return false;
    const o = li as Record<string, unknown>;
    return (
      typeof o.name === 'string' &&
      typeof o.quantity === 'number' &&
      typeof o.unitPrice === 'string' &&
      typeof o.amount === 'string' &&
      (o.discount === undefined || typeof o.discount === 'string')
    );
  });
}

// status の許容値 (PayerReceiptStatus と同期 — satisfies が乖離をコンパイルエラー化する)。
// 許容外 status は描画側の STATUS_BADGE_CLASS / STATUS_I18N_KEY 引きが undefined になり
// className 崩れ・t(undefined) throw を起こすため、validator で drop する
// (direction/kind と同じ厳格度)。
const VALID_RECEIPT_STATUSES: ReadonlySet<string> = new Set([
  'confirmed',
  'pending',
  'failed',
  'unknown',
] satisfies PayerReceiptStatus[]);

// 値引きの合計 (discountAmount) は、明細に配った額の合計・小計 − 合計 と一致するときだけ読む (壊れた保存値で
// インボイス欄の横に違う値引き額を出さない)。
function isConsistentDiscount(r: Record<string, unknown>): boolean {
  const decimals = r.currency === 'JPYC' ? 18 : r.currency === 'USDC' ? 6 : null;
  if (decimals === null || typeof r.discountAmount !== 'string' || !/^\d+(\.\d+)?$/.test(r.discountAmount)) return false;
  let discount: bigint;
  try {
    discount = parseUnits(r.discountAmount, decimals);
  } catch {
    return false;
  }
  const lines = lineItemsDiscountWei(r.lineItems as HistoryLineItem[] | undefined, decimals);
  if (lines === null || lines !== discount || discount <= 0n) return false;
  if (typeof r.subtotalAmount === 'string' && typeof r.totalAmount === 'string') {
    try {
      return parseUnits(r.subtotalAmount, decimals) === parseUnits(r.totalAmount, decimals) + discount;
    } catch {
      return false;
    }
  }
  return true;
}

function isValidReceipt(value: unknown): value is PayerReceipt {
  if (value === null || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (r.schemaVersion !== PAYER_RECEIPT_SCHEMA_VERSION) return false;
  if (typeof r.receiptId !== 'string' || r.receiptId.length === 0) return false;
  if (r.direction !== 'paid' || r.kind !== 'payment_receipt') return false;
  if (typeof r.status !== 'string' || !VALID_RECEIPT_STATUSES.has(r.status)) return false;
  if (typeof r.createdAt !== 'string') return false;
  if (typeof r.tokenSymbol !== 'string') return false;
  if (typeof r.amount !== 'string') return false;
  if (typeof r.merchantAddress !== 'string') return false;
  if (r.orderId !== undefined && typeof r.orderId !== 'string') return false;
  // 任意の txHash / chainId も型まで確かめる。壊れた保存値 (数の txHash 等) が控えの照合 (hash の小文字化) や
  // Explorer リンクで例外を投げ、控えを出す画面全体を落とす波及を断つ (読めない控えは保存のとき元の位置で残す)。
  if (r.txHash != null && typeof r.txHash !== 'string') return false;
  if (r.chainId != null && (typeof r.chainId !== 'number' || !Number.isFinite(r.chainId))) return false;
  if (r.lineItems !== undefined && !isValidLineItems(r.lineItems)) return false;
  if (r.discountAmount !== undefined && !isConsistentDiscount(r)) return false;
  if (r.feeAmount !== undefined && typeof r.feeAmount !== 'string') return false;
  return true;
}

// 現状 v1 単独。schemaVersion 欠落は v1 とみなして救済し、LATEST 以外 (未来/未知) は
// 移行手段が無いので読込結果から除外 (保存時は保持)。v2 時は v1→v2 の変換ステップを追加する。
function migrateToLatest(value: unknown): PayerReceipt | null {
  if (value === null || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  const version =
    typeof r.schemaVersion === 'number' ? r.schemaVersion : PAYER_RECEIPT_SCHEMA_VERSION;
  if (version !== PAYER_RECEIPT_SCHEMA_VERSION) return null;
  const normalized = { ...r, schemaVersion: PAYER_RECEIPT_SCHEMA_VERSION };
  return isValidReceipt(normalized) ? normalized : null;
}

type StoredReceiptItem = { raw: unknown; receipt: PayerReceipt | null };

// 保持した未知項目の再読込が Sentry の警告・quota 消費へ繰り返し波及しないよう、ページ内で一度だけ通知。
let hasWarnedUnreadableEntries = false;

function loadPayerReceiptItems(): StoredReceiptItem[] {
  const raw = safeGet<unknown>(PAYER_RECEIPTS_STORAGE_KEY, []);
  if (!Array.isArray(raw)) {
    logger.warn('payerReceipts.load.not-array', { actual: typeof raw });
    return [];
  }
  const items: StoredReceiptItem[] = [];
  let invalid = 0;
  for (const item of raw) {
    const migrated = migrateToLatest(item);
    if (migrated === null) invalid += 1;
    // 読込除外が無関係な控えの書込で永久削除へ波及しないよう、不明項目も元の位置で保持。
    items.push({ raw: item, receipt: migrated });
  }
  if (invalid > 0 && !hasWarnedUnreadableEntries) {
    hasWarnedUnreadableEntries = true;
    logger.warn('payerReceipts.load.unreadable-entries-preserved', { invalid, kept: items.length - invalid });
  }
  return items;
}

export function loadPayerReceipts(): PayerReceipt[] {
  return loadPayerReceiptItems().flatMap(({ receipt }) => receipt === null ? [] : [receipt]);
}

function savePayerReceiptItems(items: StoredReceiptItem[]): void {
  safeSet(PAYER_RECEIPTS_STORAGE_KEY, items.map(({ raw, receipt }) => receipt ?? raw));
}

function broadcastChange(): void {
  window.dispatchEvent(new Event(PAYER_RECEIPTS_CHANGED_EVENT));
}

export function appendPayerReceipt(receipt: PayerReceipt): void {
  if (typeof window === 'undefined') return;
  const current = loadPayerReceiptItems();
  // 同一 receiptId (= 同一 tx) は基本 no-op で dedupe する。ただし relay/gasless が
  // pending (txHash あり) で先に保存した控えに対し、後続で同一 tx の confirmed/failed
  // が来た場合のみ **既存 entry を昇格** (pending → confirmed/failed) して保存・broadcast
  // する。StrictMode 二重発火・再描画は同一 status なので引き続き no-op (昇格しない)。
  // downgrade 方向 (例: confirmed → pending) や既存が non-pending の再 append も no-op。
  // 未知 schema の receiptId は解釈せず保持する。rollback 中に同じ支払いを再記帳すると、
  // roll-forward 後に重複表示されうる既知の制約がある (未知データを推測で削除しない)。
  const idx = current.findIndex((item) => item.receipt?.receiptId === receipt.receiptId);
  const existing = current[idx]?.receipt;
  if (existing) {
    const isPromotion =
      existing.status === 'pending' &&
      (receipt.status === 'confirmed' || receipt.status === 'failed');
    const gatewayDetails = existing.gatewayTransferSpecHash && !existing.txHash && receipt.txHash &&
      receipt.gatewayTransferSpecHash === existing.gatewayTransferSpecHash;
    if (!isPromotion && !gatewayDetails) return;
    const next = [...current];
    next[idx] = {
      ...current[idx],
      receipt: {
        ...existing,
        ...(gatewayDetails ? { txHash: receipt.txHash, explorerUrl: receipt.explorerUrl } : {}),
        status: receipt.status,
        paidAt: receipt.paidAt ?? existing.paidAt,
      },
    };
    savePayerReceiptItems(next);
    broadcastChange();
    return;
  }
  const next = [{ raw: receipt, receipt }, ...current];
  const trimmed =
    next.length > PAYER_RECEIPTS_MAX ? next.slice(0, PAYER_RECEIPTS_MAX) : next;
  savePayerReceiptItems(trimmed);
  broadcastChange();
}

/** Enrich only an existing receipt; background recovery must not create a new payment success. */
export function backfillGatewayPayerReceipt(chainId: number, transferSpecHash: string, txHash: string): void {
  if (typeof window === 'undefined') return;
  const items = loadPayerReceiptItems();
  const item = items.find((r) => r.receipt?.receiptId === `gateway:${chainId}:${transferSpecHash.toLowerCase()}`);
  if (!item?.receipt || item.receipt.txHash === txHash) return;
  // Finalized backfill may replace a pre-finality receipt hash after a reorg; never append a second receipt.
  item.receipt = { ...item.receipt, txHash, explorerUrl: txExplorerUrl(chainId, txHash) };
  savePayerReceiptItems(items);
  broadcastChange();
}

/** 控えが指す tx (chainId と hash)。hash は大小文字を区別しない (表記の違いだけで別の tx と見なさない)。 */
export type PayerReceiptTxRef = { chainId: number; txHash: string };

export function payerReceiptHasTx(r: PayerReceipt, tx: PayerReceiptTxRef): boolean {
  return r.chainId === tx.chainId && r.txHash?.toLowerCase() === tx.txHash.toLowerCase();
}

/**
 * pending 控えの status を on-chain 確定結果で昇格する。対象 receipt が存在し
 * status==='pending' のときのみ status を更新して保存・broadcast し、保存できたら true を返す。
 * 不在 (読めない場合を含む) / 既に non-pending / 保存できなかった場合は false。reconcile
 * (lib/payerReceiptReconcile.ts) が on-chain receipt と突き合わせて呼ぶ。
 * tx を渡したら、ストアの控えがその tx を指しているときだけ昇格する (照会の間に控えの tx hash が付け替わったら、
 * 古い tx の結果を新しい tx の控えに書かない)。
 */
export function promotePayerReceiptStatus(
  receiptId: string,
  status: 'confirmed' | 'failed',
  tx?: PayerReceiptTxRef,
): boolean {
  if (typeof window === 'undefined') return false;
  const current = loadPayerReceiptItems();
  const idx = current.findIndex((item) => item.receipt?.receiptId === receiptId);
  const existing = current[idx]?.receipt;
  if (existing?.status !== 'pending') return false;
  if (tx && !payerReceiptHasTx(existing, tx)) return false;
  const next = [...current];
  next[idx] = { ...current[idx], receipt: { ...existing, status } };
  savePayerReceiptItems(next);
  broadcastChange();
  // 保存できたかは読み直して確かめる。safeSet は書き込みの失敗を投げずに握るので、ここで無条件に true を返すと
  // 呼び出し側 (控えの照合) が「保存した」と思い込み、pending のまま照合をやめてしまう (偽成功・掟 13)。
  return loadPayerReceipts().some(
    (r) => r.receiptId === receiptId && r.status === status && (!tx || payerReceiptHasTx(r, tx)),
  );
}

export function removePayerReceipt(receiptId: string): void {
  if (typeof window === 'undefined') return;
  const current = loadPayerReceiptItems();
  const next = current.filter((item) => item.receipt?.receiptId !== receiptId);
  if (next.length === current.length) return;
  savePayerReceiptItems(next);
  broadcastChange();
}

export function clearPayerReceipts(): void {
  if (typeof window === 'undefined') return;
  safeSet(PAYER_RECEIPTS_STORAGE_KEY, []);
  broadcastChange();
}
