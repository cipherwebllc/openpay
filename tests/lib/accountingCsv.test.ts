import { describe, it, expect } from 'vitest';
import { convert, codeToString } from 'encoding-japanese';
import {
  ACCOUNTING_MAX_ROWS,
  toAccountingCsv,
  accountingCsvFilename,
  type AccountingFormat,
} from '@/lib/accountingCsv';
import { encodeShiftJis } from '@/lib/sjis';
import { CSV_BOM, CSV_NEWLINE } from '@/lib/csv';
import type { HistoryEntry } from '@/lib/history';

// テスト用: Shift_JIS バイト列 → 文字列 (encodeShiftJis の逆変換)。
function decodeShiftJis(bytes: Uint8Array): string {
  return codeToString(convert(Array.from(bytes), 'UNICODE', 'SJIS'));
}

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    schemaVersion: 4,
    id: Math.random().toString(36),
    ts: Date.parse('2026-06-15T12:00:00+09:00'),
    flow: 'batch',
    status: 'success',
    chainId: 137,
    chainSlug: 'polygon',
    asset: 'jpyc',
    tokenAddress: '0xToken',
    payMode: 'gasless',
    gasMode: 'customer',
    merchant: '0xMerchant',
    merchantAmount: '1000000000000000000000', // 1000 JPYC
    customer: '0xCustomer',
    feeReceiver: '0xFee',
    feeAmount: '0',
    txHash: `0x${'d'.repeat(64)}`,
    userOpHash: null,
    blockNumber: '1',
    errorMessage: null,
    storeName: '',
    note: '',
    provider: null,
    circlePaymasterAddress: null,
    circlePaymasterNetUsdc: null,
    circleVerification: null,
    saleAmount: null,
    networkFeeEquivalent: null,
    feeBreakdownVersion: 1,
    anchorAmount: null,
    anchorSymbol: null,
    fxRateUsdcJpy: null,
    productName: null,
    memo: null,
    taxRate: null,
    taxCategory: null,
    receiptNo: null,
    lineItems: null,
    ...overrides,
  };
}

function parseRows(csv: string): string[][] {
  return csv
    .slice(CSV_BOM.length)
    .split(CSV_NEWLINE)
    .filter((l) => l.length > 0)
    .map((l) => l.split(','));
}

const JPYC = entry({ asset: 'jpyc', merchantAmount: '1000000000000000000000' }); // → 1000円
const USDC_ANCHOR = entry({
  asset: 'usdc',
  merchantAmount: '6400000',
  saleAmount: '7000000', // anchor 円額と二重適用しないことを既存期待値で固定
  anchorAmount: '1500',
  anchorSymbol: 'jpyc',
  fxRateUsdcJpy: '156.32',
}); // → 1500円 (exact)
const USDC_PLAIN = entry({
  asset: 'usdc',
  merchantAmount: '6400000',
  anchorAmount: null,
}); // → 6.4*rate (approx)
const REVERTED = entry({ status: 'reverted' });
const FEE_LEG = entry({ flow: 'standard-fee', status: 'success' });
const ERRORED = entry({ status: 'error' });

