// 会計明細CSV: 1 商品 (lineItem) 1 行のエクスポート (クライアント完結・記帳補助)。
//
// 会計仕訳CSV (accountingCsv) は 1 取引 1 行で税区分を 1 つしか持てないため、混在税率の
// 行別税額は表現できない。こちらは entryLineItems で 1 商品 1 行に展開し、行別の税率/税区分/
// 税額を出す (会計ソフトへの取込補助)。会計ソフトそのものではなく、最終的な会計処理は
// 会計ソフト・税理士側で確認する前提。
//
// 対象: 収入売上 (isIncomeSaleEntry)。明細の無い entry (productName も無い legacy) は
// 取引合計のみの 1 行にフォールバックし、income tx を取りこぼさない。

import { ACCOUNTING_MAX_ROWS, buildCsv } from './csv';
import { tokyoDateKey, tokyoTimestamp } from './shopTime';
import { isIncomeSaleEntry } from './historyFilters';
import { taxCategoryShortLabel } from './tax';
import {
  entryLineItems,
  entryTotals,
  HISTORY_ASSET_DISPLAY,
  type HistoryEntry,
  type HistoryLineItem,
} from './history';

const HEADER: readonly string[] = [
  '日時(JST)',
  '管理番号',
  '取引Hash',
  'チェーン',
  '通貨',
  '商品名',
  '数量',
  '単価',
  '明細金額',
  '税率(%)',
  '税区分',
  '税額',
  '取引合計',
  'メモ',
  // レジの値引きのうち、この行に配った額 (明細金額は値引き前・税額は値引き後の行額から)。値引きの無い行は空欄。
  '値引き',
];

// 明細の額 (amount・discount) の形: 符号・指数・16 進のない 10 進数。
const AMOUNT_RE = /^\d+(\.\d+)?$/;

/**
 * 明細 1 行の税込額 (= 明細CSV の「明細金額」列 li.amount を数値化したもの)。
 * OpenPay は内税前提なので li.amount が税込額そのもの。非数値 (壊れた LocalStorage 値) は
 * null を返し、呼出側が「金額情報を欠く行」と判定できるようにする (仕訳CSV の按分可否判定に
 * 使う。二重実装を避けるため accountingCsv はこれを共有する)。
 */
export function lineItemGrossAmount(li: HistoryLineItem): number | null {
  // 10 進の 0 以上の数だけを額として読む (discount と同じ形)。Number は '0x10' を 16、'-5' を -5 と読むので、
  // そのまま通すと壊れた行が税率ごとの按分の重みに入り、ほかの行の配分まで変える。合わない行は「金額情報を欠く行」。
  // 空文字は今までどおり 0 と読む (履歴の作り手が、額の欠けた明細に入れる値。0 円の行として出す動きを変えない)。
  if (li.amount !== '' && !AMOUNT_RE.test(li.amount)) return null;
  const n = Number(li.amount);
  return Number.isFinite(n) ? n : null;
}

/**
 * 明細 1 行の実際の請求額 (= 税込額 − この行に配ったレジの値引き)。値引きの無い行は lineItemGrossAmount と同じ。
 * 仕訳 CSV・履歴 CSV が取引の円額を行・税区分へ按分するときの重み (値引き後の税率ごとの対価に揃える)。
 */
export function lineItemChargedAmount(li: HistoryLineItem): number | null {
  const gross = lineItemGrossAmount(li);
  if (gross === null) return null;
  if (li.discount === undefined) return gross;
  // 10 進でない値 ('0x10' 等を Number が数に読むのを含む) は「金額情報を欠く行」にして按分しない。
  if (typeof li.discount !== 'string' || !AMOUNT_RE.test(li.discount)) return null;
  const d = Number(li.discount);
  return Number.isFinite(d) && d <= gross ? gross - d : null;
}

function rowsForEntry(e: HistoryEntry): string[][] {
  const totals = entryTotals(e);
  const items = entryLineItems(e);
  const ts = tokyoTimestamp(e.ts);
  const txHash = e.txHash ?? '';
  const receiptNo = e.receiptNo ?? '';
  // 明細が無い (商品情報なし legacy) → 取引合計のみの 1 行で取りこぼさない。
  if (items.length === 0) {
    return [
      [
        ts,
        receiptNo,
        txHash,
        e.chainSlug,
        HISTORY_ASSET_DISPLAY[e.asset],
        '',
        '',
        '',
        totals.total,
        '',
        '',
        '',
        totals.total,
        e.memo ?? '',
        '',
      ],
    ];
  }
  return items.map((li) => [
    ts,
    receiptNo,
    txHash,
    e.chainSlug,
    HISTORY_ASSET_DISPLAY[li.currency ?? e.asset],
    li.name,
    String(li.quantity),
    li.unitPrice,
    li.amount,
    li.taxRate != null ? String(li.taxRate) : '',
    taxCategoryShortLabel(li.taxCategory ?? null),
    li.taxAmount ?? '',
    totals.total,
    li.memo ?? '',
    li.discount ?? '',
  ]);
}

export type LineItemsCsvResult =
  | { ok: true; csv: string; rowCount: number }
  | { ok: false; reason: 'no-rows' }
  | { ok: false; reason: 'too-many-rows'; rowCount: number };

export function toLineItemsCsv(
  entries: ReadonlyArray<HistoryEntry>,
): LineItemsCsvResult {
  const income = entries.filter(isIncomeSaleEntry);
  if (income.length === 0) return { ok: false, reason: 'no-rows' };
  const dataRows = income.flatMap(rowsForEntry);
  // 仕訳CSV と同じ取込上限。明細CSV は 1 entry が複数行に展開されるため、entry 数ではなく
  // 実際に書き出す行数で判定する (会計ソフト側が弾くのは行数)。
  if (dataRows.length > ACCOUNTING_MAX_ROWS) {
    return { ok: false, reason: 'too-many-rows', rowCount: dataRows.length };
  }
  return {
    ok: true,
    csv: buildCsv([HEADER, ...dataRows]),
    rowCount: dataRows.length,
  };
}

export function lineItemsCsvFilename(now: Date = new Date()): string {
  return `openpay-line-items-${tokyoDateKey(now.getTime())}.csv`;
}
