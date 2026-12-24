// 支払い控えの表示と出力 (日時・合計欄の行・コピー文・JSON・CSV)。控えの保存 (lib/payerReceipt.ts) は支払いのフォームが初めから
// 読むので、支払いの後か控えの一覧でだけ要るこちらは別の module に置く (First Load JS の予算)。payerReceipt.ts から再 export しない。

import { buildCsv } from './csv';
import type { HistoryLineItem } from './history';
import { invoiceLookupUrl, invoiceReceiptView, type InvoiceRate, type InvoiceReceiptView } from './invoice';
import type { PayerReceipt } from './payerReceipt';

// --- 出力 (コピー / JSON / CSV) ------------------------------------------------

/** ISO 文字列をロケール表示に整形 (copy / CSV / 詳細 / 一覧で共有)。空は '—'・日時として読めない値はそのまま。 */
export function formatReceiptDateTime(
  iso: string | undefined,
  locale?: string,
): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(locale === 'en' ? 'en-US' : 'ja-JP');
}

/** タックスが計上されている (内税 > 0) か。小計/税額行の表示要否に使う。 */
export function payerReceiptHasTax(r: PayerReceipt): r is PayerReceipt & { totalTaxAmount: string } {
  return !!r.totalTaxAmount && r.totalTaxAmount !== '0';
}

export type PayerReceiptSummaryRow =
  | { kind: 'subtotal' | 'discount' | 'tax' | 'total'; amount: string }
  | { kind: 'invoiceGroup'; rate: InvoiceRate; total: string; tax: string };

/**
 * 控えの合計欄の行 (画面 PayerReceiptDetail とコピー文が共有する。出し分けはここだけ・第 7 回レビュー F20)。
 *   1. 値引きがある → 小計 (値引き前・保存されていれば) → 値引き。以下の税率ごとの額・合計は値引き後。
 *   2. インボイス欄を出せる → 税率ごとの税込合計と消費税額 (円・税率ごとに 1 回の端数処理)。消費税の合計
 *      (totalTaxAmount) は並べない (修正前に保存された控えは行ごとに丸めた合計で、同じ控えで数字が食い違うため)。
 *   3. それ以外で税額がある → 小計 (値引きの無いときだけ。値引きがあれば 1 で出した) → 消費税。税額 0 は合計だけ。
 *   4. 合計 (支払総額)。
 */
export function payerReceiptSummaryRows(
  r: PayerReceipt,
  invoice: InvoiceReceiptView | null = invoiceReceiptView(r),
): PayerReceiptSummaryRow[] {
  const rows: PayerReceiptSummaryRow[] = [];
  if (r.discountAmount) {
    if (r.subtotalAmount) rows.push({ kind: 'subtotal', amount: r.subtotalAmount });
    rows.push({ kind: 'discount', amount: r.discountAmount });
  }
  if (invoice) {
    for (const g of invoice.groups) rows.push({ kind: 'invoiceGroup', rate: g.rate, total: g.total, tax: g.tax });
  } else if (payerReceiptHasTax(r)) {
    if (r.subtotalAmount && !r.discountAmount) rows.push({ kind: 'subtotal', amount: r.subtotalAmount });
    rows.push({ kind: 'tax', amount: r.totalTaxAmount });
  }
  rows.push({ kind: 'total', amount: r.totalAmount ?? r.amount });
  return rows;
}

/** レシート控えのプレーンテキスト (コピー用)。 */
export function payerReceiptCopyText(r: PayerReceipt, locale?: string): string {
  const en = locale === 'en';
  const lines: string[] = [];
  lines.push(en ? 'OpenPay payment receipt' : 'OpenPay 電子レシート');
  lines.push('');
  if (r.receiptNo) lines.push(`${en ? 'Receipt no.' : 'レシート番号'}：${r.receiptNo}`);
  lines.push(`${en ? 'Date' : '日時'}：${formatReceiptDateTime(r.paidAt ?? r.createdAt, locale)}`);
  if (r.merchantName) lines.push(`${en ? 'Merchant' : '店舗'}：${r.merchantName}`);
  const invoice = invoiceReceiptView(r);
  if (invoice) {
    lines.push(`${en ? 'Registration no.' : '登録番号'}：${invoice.registrationNumber}`);
  }
  lines.push('');
  for (const li of r.lineItems ?? []) {
    const reduced = invoice && li.taxRate === 8 ? ' ※' : '';
    lines.push(`${li.name} x ${li.quantity}${reduced}    ${li.amount} ${r.currency}`);
  }
  lines.push('');
  // 合計欄 (小計 → 値引き → 税率ごと | 消費税 → 合計)。出し分けは画面と共有 (payerReceiptSummaryRows)。
  for (const row of payerReceiptSummaryRows(r, invoice)) {
    lines.push(summaryRowCopyLine(row, r.currency, en));
  }
  if (invoice?.hasReducedRate) {
    lines.push(en ? '※ Reduced tax rate (8%) item' : '※ は軽減税率 (8%) の対象です');
  }
  // 異通貨建て: 元価格 (請求建て) を併記し、顧客が QR で見た価格を控えに残す。
  if (r.anchorAmount && r.anchorSymbol) {
    lines.push(
      `${en ? 'Original price' : '元の価格'}：${r.anchorAmount} ${r.anchorSymbol} ≈ ${r.totalAmount ?? r.amount} ${r.currency}`,
    );
    // 通貨単位は詳細表示の i18n fxRateLine (ja「{rate} 円」/ en「¥{rate}」) と揃える
    // (単位を欠くと第三者に渡した控えでレートの分母通貨が曖昧になる)。
    if (r.fxRate) {
      lines.push(en ? `Rate：1 USDC = ¥${r.fxRate}` : `レート：1 USDC = ${r.fxRate} 円`);
    }
  }
  lines.push('');
  lines.push(
    `${en ? 'Payment' : '支払い方法'}：${r.currency}${r.chainName ? ` / ${r.chainName}` : ''}`,
  );
  if (r.txHash) lines.push(`${en ? 'Tx hash' : '取引hash'}：${r.txHash}`);
  lines.push(`${en ? 'Merchant wallet' : '店舗ウォレット'}：${r.merchantAddress}`);
  if (r.payerAddress) lines.push(`${en ? 'Payer wallet' : '顧客ウォレット'}：${r.payerAddress}`);
  if (invoice) {
    // 画面の免責と同じ前提を、コピーして共有した先にも残す (未確認の番号を確認済みに見せない)。
    lines.push('');
    lines.push(
      en
        ? 'The registration number is set by the shop; OpenPay does not check the registration. The date and time come from the device used to pay.'
        : '登録番号は店舗が設定した値で、OpenPay は登録状況を確かめていません。日時はお支払いに使った端末の時刻です。',
    );
    lines.push(`${en ? 'Check' : '確認'}：${invoiceLookupUrl(invoice.registrationNumber)}`);
  }
  return lines.join('\n');
}