// このファイル自身は TZ を変更せず、起動プロセスから引き継ぐ。
// CI の JST date regressions step は TZ=America/Los_Angeles を明示する。
// ローカルでも TZ=UTC / TZ=America/Los_Angeles を起動前に指定すること:
// JST ホストでは、ローカル日付への退行をこれらの期待値だけでは検出できない。
describe.each<{ format: AccountingFormat; dateColumn: number; header: boolean; sep: string }>([
  { format: 'freee', dateColumn: 1, header: true, sep: '-' },
  { format: 'yayoi', dateColumn: 3, header: false, sep: '/' },
  { format: 'mf', dateColumn: 1, header: true, sep: '/' },
  { format: 'yayoi-native', dateColumn: 3, header: false, sep: '/' },
])('JST regression: $format', ({ format, dateColumn, header, sep }) => {
  it.each([
    ['2026-09-30T14:59:59.999Z', '2026-09-30'],
    ['2026-09-30T15:00:00.000Z', '2026-10-01'],
    ['2026-09-30T15:30:00.000Z', '2026-10-01'],
    ['2026-09-30T23:30:00.000Z', '2026-10-01'],
    ['2026-10-01T00:00:00.000Z', '2026-10-01'],
    ['2026-12-31T15:00:00.000Z', '2027-01-01'],
    ['2026-02-28T15:00:00.000Z', '2026-03-01'],
  ])('%s の仕訳日は %s (税区分別の全行)', (instant, expected) => {
    const sale = entry({
      ts: Date.parse(instant),
      lineItems: [
        { name: '食品', quantity: 1, unitPrice: '400', amount: '400', taxRate: 8, taxCategory: 'taxable_8', memo: null },
        { name: '雑貨', quantity: 1, unitPrice: '600', amount: '600', taxRate: 10, taxCategory: 'taxable_10', memo: null },
      ],
    });
    const original = structuredClone(sale);
    const result = toAccountingCsv([sale], { format, usdcJpy: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const csv = result.csv.startsWith(CSV_BOM) ? result.csv.slice(CSV_BOM.length) : result.csv;
    const rows = csv.split(CSV_NEWLINE).filter(Boolean).map((row) => row.split(','));
    const dates = rows.slice(header ? 1 : 0).map((row) => row[dateColumn]);
    expect(dates).toEqual(Array(2).fill(expected.replaceAll('-', sep)));
    expect(sale).toEqual(original);
  });

  it('ファイル名も JST の暦日', () => {
    expect(accountingCsvFilename(format, new Date('2026-12-31T15:00:00Z'))).toBe(
      `openpay-${format}-2027-01-01.csv`,
    );
  });
});

describe('toAccountingCsv: freee 形式', () => {
  it('店舗負担手数料は saleAmount (gross) で出力し standard-fee leg は除外', () => {
    const grossSale = entry({
      merchantAmount: '990000000000000000000',
      saleAmount: '1000000000000000000000',
    });
    const feeLeg = entry({
      flow: 'standard-fee',
      merchantAmount: '10000000000000000000',
      saleAmount: null,
    });
    const r = toAccountingCsv([grossSale, feeLeg], {
      format: 'freee',
      usdcJpy: undefined,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rowCount).toBe(1);
    expect(parseRows(r.csv)[1][4]).toBe('1000');
  });

  it('ヘッダ + income-success のみ (status フィルタ非依存で revert/error/手数料を除外)', () => {
    const r = toAccountingCsv(
      [JPYC, USDC_ANCHOR, USDC_PLAIN, REVERTED, FEE_LEG, ERRORED],
      { format: 'freee', usdcJpy: 150 },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rowCount).toBe(3); // 売上 3 件のみ
    expect(r.approxCount).toBe(1); // USDC_PLAIN
    const rows = parseRows(r.csv);
    expect(rows[0]).toEqual([
      '収支区分',
      '発生日',
      '勘定科目',
      '税区分',
      '金額',
      '取引先',
      '備考',
    ]);
    // 金額 (列 idx 4) は整数円: 1000 / 1500 / 960
    expect(rows[1][0]).toBe('収入');
    expect(rows[1][1]).toBe('2026-06-15');
    expect(rows[1][4]).toBe('1000'); // JPYC 1:1
    expect(rows[2][4]).toBe('1500'); // USDC + anchor (exact)
    expect(rows[3][4]).toBe('960'); // 6.4 * 150 approx
    // 備考
    expect(rows[2][6]).toContain('元:1500 JPYC');
    expect(rows[3][6]).toContain('概算@150');
    expect(rows[1][6]).toContain('JPYC/polygon');
  });

  it('rate-unavailable: USDC 無 anchor + レート無で中断', () => {
    const r = toAccountingCsv([USDC_PLAIN], { format: 'freee', usdcJpy: undefined });
    expect(r).toEqual({ ok: false, reason: 'rate-unavailable', blockingRowCount: 1 });
  });

  it('anchor 付き USDC はレート無でも ok (anchor で exact)', () => {
    const r = toAccountingCsv([USDC_ANCHOR], { format: 'freee', usdcJpy: undefined });
    expect(r.ok).toBe(true);
    if (r.ok) expect(parseRows(r.csv)[1][4]).toBe('1500');
  });

  it('no-rows: income 行が無い → no-rows', () => {
    const r = toAccountingCsv([REVERTED, FEE_LEG, ERRORED], {
      format: 'freee',
      usdcJpy: 150,
    });
    expect(r).toEqual({ ok: false, reason: 'no-rows' });
  });

  it('too-many-rows: 5000 超で中断', () => {
    const many = Array.from({ length: 5001 }, () => JPYC);
    const r = toAccountingCsv(many, { format: 'freee', usdcJpy: 150 });
    expect(r).toEqual({ ok: false, reason: 'too-many-rows', rowCount: 5001 });
  });
});

describe('toAccountingCsv: 弥生 形式 (仕訳・25列・ヘッダ無し)', () => {
  it('借方 売掛金 / 貸方 売上高 の 1 仕訳・日付 YYYY/MM/DD・25 列', () => {
    const r = toAccountingCsv([JPYC], { format: 'yayoi', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    expect(rows).toHaveLength(1); // ヘッダ無し・1 仕訳
    const row = rows[0];
    expect(row).toHaveLength(25);
    expect(row[0]).toBe('2000'); // 識別フラグ
    expect(row[3]).toBe('2026/06/15'); // 取引日付
    expect(row[4]).toBe('売掛金'); // 借方勘定科目
    expect(row[8]).toBe('1000'); // 借方金額
    expect(row[10]).toBe('売上高'); // 貸方勘定科目
    expect(row[14]).toBe('1000'); // 貸方金額
    expect(row[24]).toBe('no'); // 調整
  });
});

describe('toAccountingCsv: charset', () => {
  it('freee/yayoi/mf は UTF-8 (BOM 付き)・yayoi-native は Shift_JIS (BOM 無し)', () => {
    for (const format of ['freee', 'yayoi', 'mf'] as const) {
      const r = toAccountingCsv([JPYC], { format, usdcJpy: 150 });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.charset).toBe('utf-8');
      expect(r.csv.startsWith(CSV_BOM)).toBe(true);
    }
    const ynative = toAccountingCsv([JPYC], { format: 'yayoi-native', usdcJpy: 150 });
    expect(ynative.ok).toBe(true);
    if (!ynative.ok) return;
    expect(ynative.charset).toBe('shift_jis');
    expect(ynative.csv.startsWith(CSV_BOM)).toBe(false); // UTF-8 BOM を含まない
  });
});

describe('toAccountingCsv: マネーフォワード 形式 (仕訳帳・ヘッダ付き・複式)', () => {
  it('ヘッダ + 借方売掛金/貸方売上高・日付 YYYY/MM/DD・金額は両建て整数円', () => {
    const r = toAccountingCsv([JPYC, USDC_ANCHOR], { format: 'mf', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rowCount).toBe(2);
    const rows = parseRows(r.csv);
    expect(rows[0][0]).toBe('取引No');
    expect(rows[0]).toContain('借方勘定科目');
    expect(rows[0]).toContain('貸方勘定科目');
    expect(rows[0]).toHaveLength(15);
    const row = rows[1];
    expect(row[0]).toBe('1'); // 取引No
    expect(row[1]).toBe('2026/06/15'); // 取引日
    expect(row[2]).toBe('売掛金'); // 借方勘定科目
    expect(row[6]).toBe('1000'); // 借方金額(円) = JPYC 1:1
    expect(row[8]).toBe('売上高'); // 貸方勘定科目
    expect(row[12]).toBe('1000'); // 貸方金額(円)
    expect(rows[2][6]).toBe('1500'); // USDC + anchor (exact)
    expect(rows[2][14]).toContain('元:1500 JPYC'); // 摘要
  });

  it('income-only (status フィルタ非依存で revert/error/手数料を除外)', () => {
    const r = toAccountingCsv([JPYC, REVERTED, FEE_LEG, ERRORED], {
      format: 'mf',
      usdcJpy: 150,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.rowCount).toBe(1);
  });
});

describe('toAccountingCsv: 弥生ネイティブ (Shift_JIS round-trip)', () => {
  it('Shift_JIS エンコード → デコードで日本語列が保たれる (25列・ヘッダ無し)', async () => {
    const r = toAccountingCsv([JPYC], { format: 'yayoi-native', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const bytes = await encodeShiftJis(r.csv);
    const back = decodeShiftJis(bytes);
    expect(back).toContain('売掛金');
    expect(back).toContain('売上高');
    expect(back).toContain('課税売上込10%');
    expect(back).toContain('2026/06/15');
    // 25 列・ヘッダ無し (yayoi と同一レイアウト) を round-trip 後も維持
    const cols = back.split(CSV_NEWLINE).filter((l) => l.length > 0)[0].split(',');
    expect(cols).toHaveLength(25);
    expect(cols[0]).toBe('2000');
  });
});

describe('取引先 / 備考 のエッジケース', () => {
  it('storeName 空 → 取引先は customer にフォールバック (freee)', () => {
    const e = entry({ asset: 'jpyc', storeName: '', customer: '0xCustomerAddr' });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(parseRows(r.csv)[1][5]).toBe('0xCustomerAddr'); // 取引先 列
  });

  it('storeName が formula injection (=cmd) → CSV defang (先頭 single quote)', () => {
    const e = entry({ asset: 'jpyc', storeName: '=HYPERLINK("evil")' });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // escapeCsvCell が = 始まりを 'で無害化 + カンマ含むので quote
    expect(r.csv).toContain('"\'=HYPERLINK(""evil"")"');
  });

  it('5000 行ちょうどは ok (上限内・境界)', () => {
    const r = toAccountingCsv(Array.from({ length: 5000 }, () => JPYC), {
      format: 'freee',
      usdcJpy: 150,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.rowCount).toBe(5000);
  });
});

// E14 (第 7 回レビュー): 混在税率の取引は税区分ごとに 2 行へ分かれる。会計ソフトが弾くのは
// 書き出した行数なので、取引 (entry) 数ではなく実際の仕訳行数 (ヘッダ除く) で上限を判定する
// (会計明細CSV の lineItemsCsv と同じ基準)。
describe('toAccountingCsv: 上限は税区分分割後の仕訳行数で判定 (E14)', () => {
  const MIXED = entry({
    lineItems: [
      { name: '食品', quantity: 1, unitPrice: '400', amount: '400', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      { name: '雑貨', quantity: 1, unitPrice: '600', amount: '600', taxRate: 10, taxCategory: 'taxable_10', memo: null },
    ],
  });
  const formats: AccountingFormat[] = ['freee', 'yayoi', 'mf', 'yayoi-native'];

  it.each(formats)('%s: 2501 取引 (= 5002 仕訳行) は too-many-rows・rowCount は行数', (format) => {
    const r = toAccountingCsv(
      Array.from({ length: ACCOUNTING_MAX_ROWS / 2 + 1 }, () => MIXED),
      { format, usdcJpy: 150 },
    );
    expect(r).toEqual({ ok: false, reason: 'too-many-rows', rowCount: ACCOUNTING_MAX_ROWS + 2 });
  });

  it.each(formats)('%s: 2500 取引 (= 5000 仕訳行ちょうど) は ok', (format) => {
    const r = toAccountingCsv(
      Array.from({ length: ACCOUNTING_MAX_ROWS / 2 }, () => MIXED),
      { format, usdcJpy: 150 },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // ok 時の rowCount は従来どおり取引件数 (書き出した仕訳行はヘッダを除き 5000 行)。
    expect(r.rowCount).toBe(ACCOUNTING_MAX_ROWS / 2);
    const body = r.csv.startsWith(CSV_BOM) ? r.csv.slice(CSV_BOM.length) : r.csv;
    const lines = body.split(CSV_NEWLINE).filter(Boolean);
    const header = format === 'freee' || format === 'mf' ? 1 : 0;
    expect(lines.length - header).toBe(ACCOUNTING_MAX_ROWS);
  });
});

describe('accountingCsvFilename', () => {
  it('openpay-{format}-YYYY-MM-DD.csv', () => {
    const d = new Date('2026-06-03T12:00:00+09:00');
    expect(accountingCsvFilename('freee', d)).toBe('openpay-freee-2026-06-03.csv');
    expect(accountingCsvFilename('yayoi', d)).toBe('openpay-yayoi-2026-06-03.csv');
    expect(accountingCsvFilename('mf', d)).toBe('openpay-mf-2026-06-03.csv');
    expect(accountingCsvFilename('yayoi-native', d)).toBe(
      'openpay-yayoi-native-2026-06-03.csv',
    );
  });
});

describe('toAccountingCsv: v5 税区分出し分け + 摘要 enrich (非破壊)', () => {
  it('freee: taxCategory で税区分を出し分け + 商品名/管理番号/メモを備考へ', () => {
    const e = entry({
      taxCategory: 'taxable_8',
      taxRate: 8,
      productName: 'コーヒー',
      receiptNo: 'R-1',
      memo: 'イベント',
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    expect(rows[1][3]).toBe('課税売上8%（軽）'); // 税区分列
    expect(rows[1][6]).toContain('コーヒー'); // 備考: 商品名
    expect(rows[1][6]).toContain('No:R-1'); // 備考: 管理番号
    expect(rows[1][6]).toContain('イベント'); // 備考: メモ
  });

  it('freee: taxCategory 未指定 (旧データ) は従来どおり 課税売上10%', () => {
    const r = toAccountingCsv([entry()], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(parseRows(r.csv)[1][3]).toBe('課税売上10%');
  });

  it('弥生: 貸方税区分 (idx 13) を taxCategory で出し分け', () => {
    const r = toAccountingCsv([entry({ taxCategory: 'tax_free' })], {
      format: 'yayoi',
      usdcJpy: 150,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(parseRows(r.csv)[0][13]).toBe('非課税売上'); // 弥生はヘッダ無し → rows[0]=データ
  });

  it('MF: 貸方税区分を taxCategory で出し分け', () => {
    const r = toAccountingCsv([entry({ taxCategory: 'out_of_scope' })], {
      format: 'mf',
      usdcJpy: 150,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    const idx = rows[0].indexOf('貸方税区分');
    expect(rows[1][idx]).toBe('対象外');
  });
});

describe('toAccountingCsv: 複数商品カート (摘要サマリ + 代表税区分)', () => {
  // REM-22: 混在税率は税区分グループ別に分割するようセマンティクスを更新
  // (旧: 単一行・代表税区分=既存デフォルト → 新: 税区分別に分割・合計 === entry yen)。
  it('freee 摘要に「商品 x数量」を列挙・混在税率は税区分別に分割', () => {
    const e = entry({
      // entry yen = 1000 (default merchantAmount), 明細比率 1000:3000 = 1:3 → 250 + 750
      lineItems: [
        { name: 'コーヒー', quantity: 2, unitPrice: '500', amount: '1000', taxRate: 10, taxCategory: 'taxable_10', memo: null },
        { name: 'Tシャツ', quantity: 1, unitPrice: '3000', amount: '3000', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    // ヘッダ + 2 分割行
    expect(rows).toHaveLength(3);
    expect(rows[1][6]).toContain('コーヒー x2'); // 備考は同一 entry の全行に同じサマリ
    expect(rows[1][6]).toContain('Tシャツ x1');
    expect(rows[2][6]).toContain('コーヒー x2');
    // 税区分は出現順 (taxable_10 → taxable_8)
    expect(rows[1][3]).toBe('課税売上10%');
    expect(rows[2][3]).toBe('課税売上8%（軽）');
    // 金額: 1:3 按分 → 250 + 750・合計 === entry yen (1000)
    expect(rows[1][4]).toBe('250');
    expect(rows[2][4]).toBe('750');
    expect(Number(rows[1][4]) + Number(rows[2][4])).toBe(1000);
    // 分割識別子 (取込側が同一取引と分かるように)
    expect(rows[1][6]).toContain('税区分別 1/2');
    expect(rows[2][6]).toContain('税区分別 2/2');
  });

  it('全行同一税率なら代表税区分は其れ (軽減8%)', () => {
    const e = entry({
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '100', amount: '100', taxRate: 8, taxCategory: 'taxable_8', memo: null },
        { name: 'B', quantity: 1, unitPrice: '200', amount: '200', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(parseRows(r.csv)[1][3]).toBe('課税売上8%（軽）');
  });

  it('明細 6 件以上 → 摘要は 5 件まで + 「ほか」', () => {
    const li = (n: number) => ({
      name: `P${n}`, quantity: 1, unitPrice: '1', amount: '1',
      taxRate: 10, taxCategory: 'taxable_10' as const, memo: null,
    });
    const e = entry({ lineItems: [li(1), li(2), li(3), li(4), li(5), li(6)] });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const bikou = parseRows(r.csv)[1][6];
    expect(bikou).toContain('P5 x1');
    expect(bikou).toContain('ほか');
    expect(bikou).not.toContain('P6 x1');
  });

  it('明細の税区分が全 null → entry.taxCategory に倒す (代表値)', () => {
    const e = entry({
      taxCategory: 'tax_free',
      lineItems: [
        { name: 'X', quantity: 1, unitPrice: '1', amount: '1', taxRate: null, taxCategory: null, memo: null },
      ],
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(parseRows(r.csv)[1][3]).toBe('非課税売上');
  });
});

// REM-22: 混在税率カートの仕訳行を税区分グループ別に分割 (8% 分が 10% で申告される事故防止)。
// 不変条件: グループ yen 合計 === エントリ yen (largest-remainder 法で円整数配分)。
describe('toAccountingCsv: 混在税率の税区分グループ別分割 (REM-22)', () => {
  // 10% 1000円 + 8% 500円 = 1500円 (JPYC)・比率 1000:500 = 2:1 → 1000 + 500
  const MIXED_1500 = entry({
    merchantAmount: '1500000000000000000000', // 1500 JPYC → yv.yen = 1500
    lineItems: [
      { name: 'A', quantity: 1, unitPrice: '1000', amount: '1000', taxRate: 10, taxCategory: 'taxable_10', memo: null },
      { name: 'B', quantity: 1, unitPrice: '500', amount: '500', taxRate: 8, taxCategory: 'taxable_8', memo: null },
    ],
  });

  it.each(['freee', 'yayoi'] as const)('E6: %s already apportions fee-deducted mixed-tax sales over gross lines', (format) => {
    const e = entry({
      merchantAmount: '3880000000000000000000',
      saleAmount: '4000000000000000000000',
      lineItems: [
        { name: 'A', quantity: 2, unitPrice: '500', amount: '1000', taxRate: 10, taxCategory: 'taxable_10', memo: null },
        { name: 'B', quantity: 1, unitPrice: '3000', amount: '3000', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const result = toAccountingCsv([e], { format, usdcJpy: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rows = parseRows(result.csv).slice(format === 'freee' ? 1 : 0);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r[format === 'freee' ? 4 : 14])).toEqual(['1000', '3000']);
    expect(rows.map((r) => r[format === 'freee' ? 3 : 13])).toEqual(format === 'freee'
      ? ['課税売上10%', '課税売上8%（軽）']
      : ['課税売上込10%', '課税売上込8%(軽)']);
  });

  it.each(['freee', 'yayoi'] as const)('レジの値引き: %s は値引き後の税区分ごとの額 (588・392) に分ける', (format) => {
    const e = entry({
      merchantAmount: '980000000000000000000',
      saleAmount: '980000000000000000000',
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '600', amount: '600', taxRate: 10, taxCategory: 'taxable_10', memo: null, discount: '12' },
        { name: 'B', quantity: 1, unitPrice: '400', amount: '400', taxRate: 8, taxCategory: 'taxable_8', memo: null, discount: '8' },
      ],
    });
    const result = toAccountingCsv([e], { format, usdcJpy: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rows = parseRows(result.csv).slice(format === 'freee' ? 1 : 0);
    expect(rows.map((r) => r[format === 'freee' ? 4 : 14])).toEqual(['588', '392']);
  });

  it('壊れた値引き (10 進でない 0x10) は按分の重みに使わず、取引を 1 行のまま出す', () => {
    const e = entry({
      merchantAmount: '190000000000000000000',
      saleAmount: '190000000000000000000',
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '100', amount: '100', taxRate: 10, taxCategory: 'taxable_10', memo: null, discount: '0x10' },
        { name: 'B', quantity: 1, unitPrice: '100', amount: '100', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const result = toAccountingCsv([e], { format: 'freee', usdcJpy: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parseRows(result.csv).slice(1)).toHaveLength(1);
  });

  // Number は '0x10' を 16、'-100' を -100、'1e2' を 100 と読む。按分の重みに入れると、ほかの税区分の額まで変わる。
  // (空文字は今までどおり 0 と読む = この一覧に入れない)
  it.each(['0x10', '-100', '1e2', ' 100', '+100', '100.'])('壊れた明細金額 (%j) は按分の重みに使わず、取引を 1 行のまま出す', (amount) => {
    const e = entry({
      merchantAmount: '200000000000000000000',
      saleAmount: '200000000000000000000',
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '100', amount, taxRate: 10, taxCategory: 'taxable_10', memo: null },
        { name: 'B', quantity: 1, unitPrice: '100', amount: '100', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const result = toAccountingCsv([e], { format: 'freee', usdcJpy: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const rows = parseRows(result.csv).slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0][4]).toBe('200');
  });

  it('freee: 2 行に分割・合計 === エントリ yen・各行の税区分ラベルが正しい', () => {
    const r = toAccountingCsv([MIXED_1500], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    expect(rows).toHaveLength(3); // ヘッダ + 2 分割行
    expect(rows[1][3]).toBe('課税売上10%');
    expect(rows[2][3]).toBe('課税売上8%（軽）');
    expect(rows[1][4]).toBe('1000');
    expect(rows[2][4]).toBe('500');
    expect(Number(rows[1][4]) + Number(rows[2][4])).toBe(1500); // 不変条件
  });

  it('弥生: 2 仕訳に分割・伝票No 連番・貸方税区分 (idx 13) と金額が正しい', () => {
    const r = toAccountingCsv([MIXED_1500], { format: 'yayoi', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv); // ヘッダ無し
    expect(rows).toHaveLength(2);
    expect(rows[0][1]).toBe('1'); // 伝票No (分割行も独立連番)
    expect(rows[1][1]).toBe('2');
    expect(rows[0][13]).toBe('課税売上込10%');
    expect(rows[1][13]).toBe('課税売上込8%(軽)');
    // 借方金額(8) / 貸方金額(14) ともグループ yen
    expect(rows[0][8]).toBe('1000');
    expect(rows[0][14]).toBe('1000');
    expect(rows[1][8]).toBe('500');
    expect(Number(rows[0][14]) + Number(rows[1][14])).toBe(1500);
  });

  it('MF: 2 仕訳に分割・取引No 連番・貸方税区分と金額が正しい', () => {
    const r = toAccountingCsv([MIXED_1500], { format: 'mf', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv); // ヘッダ付き
    expect(rows).toHaveLength(3);
    const taxIdx = rows[0].indexOf('貸方税区分');
    const creditIdx = rows[0].indexOf('貸方金額(円)');
    expect(rows[1][0]).toBe('1'); // 取引No 連番
    expect(rows[2][0]).toBe('2');
    expect(rows[1][taxIdx]).toBe('課税売上10%');
    expect(rows[2][taxIdx]).toBe('課税売上8%(軽)');
    expect(rows[1][creditIdx]).toBe('1000');
    expect(rows[2][creditIdx]).toBe('500');
    expect(Number(rows[1][creditIdx]) + Number(rows[2][creditIdx])).toBe(1500);
  });

  it('按分丸め: 割り切れない 1:2 (total 1000) → 333 + 667 で合計厳密一致', () => {
    // 1000 * 1/3 = 333.33 → floor 333、1000 * 2/3 = 666.67 → floor 666、余り 1 を
    // 剰余の大きい group2 (0.67) へ → 333 + 667。
    const e = entry({
      merchantAmount: '1000000000000000000000', // 1000 JPYC
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '1000', amount: '1000', taxRate: 10, taxCategory: 'taxable_10', memo: null },
        { name: 'B', quantity: 1, unitPrice: '2000', amount: '2000', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    expect(rows[1][4]).toBe('333');
    expect(rows[2][4]).toBe('667');
    expect(Number(rows[1][4]) + Number(rows[2][4])).toBe(1000); // 不変条件
  });

  it('明細に金額情報が欠ける混在 entry → 単一行 fallback (按分不能)', () => {
    const e = entry({
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '1000', amount: '1000', taxRate: 10, taxCategory: 'taxable_10', memo: null },
        { name: 'B', quantity: 1, unitPrice: 'x', amount: 'abc', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    expect(rows).toHaveLength(2); // ヘッダ + 単一行
    expect(rows[1][3]).toBe('課税売上10%'); // 混在 → representativeTaxCategory = entry default
    expect(rows[1][4]).toBe('1000'); // entry yen そのまま
  });

  it('全行同一実効税区分 (8%) → 従来どおり 1 行 (回帰フェンス)', () => {
    const e = entry({
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '100', amount: '100', taxRate: 8, taxCategory: 'taxable_8', memo: null },
        { name: 'B', quantity: 1, unitPrice: '200', amount: '200', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: 150 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    expect(rows).toHaveLength(2);
    expect(rows[1][3]).toBe('課税売上8%（軽）');
    expect(rows[1][6]).not.toContain('税区分別'); // 単一なので分割識別子は付かない
  });

  it('USDC+anchor (exact) の混在 entry でも分割合計 === yv.yen', () => {
    // yv.yen = anchor 1500 (exact・レート非依存)。明細は販売建て (USDC) だが比率按分で
    // 通貨単位は約分される (1000:500 = 2:1 → 1000 + 500)。
    const e = entry({
      asset: 'usdc',
      merchantAmount: '6400000', // 6.4 USDC (受領額・按分には使わない)
      anchorAmount: '1500',
      anchorSymbol: 'jpyc',
      fxRateUsdcJpy: '156.32',
      lineItems: [
        { name: 'A', quantity: 1, unitPrice: '10', amount: '1000', currency: 'usdc', taxRate: 10, taxCategory: 'taxable_10', memo: null },
        { name: 'B', quantity: 1, unitPrice: '5', amount: '500', currency: 'usdc', taxRate: 8, taxCategory: 'taxable_8', memo: null },
      ],
    });
    const r = toAccountingCsv([e], { format: 'freee', usdcJpy: undefined });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const rows = parseRows(r.csv);
    expect(rows).toHaveLength(3);
    expect(rows[1][3]).toBe('課税売上10%');
    expect(rows[2][3]).toBe('課税売上8%（軽）');
    expect(rows[1][4]).toBe('1000');
    expect(rows[2][4]).toBe('500');
    expect(Number(rows[1][4]) + Number(rows[2][4])).toBe(1500); // === yv.yen (anchor)
  });
});