function summaryRowCopyLine(row: PayerReceiptSummaryRow, currency: string, en: boolean): string {
  switch (row.kind) {
    case 'subtotal':
      return `${en ? 'Subtotal' : '小計'}：${row.amount} ${currency}`;
    case 'discount':
      return `${en ? 'Discount' : '値引き'}：−${row.amount} ${currency}`;
    case 'tax':
      return `${en ? 'Tax' : '消費税'}：${row.amount} ${currency}`;
    case 'total':
      return `${en ? 'Total' : '合計'}：${row.amount} ${currency}`;
    case 'invoiceGroup':
      if (row.rate === 0) {
        return `${en ? 'Tax-exempt / out of scope' : '非課税・対象外'}：${row.total} ${currency}`;
      }
      return en
        ? `${row.rate}% items：${row.total} ${currency} (incl. consumption tax ¥${row.tax})`
        : `${row.rate}% 対象：${row.total} ${currency}（うち消費税 ${row.tax} 円）`;
  }
}

/** JSON エクスポート (レシートそのまま・秘密情報なし)。インボイス欄を出せる控えは税率別の集計も添える
 *  (税率ごとの対価と消費税額はインボイスの記載事項。修正前に保存された控えの行の taxAmount は行ごとに丸めた値で、
 *  足しても税率ごとの 1 回の端数処理と合わないことがある)。 */
export function payerReceiptToJson(r: PayerReceipt): string {
  const invoice = invoiceReceiptView(r);
  return JSON.stringify(invoice ? { ...r, invoice } : r, null, 2);
}

const CSV_HEADER: readonly string[] = [
  '日時',
  'レシート番号',
  '取引Hash',
  'チェーン',
  '通貨',
  '商品名',
  '数量',
  '単価',
  '明細金額',
  '税率(%)',
  '税額',
  '合計',
  'メモ',
  // レジの値引き (この行に配った額)。値引きの無い控えは空欄。
  '値引き',
];

function receiptRows(r: PayerReceipt): string[][] {
  const base = (li: HistoryLineItem): string[] => [
    formatReceiptDateTime(r.paidAt ?? r.createdAt, r.locale),
    r.receiptNo ?? '',
    r.txHash ?? '',
    r.chainName ?? (r.chainId != null ? String(r.chainId) : ''),
    r.currency,
    li.name,
    String(li.quantity),
    li.unitPrice,
    li.amount,
    li.taxRate != null ? String(li.taxRate) : '',
    li.taxAmount ?? '',
    r.totalAmount ?? r.amount,
    li.memo ?? r.memo ?? '',
    li.discount ?? '',
  ];
  return (r.lineItems ?? []).map(base);
}

/** 1 レシートの明細 CSV (1 商品 1 行・UTF-8 BOM)。 */
export function payerReceiptCsv(r: PayerReceipt): string {
  return buildCsv([CSV_HEADER, ...receiptRows(r)]);
}

/** ダウンロード用ファイル名の幹: openpay-receipt-<receiptNo|receiptId|日付>。 */
function receiptFileStem(r: PayerReceipt, now: Date): string {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate(),
  ).padStart(2, '0')}`;
  const id = (r.receiptNo ?? r.receiptId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  return `openpay-receipt-${id || stamp}`;
}

export function payerReceiptCsvFilename(r: PayerReceipt, now: Date = new Date()): string {
  return `${receiptFileStem(r, now)}.csv`;
}

export function payerReceiptJsonFilename(r: PayerReceipt, now: Date = new Date()): string {
  return `${receiptFileStem(r, now)}.json`;
}
