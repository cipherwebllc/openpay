// 受注リレーの純ロジック (lib/orderRelay.ts) を実コードで検証。
// KV キー / txHash 判定 / 申告明細サニタイズ / 直列化・復元 (untrusted な KV 値の検証込み)。

import { describe, it, expect } from 'vitest';
import {
  orderListKey,
  callListKey,
  orderUsedKey,
  isTxHashLike,
  parseFeeExpectedAmount,
  sanitizeOrderItems,
  sanitizeOrderMemo,
  sanitizeTable,
  serializeOrder,
  parseStoredOrder,
  parseStoredCall,
  parseOrderFeedOp,
  applyOrderOp,
  orderPickupState,
  parseOrderStatusPointer,
  parseOrderIdentity,
  orderIdentityOf,
  orderMatchesIdentity,
  orderRowKey,
  orderFeedTarget,
  selectOrderForStatus,
  ORDER_ITEMS_MAX,
  ORDER_ITEM_QTY_MAX,
  ORDER_ITEM_NAME_MAX,
  ORDER_TABLE_MAX,
  ORDER_MEMO_MAX,
  ORDER_DONE_TTL_SEC,
  ORDER_PENDING_TTL_SEC,
  ORDER_LIST_TTL_SEC,
  declaredItemsTotalMinor,
  evaluateOrderAmount,
  orderDeadlineKey,
  uncookedItemTotals,
  type StoredOrder,
} from '@/lib/orderRelay';

const TX = `0x${'a'.repeat(64)}`;
const JPYC = 10n ** 18n;

function order(over: Partial<StoredOrder> = {}): StoredOrder {
  return {
    orderId: 'oid-1',
    items: [{ name: 'ブレンド', qty: 2, price: '500' }],
    table: 'テーブル 7',
    amount: '1000000000000000000', // 1 JPYC (minor units)
    txHash: TX,
    chainId: 137,
    from: '0x1111111111111111111111111111111111111111',
    ts: 1_700_000_000_000,
    fulfilled: false,
    ...over,
  };
}

describe('orderRelay: KV キー', () => {
  it('orderListKey は受取アドレスを小文字化', () => {
    expect(orderListKey('0xABCdef0000000000000000000000000000000000')).toBe(
      'order:list:0xabcdef0000000000000000000000000000000000',
    );
  });
  it('orderUsedKey は chainId + txHash 小文字 (merchant/items は含めない=1決済1注文)', () => {
    expect(orderUsedKey(137, `0x${'A'.repeat(64)}`)).toBe(`order:used:137:0x${'a'.repeat(64)}`);
  });
  it('callListKey は受取アドレスを小文字化', () => {
    expect(callListKey('0xABCdef0000000000000000000000000000000000')).toBe(
      'order:call:0xabcdef0000000000000000000000000000000000',
    );
  });
  it('done マーカーの寿命は 7 日 (30 分の受理窓 + 24h の agent 予約 + 72h の受注リストを大きく上回る・C10/R6)', () => {
    expect(ORDER_DONE_TTL_SEC).toBe(7 * 24 * 60 * 60);
    expect(ORDER_DONE_TTL_SEC).toBeGreaterThan(ORDER_LIST_TTL_SEC);
    expect(ORDER_DONE_TTL_SEC).toBeGreaterThan(24 * 60 * 60); // AGENT_RESERVATION_TTL_SEC (server-only module なので値を直書き)
    expect(ORDER_DONE_TTL_SEC).toBeGreaterThan(ORDER_PENDING_TTL_SEC);
  });
});

describe('orderRelay: staff call sanitize', () => {
  it('StoredCall を allowlist 復元し table に既存 sanitizeTable を適用', () => {
    expect(
      parseStoredCall(
        JSON.stringify({ id: 'c1', handle: 'coffee', table: '  12  ', ts: 123 }),
      ),
    ).toEqual({ id: 'c1', handle: 'coffee', table: '12', ts: 123 });
    expect(parseStoredCall('{bad')).toBeNull();
    expect(parseStoredCall(JSON.stringify({ id: 'c1', handle: 'coffee', table: '', ts: 123 }))).toBeNull();
  });
});

describe('orderRelay: uncookedItemTotals', () => {
  it('注文が空なら空配列', () => {
    expect(uncookedItemTotals([])).toEqual([]);
  });

  it('複数注文の未調理品を name ごとに合算し、調理済みを除外', () => {
    const orders = [
      order({
        items: [
          { name: '唐揚げ', qty: 2, price: '300' },
          { name: '味噌汁', qty: 4, price: '100', cooked: true },
        ],
      }),
      order({
        items: [
          { name: '唐揚げ', qty: 3, price: '300' },
          { name: '味噌汁', qty: 1, price: '100' },
        ],
      }),
    ];

    expect(uncookedItemTotals(orders)).toEqual([
      { name: '唐揚げ', qty: 5 },
      { name: '味噌汁', qty: 1 },
    ]);
  });

  it('qty 降順、同数なら name 昇順で並べる', () => {
    const totals = uncookedItemTotals([
      order({
        items: [
          { name: 'B', qty: 2, price: '1' },
          { name: 'C', qty: 3, price: '1' },
          { name: 'A', qty: 2, price: '1' },
        ],
      }),
    ]);

    expect(totals).toEqual([
      { name: 'C', qty: 3 },
      { name: 'A', qty: 2 },
      { name: 'B', qty: 2 },
    ]);
  });
});

describe('orderRelay: orderDeadlineKey', () => {
  it('pickupAt があれば受取予定時刻を返す', () => {
    expect(orderDeadlineKey(order({ ts: 1_700_000_000_000, pickupAt: 1_700_003_600_000 }))).toBe(
      1_700_003_600_000,
    );
  });

  it('pickupAt がなければ受信時刻を返し、ts 不明は最後尾キーにする', () => {
    expect(orderDeadlineKey(order({ ts: 1_700_000_000_000 }))).toBe(1_700_000_000_000);
    expect(orderDeadlineKey(order({ ts: 0 }))).toBe(Number.MAX_SAFE_INTEGER);
    expect(orderDeadlineKey(order({ ts: -1 }))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('店頭/事前注文の混在を締切順にし、同キーの入力順は安定して維持する', () => {
    const sameDeadline = 1_700_003_600_000;
    const orders = [
      order({ orderId: 'PREORDER-A', ts: 1_700_000_100_000, pickupAt: sameDeadline }),
      order({ orderId: 'UNKNOWN', ts: 0 }),
      order({ orderId: 'WALK-IN', ts: 1_700_000_000_000 }),
      order({ orderId: 'PREORDER-B', ts: 1_700_000_200_000, pickupAt: sameDeadline }),
    ];

    expect(
      [...orders].sort((a, b) => orderDeadlineKey(a) - orderDeadlineKey(b)).map((o) => o.orderId),
    ).toEqual(['WALK-IN', 'PREORDER-A', 'PREORDER-B', 'UNKNOWN']);
  });
});

describe('orderRelay: isTxHashLike', () => {
  it('0x + 64 hex のみ true', () => {
    expect(isTxHashLike(TX)).toBe(true);
    expect(isTxHashLike(`0x${'a'.repeat(63)}`)).toBe(false); // 短い
    expect(isTxHashLike(`${'a'.repeat(64)}`)).toBe(false); // 0x 無し
    expect(isTxHashLike(123)).toBe(false);
    expect(isTxHashLike(undefined)).toBe(false);
  });
});

describe('orderRelay: parseFeeExpectedAmount', () => {
  it('正の uint256 decimal を canonical 化し、不正・0・範囲外を拒否', () => {
    expect(parseFeeExpectedAmount('00030')).toBe('30');
    expect(parseFeeExpectedAmount('0')).toBeUndefined();
    expect(parseFeeExpectedAmount('-1')).toBeUndefined();
    expect(parseFeeExpectedAmount('1.0')).toBeUndefined();
    expect(parseFeeExpectedAmount(30)).toBeUndefined();
    expect(parseFeeExpectedAmount((1n << 256n).toString())).toBeUndefined();
  });
});

describe('orderRelay: sanitizeOrderItems (申告明細・改ざん耐性)', () => {
  it('有効な明細を整形 (name trim・qty 整数・price 十進)', () => {
    expect(
      sanitizeOrderItems([{ name: '  水  ', qty: 3, price: '100' }]),
    ).toEqual([{ name: '水', qty: 3, price: '100' }]);
  });
  it('名前空 / qty 非正 / price 不正は除外 or 空 price', () => {
    expect(sanitizeOrderItems([{ name: '', qty: 1, price: '1' }])).toEqual([]); // 名前必須
    expect(sanitizeOrderItems([{ name: 'x', qty: 0, price: '1' }])).toEqual([]); // qty>0
    expect(sanitizeOrderItems([{ name: 'x', qty: -2, price: '1' }])).toEqual([]);
    expect(sanitizeOrderItems([{ name: 'x', qty: 2, price: 'abc' }])).toEqual([
      { name: 'x', qty: 2, price: '' }, // 不正 price は空 (行は残す)
    ]);
  });
  it('qty は floor (小数は切り捨て)', () => {
    expect(sanitizeOrderItems([{ name: 'x', qty: 2.9, price: '1' }])[0].qty).toBe(2);
  });
  it('qty は ORDER_ITEM_QTY_MAX に clamp', () => {
    expect(sanitizeOrderItems([{ name: 'x', qty: ORDER_ITEM_QTY_MAX + 1, price: '1' }])[0].qty).toBe(
      ORDER_ITEM_QTY_MAX,
    );
  });
  it('非配列は空配列', () => {
    expect(sanitizeOrderItems('x')).toEqual([]);
    expect(sanitizeOrderItems(null)).toEqual([]);
    expect(sanitizeOrderItems({ name: 'x' })).toEqual([]);
  });
  it('件数は ORDER_ITEMS_MAX で打ち切り・名前は長さ clamp', () => {
    const many = Array.from({ length: ORDER_ITEMS_MAX + 5 }, () => ({ name: 'x', qty: 1, price: '1' }));
    expect(sanitizeOrderItems(many)).toHaveLength(ORDER_ITEMS_MAX);
    const long = sanitizeOrderItems([{ name: 'あ'.repeat(ORDER_ITEM_NAME_MAX + 10), qty: 1, price: '1' }]);
    expect(long[0].name.length).toBe(ORDER_ITEM_NAME_MAX);
  });
});

describe('orderRelay: declaredItemsTotalMinor', () => {
  it('major-unit decimal price を minor units へ厳密変換して qty 分を合算', () => {
    expect(
      declaredItemsTotalMinor(
        [
          { name: 'A', qty: 2, price: '500.5' },
          { name: 'B', qty: 1, price: '0.25' },
        ],
        18,
      ),
    ).toBe(1001n * JPYC + JPYC / 4n);
  });

  it('price 空/不正は null', () => {
    expect(declaredItemsTotalMinor([{ name: 'A', qty: 1, price: '' }], 18)).toBeNull();
    expect(declaredItemsTotalMinor([{ name: 'A', qty: 1, price: '1e3' }], 18)).toBeNull();
  });

  it('fraction が decimals を超える場合は truncate せず null', () => {
    expect(declaredItemsTotalMinor([{ name: 'A', qty: 1, price: '1.1234567' }], 6)).toBeNull();
  });

  it('sanitize 後の clamp qty で合計でき、範囲外 qty は null', () => {
    const sanitized = sanitizeOrderItems([
      { name: 'A', qty: ORDER_ITEM_QTY_MAX + 100, price: '1' },
    ]);
    expect(sanitized[0].qty).toBe(ORDER_ITEM_QTY_MAX);
    expect(declaredItemsTotalMinor(sanitized, 18)).toBe(BigInt(ORDER_ITEM_QTY_MAX) * JPYC);
    expect(
      declaredItemsTotalMinor(
        [{ name: 'A', qty: ORDER_ITEM_QTY_MAX + 1, price: '1' }],
        18,
      ),
    ).toBeNull();
  });
});

describe('orderRelay: evaluateOrderAmount', () => {
  it('小口 floor ケース: declared=3 JPYC / receipt=1 JPYC / floor=2 JPYC は mismatch ではない', () => {
    expect(evaluateOrderAmount(3n * JPYC, 1n * JPYC, 2n * JPYC, 300)).toEqual({
      mismatch: false,
      unchecked: false,
    });
  });

  it('大型申告に dust receipt は mismatch', () => {
    expect(evaluateOrderAmount(10_000n * JPYC, 1n * JPYC, 2n * JPYC, 300)).toEqual({
      mismatch: true,
      unchecked: false,
    });
  });

  it('declaredMinor null は reject せず unchecked', () => {
    expect(evaluateOrderAmount(null, 1n * JPYC, 2n * JPYC, 300)).toEqual({
      mismatch: false,
      unchecked: true,
    });
  });
});

describe('orderRelay: sanitizeTable', () => {
  it('文字列を trim・空/非文字列は null', () => {
    expect(sanitizeTable('  テーブル 5  ')).toBe('テーブル 5');
    expect(sanitizeTable('   ')).toBeNull();
    expect(sanitizeTable(undefined)).toBeNull();
    expect(sanitizeTable(42)).toBeNull();
  });
});

describe('orderRelay: sanitizeOrderMemo', () => {
  it('trim・制御文字除去・120 字 cap', () => {
    expect(sanitizeOrderMemo('  卵\u0000\nなし\t  ')).toBe('卵なし');
    expect(sanitizeOrderMemo('あ'.repeat(ORDER_MEMO_MAX + 1))).toBe(
      'あ'.repeat(ORDER_MEMO_MAX),
    );
  });

  it('空・制御文字のみ・非文字列は undefined', () => {
    expect(sanitizeOrderMemo('   ')).toBeUndefined();
    expect(sanitizeOrderMemo('\u0000\n\t')).toBeUndefined();
    expect(sanitizeOrderMemo(42)).toBeUndefined();
  });
});

describe('orderRelay: serialize/parse (KV は untrusted・read 時も検証)', () => {
  it('round-trip 一致', () => {
    const o = order();
    expect(parseStoredOrder(serializeOrder(o))).toEqual(o);
  });
  it('customerMemo を allowlist 復元し、不正値/空値は除外', () => {
    const withMemo = order({ customerMemo: ' 卵\u0000なし ' });
    expect(parseStoredOrder(serializeOrder(withMemo))?.customerMemo).toBe('卵なし');
    expect(
      parseStoredOrder(JSON.stringify({ ...order(), customerMemo: 42 }))?.customerMemo,
    ).toBeUndefined();
    expect(
      parseStoredOrder(JSON.stringify({ ...order(), customerMemo: ' \u0000 ' }))?.customerMemo,
    ).toBeUndefined();
  });
  it('非 JSON / 非オブジェクトは null', () => {
    expect(parseStoredOrder('not json')).toBeNull();
    expect(parseStoredOrder('"x"')).toBeNull();
    expect(parseStoredOrder('42')).toBeNull();
  });
  it('amount が非数字文字列 → null', () => {
    expect(parseStoredOrder(serializeOrder(order({ amount: '12.3' } as Partial<StoredOrder>)))).toBeNull();
    expect(parseStoredOrder(JSON.stringify({ ...order(), amount: 'abc' }))).toBeNull();
  });
  it('txHash 不正 / chainId 非整数 → null', () => {
    expect(parseStoredOrder(JSON.stringify({ ...order(), txHash: '0xnope' }))).toBeNull();
    expect(parseStoredOrder(JSON.stringify({ ...order(), chainId: 1.5 }))).toBeNull();
  });
  it('orderId 空 → null', () => {
    expect(parseStoredOrder(JSON.stringify({ ...order(), orderId: '' }))).toBeNull();
  });
  it('items が壊れていても他が valid なら復元 (items はサニタイズ)', () => {
    const parsed = parseStoredOrder(JSON.stringify({ ...order(), items: 'oops' }));
    expect(parsed).not.toBeNull();
    expect(parsed?.items).toEqual([]);
  });
  it('fulfilled は true のみ true・それ以外/欠落は false', () => {
    expect(parseStoredOrder(serializeOrder(order({ fulfilled: true })))?.fulfilled).toBe(true);
    expect(parseStoredOrder(JSON.stringify({ ...order(), fulfilled: 'yes' }))?.fulfilled).toBe(false);
    const noField = JSON.parse(serializeOrder(order())) as Record<string, unknown>;
    delete noField.fulfilled;
    expect(parseStoredOrder(JSON.stringify(noField))?.fulfilled).toBe(false);
  });

  it('unboundPayment (結びつけられない経路で届いた注文) は true のときだけ復元し、操作でも保持する', () => {
    const u = parseStoredOrder(serializeOrder(order({ unboundPayment: true })));
    expect(u?.unboundPayment).toBe(true);
    expect(parseStoredOrder(JSON.stringify({ ...order(), unboundPayment: 'yes' }))?.unboundPayment).toBeUndefined();
    expect(parseStoredOrder(serializeOrder(order()))?.unboundPayment).toBeUndefined();
    expect(applyOrderOp(u!, { kind: 'fulfill', value: true }).unboundPayment).toBe(true);
  });

  it('kitchenDone は true のときだけ復元 (旧データ=未設定)', () => {
    const k = parseStoredOrder(serializeOrder(order({ kitchenDone: true })));
    expect(k?.kitchenDone).toBe(true);
    // 非 true / 欠落は undefined。
    expect(parseStoredOrder(JSON.stringify({ ...order(), kitchenDone: 'yes' }))?.kitchenDone).toBeUndefined();
    expect(parseStoredOrder(serializeOrder(order()))?.kitchenDone).toBeUndefined();
  });

  it('amountMismatch / amountUnchecked は true のときだけ復元', () => {
    expect(parseStoredOrder(serializeOrder(order({ amountMismatch: true })))?.amountMismatch).toBe(true);
    expect(parseStoredOrder(serializeOrder(order({ amountUnchecked: true })))?.amountUnchecked).toBe(true);
    expect(parseStoredOrder(JSON.stringify({ ...order(), amountMismatch: false }))?.amountMismatch).toBeUndefined();
    expect(parseStoredOrder(JSON.stringify({ ...order(), amountUnchecked: 'yes' }))?.amountUnchecked).toBeUndefined();
    expect(parseStoredOrder(serializeOrder(order()))?.amountMismatch).toBeUndefined();
    expect(parseStoredOrder(serializeOrder(order()))?.amountUnchecked).toBeUndefined();
  });

  it('feeUncollected は true のときだけ復元し、期待額は未収レコードにだけ保持', () => {
    const partial = parseStoredOrder(
      serializeOrder(
        order({
          feeUncollected: true,
          feeExpectedAmount: '030',
          feeExpectedAmountAlt: '031',
        }),
      ),
    );
    expect(partial?.feeUncollected).toBe(true);
    expect(partial?.feeExpectedAmount).toBe('30');
    expect(partial?.feeExpectedAmountAlt).toBe('31');
    expect(
      parseStoredOrder(
        JSON.stringify({
          ...order(),
          feeUncollected: false,
          feeExpectedAmount: '30',
        }),
      )?.feeExpectedAmount,
    ).toBeUndefined();
    expect(
      parseStoredOrder(JSON.stringify({ ...order(), feeUncollected: 'yes' }))?.feeUncollected,
    ).toBeUndefined();
    expect(
      parseStoredOrder(
        JSON.stringify({
          ...order(),
          feeUncollected: true,
          feeExpectedAmount: 'invalid',
        }),
      )?.feeExpectedAmount,
    ).toBeUndefined();
    expect(parseStoredOrder(serializeOrder(order()))?.feeUncollected).toBeUndefined();
    expect(parseStoredOrder(serializeOrder(order()))?.feeExpectedAmount).toBeUndefined();
    expect(
      parseStoredOrder(
        serializeOrder(
          order({
            feeUncollected: true,
            feeExpectedAmount: '30',
            feeExpectedAmountAlt: '32',
          }),
        ),
      )?.feeExpectedAmountAlt,
    ).toBeUndefined();
    expect(
      parseStoredOrder(serializeOrder(order()))?.feeExpectedAmountAlt,
    ).toBeUndefined();
  });
});

describe('orderRelay: 厨房の調理済み op (kitchenDone) — 配膳済みは fulfill を使う', () => {
  it('parseOrderFeedOp: boolean のみ受理・非 boolean は null', () => {
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'kitchenDone', value: true } })).toEqual({
      txHash: TX,
      op: { kind: 'kitchenDone', value: true },
    });
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'kitchenDone', value: false } })).toEqual({
      txHash: TX,
      op: { kind: 'kitchenDone', value: false },
    });
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'kitchenDone', value: 'x' } })).toBeNull();
    // hallDone op は廃止 (ホール配膳済み=fulfill)。未知の kind は null。
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'hallDone', value: true } })).toBeNull();
  });

  it('applyOrderOp: kitchenDone は fulfilled (対応済み) に影響しない (中間フラグ)', () => {
    const o = order();
    const k = applyOrderOp(o, { kind: 'kitchenDone', value: true });
    expect(k.kitchenDone).toBe(true);
    expect(k.fulfilled).toBe(false); // 調理済みにしても未対応のまま (ホール配膳で対応済みに)
    // ホールの配膳済み = fulfill op = 対応済み。kitchenDone は維持。
    const h = applyOrderOp(k, { kind: 'fulfill', value: true });
    expect(h.kitchenDone).toBe(true); // 厨房側は維持
    expect(h.fulfilled).toBe(true); // 配膳済み=対応済み
  });
});

describe('orderRelay: parseStoredOrder の pickupAt / 進捗フラグ復元 (KV untrusted)', () => {
  it('pickupAt は正の有限数のみ復元 (0/負/非数/欠落は undefined)', () => {
    expect(parseStoredOrder(serializeOrder(order({ pickupAt: 1_700_000_500_000 })))?.pickupAt).toBe(
      1_700_000_500_000,
    );
    // 0 は「未指定 (即時/店頭)」と区別できないので除外 (手動 pickup_at=0 混入もここで弾く)。
    expect(parseStoredOrder(JSON.stringify({ ...order(), pickupAt: 0 }))?.pickupAt).toBeUndefined();
    expect(parseStoredOrder(JSON.stringify({ ...order(), pickupAt: -5 }))?.pickupAt).toBeUndefined();
    expect(parseStoredOrder(JSON.stringify({ ...order(), pickupAt: 'soon' }))?.pickupAt).toBeUndefined();
    expect(parseStoredOrder(serializeOrder(order()))?.pickupAt).toBeUndefined(); // 欠落
  });

  it('進捗フラグ (cooked/served) は **保存データからのみ** 復元・webhook 申告では落とす (改竄注入防止)', () => {
    // parseStoredOrder は preserveStatus:true → 保存済みの cooked/served を復元。
    const stored = parseStoredOrder(
      JSON.stringify({
        ...order(),
        items: [{ name: 'A', qty: 1, price: '100', cooked: true, served: true }],
      }),
    );
    expect(stored?.items[0]).toEqual({ name: 'A', qty: 1, price: '100', cooked: true, served: true });
    // sanitizeOrderItems の既定 (= webhook/顧客申告経路) は cooked/served を **無視** する。
    expect(sanitizeOrderItems([{ name: 'A', qty: 1, price: '100', cooked: true, served: true }])).toEqual([
      { name: 'A', qty: 1, price: '100' },
    ]);
  });

  it('ts は有限数のみ・非数/非有限は 0 (sentinel)', () => {
    expect(parseStoredOrder(serializeOrder(order({ ts: 1_700_000_000_000 })))?.ts).toBe(1_700_000_000_000);
    expect(parseStoredOrder(JSON.stringify({ ...order(), ts: 'x' }))?.ts).toBe(0);
  });
});

describe('orderRelay: parseOrderFeedOp (untrusted POST body・全 op 網羅)', () => {
  it('不正な body は null (null / 非 object / txHash 欠落 / txHash 不正)', () => {
    expect(parseOrderFeedOp(null)).toBeNull();
    expect(parseOrderFeedOp('x')).toBeNull();
    expect(parseOrderFeedOp(123)).toBeNull();
    expect(parseOrderFeedOp({})).toBeNull();
    expect(parseOrderFeedOp({ txHash: '0xnope' })).toBeNull();
  });

  it('旧 schema {fulfilled} (op 無し): 既定 true・false 明示は false', () => {
    expect(parseOrderFeedOp({ txHash: TX })).toEqual({ txHash: TX, op: { kind: 'fulfill', value: true } });
    expect(parseOrderFeedOp({ txHash: TX, fulfilled: false })).toEqual({
      txHash: TX,
      op: { kind: 'fulfill', value: false },
    });
    expect(parseOrderFeedOp({ txHash: TX, fulfilled: true })).toEqual({
      txHash: TX,
      op: { kind: 'fulfill', value: true },
    });
  });

  it('fulfill op: boolean のみ・非 boolean は null', () => {
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'fulfill', value: false } })).toEqual({
      txHash: TX,
      op: { kind: 'fulfill', value: false },
    });
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'fulfill', value: 1 } })).toBeNull();
  });

  it('itemCooked / itemServed: index は [0, MAX) の整数・value は boolean', () => {
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'itemCooked', index: 0, value: true } })).toEqual({
      txHash: TX,
      op: { kind: 'itemCooked', index: 0, value: true },
    });
    expect(
      parseOrderFeedOp({ txHash: TX, op: { kind: 'itemServed', index: ORDER_ITEMS_MAX - 1, value: false } }),
    ).toEqual({ txHash: TX, op: { kind: 'itemServed', index: ORDER_ITEMS_MAX - 1, value: false } });
    // 境界: ORDER_ITEMS_MAX は範囲外 (0-indexed)。
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'itemCooked', index: ORDER_ITEMS_MAX, value: true } })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'itemCooked', index: -1, value: true } })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'itemCooked', index: 1.5, value: true } })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'itemCooked', value: true } })).toBeNull(); // index 欠落
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'itemServed', index: 0, value: 'x' } })).toBeNull();
  });

  it('setTable: string は trim+clamp(MAX)・null 受理・非 string/null は null・欠落は null', () => {
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'setTable', table: '  B2  ' } })).toEqual({
      txHash: TX,
      op: { kind: 'setTable', table: 'B2' },
    });
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'setTable', table: null } })).toEqual({
      txHash: TX,
      op: { kind: 'setTable', table: null },
    });
    const long = parseOrderFeedOp({ txHash: TX, op: { kind: 'setTable', table: 'x'.repeat(100) } });
    expect((long?.op as { kind: 'setTable'; table: string }).table.length).toBe(ORDER_TABLE_MAX);
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'setTable', table: 42 } })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'setTable' } })).toBeNull(); // 誤入力でテーブルを黙ってクリアしない
  });

  it('未知の kind / op 不正は null', () => {
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'explode', value: true } })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, op: {} })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, op: 'nope' })).toBeNull();
  });
});

describe('orderRelay: applyOrderOp (純粋・不変・範囲外 no-op・データ検査)', () => {
  const base = () =>
    order({
      items: [
        { name: 'A', qty: 1, price: '100' },
        { name: 'B', qty: 2, price: '200' },
      ],
    });

  it('itemCooked/itemServed: 対象 index のみ更新・非対象は同一参照・元は不変', () => {
    const b = base();
    const out = applyOrderOp(b, { kind: 'itemCooked', index: 0, value: true });
    expect(out).not.toBe(b); // 新オブジェクト
    expect(out.items[0]).toEqual({ name: 'A', qty: 1, price: '100', cooked: true });
    expect(out.items[1]).toBe(b.items[1]); // 非対象 item は同一参照 (不要な再生成なし)
    expect(b.items[0].cooked).toBeUndefined(); // 元は不変
    const served = applyOrderOp(b, { kind: 'itemServed', index: 1, value: true });
    expect(served.items[1]).toEqual({ name: 'B', qty: 2, price: '200', served: true });
    expect(served.items[0]).toBe(b.items[0]);
  });

  it('範囲外 index は no-op (同一オブジェクトを返す)', () => {
    const b = base();
    // items.length(2) <= index(5) → 変更なし。route は parseOrderFeedOp で <MAX に制限するが
    // items.length 未満の保証はないため applyOrderOp 側でも範囲外を弾く。
    expect(applyOrderOp(b, { kind: 'itemCooked', index: 5, value: true })).toBe(b);
    expect(applyOrderOp(b, { kind: 'itemServed', index: 2, value: true })).toBe(b); // index==length も範囲外
  });

  it('fulfill / kitchenDone / setTable は該当フィールドのみ変更 (元は不変)', () => {
    const b = base();
    expect(applyOrderOp(b, { kind: 'fulfill', value: true })).toMatchObject({ fulfilled: true });
    expect(applyOrderOp(b, { kind: 'kitchenDone', value: true })).toMatchObject({ kitchenDone: true });
    expect(applyOrderOp(b, { kind: 'setTable', table: 'Z9' })).toMatchObject({ table: 'Z9' });
    expect(applyOrderOp(b, { kind: 'setTable', table: null })).toMatchObject({ table: null });
    expect(b.fulfilled).toBe(false); // 元は不変
    expect(b.kitchenDone).toBeUndefined();
  });
});

describe('orderRelay: お渡し準備完了 (markReady / ready / readyAt・flag ENABLE_ORDER_PICKUP)', () => {
  const NOW = 1_700_000_900_000;

  it('parseOrderFeedOp: markReady は boolean のみ受理・非 boolean / 欠落は null', () => {
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'markReady', value: true } })).toEqual({
      txHash: TX,
      op: { kind: 'markReady', value: true },
    });
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'markReady', value: false } })).toEqual({
      txHash: TX,
      op: { kind: 'markReady', value: false },
    });
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'markReady', value: 'x' } })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'markReady' } })).toBeNull();
  });

  it('applyOrderOp: markReady(true) は ready+readyAt(nowMs) を立て fulfilled は不変・元は不変', () => {
    const o = order();
    const r = applyOrderOp(o, { kind: 'markReady', value: true }, NOW);
    expect(r.ready).toBe(true);
    expect(r.readyAt).toBe(NOW);
    expect(r.fulfilled).toBe(false); // 準備完了 ≠ 受け渡し済 (独立状態)
    expect(o.ready).toBeUndefined(); // 元は不変
    expect(o.readyAt).toBeUndefined();
  });

  it('applyOrderOp: markReady(false) は ready=false + readyAt クリア (受取待ち解除)', () => {
    const r = applyOrderOp(order({ ready: true, readyAt: NOW }), { kind: 'markReady', value: false }, NOW);
    expect(r.ready).toBe(false);
    expect(r.readyAt).toBeUndefined();
  });

  it('applyOrderOp: markReady(true) で nowMs 未指定なら既存 readyAt を保つ', () => {
    expect(applyOrderOp(order(), { kind: 'markReady', value: true }).readyAt).toBeUndefined();
    expect(
      applyOrderOp(order({ ready: true, readyAt: NOW }), { kind: 'markReady', value: true }).readyAt,
    ).toBe(NOW);
  });

  it('applyOrderOp: 既に ready な order への markReady(true) は冪等 (別 nowMs でも再スタンプせず不変)', () => {
    const ready = order({ ready: true, readyAt: NOW });
    const r = applyOrderOp(ready, { kind: 'markReady', value: true }, NOW + 5000);
    expect(r).toBe(ready); // 同一参照 = no-op (feed の CAS が走らない・readyAt 不変)
    expect(r.readyAt).toBe(NOW); // 準備完了時刻は最初の 1 回で確定 (再クリックで動かない)
  });

  it('applyOrderOp: fulfilled 済 order への markReady(true) は no-op (受け渡し済を ready に逆行させない・Codex)', () => {
    const ful = order({ fulfilled: true });
    const r = applyOrderOp(ful, { kind: 'markReady', value: true }, NOW);
    expect(r).toBe(ful); // 不変返し
    expect(r.ready).toBeUndefined(); // ready を立てない
  });

  it('markReady と fulfill は独立 (準備完了 → 受け渡し済 の遷移で両立)', () => {
    const r = applyOrderOp(order(), { kind: 'markReady', value: true }, NOW);
    const f = applyOrderOp(r, { kind: 'fulfill', value: true });
    expect(f.ready).toBe(true); // 準備完了は維持
    expect(f.fulfilled).toBe(true); // 受け渡し済
  });

  it('parseStoredOrder: ready は true のみ復元・readyAt は ready かつ正の有限数のみ', () => {
    const ok = parseStoredOrder(serializeOrder(order({ ready: true, readyAt: NOW })));
    expect(ok?.ready).toBe(true);
    expect(ok?.readyAt).toBe(NOW);
    // ready=false / 欠落 → undefined。
    expect(parseStoredOrder(serializeOrder(order()))?.ready).toBeUndefined();
    expect(parseStoredOrder(JSON.stringify({ ...order(), ready: 'yes' }))?.ready).toBeUndefined();
    // ready 無しの readyAt は無意味 → 落とす。
    expect(parseStoredOrder(JSON.stringify({ ...order(), readyAt: NOW }))?.readyAt).toBeUndefined();
    // ready=true でも readyAt が 0/負/非数なら undefined。
    expect(parseStoredOrder(JSON.stringify({ ...order(), ready: true, readyAt: 0 }))?.readyAt).toBeUndefined();
    expect(parseStoredOrder(JSON.stringify({ ...order(), ready: true, readyAt: 'soon' }))?.readyAt).toBeUndefined();
    // ready=true・readyAt 無しは ready のみ。
    const noAt = parseStoredOrder(JSON.stringify({ ...order(), ready: true }));
    expect(noAt?.ready).toBe(true);
    expect(noAt?.readyAt).toBeUndefined();
  });
});

describe('orderRelay: orderPickupState (顧客向け状態導出・優先順)', () => {
  it('fulfilled > ready > preparing > received の優先順', () => {
    expect(orderPickupState(order())).toBe('received');
    expect(
      orderPickupState(order({ items: [{ name: 'A', qty: 1, price: '1', cooked: true }] })),
    ).toBe('preparing');
    expect(orderPickupState(order({ kitchenDone: true }))).toBe('preparing');
    expect(orderPickupState(order({ ready: true }))).toBe('ready');
    // fulfilled (受け渡し済) は ready/preparing より優先 = done。
    expect(orderPickupState(order({ ready: true, fulfilled: true }))).toBe('done');
    expect(orderPickupState(order({ kitchenDone: true, fulfilled: true }))).toBe('done');
  });
  it('一部だけ cooked でも preparing (全品である必要はない)', () => {
    expect(
      orderPickupState(
        order({
          items: [
            { name: 'A', qty: 1, price: '1', cooked: true },
            { name: 'B', qty: 1, price: '1' },
          ],
        }),
      ),
    ).toBe('preparing');
  });
});

describe('orderRelay: parseOrderStatusPointer (order:sv 値・KV untrusted)', () => {
  it('valid round-trip', () => {
    const raw = JSON.stringify({ merchant: '0xabc', chainId: 137, txHash: TX });
    expect(parseOrderStatusPointer(raw)).toEqual({ merchant: '0xabc', chainId: 137, txHash: TX });
  });
  it('不正は null (非JSON / 非object / merchant空 / chainId非整数 / txHash不正)', () => {
    expect(parseOrderStatusPointer('nope')).toBeNull();
    expect(parseOrderStatusPointer('42')).toBeNull();
    expect(parseOrderStatusPointer(JSON.stringify({ merchant: '', chainId: 137, txHash: TX }))).toBeNull();
    expect(parseOrderStatusPointer(JSON.stringify({ merchant: '0xabc', chainId: 1.5, txHash: TX }))).toBeNull();
    expect(parseOrderStatusPointer(JSON.stringify({ merchant: '0xabc', chainId: 137, txHash: '0xnope' }))).toBeNull();
  });
});

describe('orderRelay: parseStoredOrder ready/readyAt 境界 (KV untrusted・正の有限数のみ復元)', () => {
  it('readyAt が 0/負/NaN/Infinity/文字列/null → 復元しない (ready は true でも readyAt は undefined)', () => {
    for (const bad of [0, -5, NaN, Infinity, '123', null]) {
      const o = parseStoredOrder(JSON.stringify({ ...order(), ready: true, readyAt: bad }));
      expect(o?.ready).toBe(true);
      expect(o?.readyAt).toBeUndefined();
    }
  });
  it('ready が === true 以外 (false/文字列/欠落) → ready を復元しない', () => {
    expect(parseStoredOrder(JSON.stringify({ ...order(), ready: false, readyAt: 999 }))?.ready).toBeUndefined();
    expect(parseStoredOrder(JSON.stringify({ ...order(), ready: 'true' }))?.ready).toBeUndefined();
    expect(parseStoredOrder(JSON.stringify(order()))?.ready).toBeUndefined();
  });
  it('ready が false なら readyAt も復元しない (孤児 readyAt を作らない)', () => {
    const o = parseStoredOrder(JSON.stringify({ ...order(), ready: false, readyAt: 1_700_000_000_000 }));
    expect(o?.ready).toBeUndefined();
    expect(o?.readyAt).toBeUndefined();
  });
});

describe('orderPickupState: items 空 / 境界', () => {
  it('items 空 + フラグ無 → received', () => {
    expect(orderPickupState(order({ items: [] }))).toBe('received');
  });
  it('items 空 + kitchenDone → preparing (cooked 走査に依存せず判定)', () => {
    expect(orderPickupState(order({ items: [], kitchenDone: true }))).toBe('preparing');
  });
  it('ready + fulfilled 同時 → done (fulfilled が最優先)', () => {
    expect(orderPickupState(order({ ready: true, fulfilled: true, kitchenDone: true }))).toBe('done');
  });
});

// JSON で書ける値の中には、数や文字列に直そうとすると TypeError を投げる object がある ({"valueOf":1,"toString":1})。
// 1 つの欄の壊れた値が、受注リスト全体の読み取り (お店の受注の画面・お客様の注文状況) や受付の要求を落とさないこと。
describe('orderRelay: 数にも文字列にも直せない値で落ちない', () => {
  const UNCONVERTIBLE = { valueOf: 1, toString: 1 };
  const HOSTILE: unknown[] = [UNCONVERTIBLE, [UNCONVERTIBLE], { valueOf: null }, [], {}, null, true, 1e400, -1, '', 'x'];
  const baseRow = () => JSON.parse(serializeOrder(order())) as Record<string, unknown>;

  it('前提: この値を Number() に渡すと TypeError になる', () => {
    expect(() => Number(UNCONVERTIBLE)).toThrow(TypeError);
  });

  it('sanitizeOrderItems: qty が直せない品物だけを落とし、ほかの品物は残す (数でない qty と同じ扱い)', () => {
    expect(
      sanitizeOrderItems([
        { name: '壊れた品物', qty: UNCONVERTIBLE, price: '100' },
        { name: 'ブレンド', qty: 2, price: '500' },
      ]),
    ).toEqual([{ name: 'ブレンド', qty: 2, price: '500' }]);
    expect(sanitizeOrderItems([{ name: 'x', qty: [UNCONVERTIBLE], price: '1' }])).toEqual([]);
  });

  it('sanitizeOrderItems: 今まで通っていた qty の読み方は変わらない', () => {
    const qty = (value: unknown) => sanitizeOrderItems([{ name: 'x', qty: value, price: '1' }])[0]?.qty;
    expect(qty(3)).toBe(3);
    expect(qty('3')).toBe(3);
    expect(qty(' 4 ')).toBe(4);
    expect(qty(2.9)).toBe(2);
    expect(qty([5])).toBe(5); // Number([5]) = 5 (今までどおり)
    expect(qty(true)).toBe(1); // Number(true) = 1 (今までどおり)
    expect(qty({})).toBeUndefined();
    expect(qty([])).toBeUndefined();
    expect(qty(null)).toBeUndefined();
    expect(qty('abc')).toBeUndefined();
    expect(qty(-1)).toBeUndefined();
  });

  it('parseStoredOrder: qty が直せない品物のある行は、その品物だけを落として読める', () => {
    const row = baseRow();
    row.items = [{ name: '壊れた品物', qty: UNCONVERTIBLE, price: '100' }, { name: 'ブレンド', qty: 2, price: '500' }];
    expect(parseStoredOrder(JSON.stringify(row))).toMatchObject({
      orderId: 'oid-1',
      items: [{ name: 'ブレンド', qty: 2, price: '500' }],
    });
  });

  it('parseStoredOrder: どの欄にどの値が入っていても throw しない', () => {
    const fields = [...Object.keys(baseRow()), 'pickupAt', 'pickupAtRequested', 'customerMemo', 'kitchenDone', 'ready', 'readyAt',
      'bindingMissing', 'unboundPayment', 'bindingDigest', 'amountMismatch', 'amountUnchecked', 'discount', 'feeUncollected',
      'feeExpectedAmount', 'feeExpectedAmountAlt'];
    for (const field of fields) {
      for (const value of HOSTILE) {
        const row = { ...baseRow(), feeUncollected: true, ready: true, pickupAt: 5, [field]: value };
        expect(() => parseStoredOrder(JSON.stringify(row)), `${field} = ${JSON.stringify(value)}`).not.toThrow();
      }
    }
    // 品物の中の各欄も同じ (ほかの欄は正しい値のまま、1 欄ずつ入れ替える)。
    for (const field of ['name', 'qty', 'price', 'cooked', 'served']) {
      for (const value of HOSTILE) {
        const row = { ...baseRow(), items: [{ name: 'x', qty: 1, price: '1', [field]: value }] };
        expect(() => parseStoredOrder(JSON.stringify(row)), `items.${field} = ${JSON.stringify(value)}`).not.toThrow();
      }
    }
  });

  it('ほかの sanitize / parse も、直せない値で throw しない', () => {
    for (const value of HOSTILE) {
      expect(() => sanitizeTable(value)).not.toThrow();
      expect(() => sanitizeOrderMemo(value)).not.toThrow();
      expect(() => parseFeeExpectedAmount(value)).not.toThrow();
      expect(() => parseOrderFeedOp({ txHash: TX, op: { kind: 'itemCooked', index: value, value: true } })).not.toThrow();
      expect(() => parseOrderFeedOp({ txHash: TX, op: { kind: 'setTable', table: value } })).not.toThrow();
      expect(() => parseStoredCall(JSON.stringify({ id: value, handle: value, table: value, ts: value, orderId: value, txHash: value }))).not.toThrow();
    }
  });
});

// 同じお店・同じ txHash の注文が 2 件保存されうる (束ねられた取引・監査 R2-H-04)。注文は受付番号 + 保存時刻の組で指す。
describe('orderRelay: 注文の識別子 (受付番号 + 保存時刻)', () => {
  it('parseOrderIdentity: 両欄とも無い = null (古い書き手)・両欄とも正しい = 識別子', () => {
    expect(parseOrderIdentity({})).toBeNull();
    expect(parseOrderIdentity({ txHash: TX })).toBeNull();
    expect(parseOrderIdentity({ orderId: 'A-001', ts: 1_700_000_000_000 })).toEqual({ orderId: 'A-001', ts: 1_700_000_000_000 });
    // 古い record の欠けた ts は 0 に戻る。0 も識別子として読む (有無を truthy で判定しない)。
    expect(parseOrderIdentity({ orderId: 'A-001', ts: 0 })).toEqual({ orderId: 'A-001', ts: 0 });
    expect(parseOrderIdentity({ orderId: 'x'.repeat(64), ts: 1.5 })).toEqual({ orderId: 'x'.repeat(64), ts: 1.5 });
  });

  it.each([
    ['受付番号だけ', { orderId: 'A-001' }],
    ['保存時刻だけ', { ts: 1 }],
    ['保存時刻が文字列', { orderId: 'A-001', ts: '1' }],
    ['保存時刻が null', { orderId: 'A-001', ts: null }],
    ['保存時刻が有限でない', { orderId: 'A-001', ts: Number.POSITIVE_INFINITY }],
    ['保存時刻が NaN', { orderId: 'A-001', ts: Number.NaN }],
    ['受付番号が数', { orderId: 7, ts: 1 }],
    ['受付番号が null', { orderId: null, ts: 1 }],
    ['受付番号が空', { orderId: '', ts: 1 }],
    ['受付番号が 65 文字', { orderId: 'x'.repeat(65), ts: 1 }],
  ])("parseOrderIdentity: %s は 'invalid' (古い書き手と見なさない)", (_label, value) => {
    expect(parseOrderIdentity(value as Record<string, unknown>)).toBe('invalid');
  });

  it('orderIdentityOf: 受付番号を、読み戻したときと同じ長さに切る (番号を省いた注文は 66 文字の txHash が番号)', () => {
    const saved = { orderId: TX, ts: 1_700_000_000_000 };
    expect(TX).toHaveLength(66);
    const identity = orderIdentityOf(saved);
    expect(identity).toEqual({ orderId: TX.slice(0, 64), ts: 1_700_000_000_000 });
    // 保存した record を読み戻した注文と一致し、識別子として読める。
    const restored = parseStoredOrder(serializeOrder({ ...order(), ...saved }))!;
    expect(orderMatchesIdentity(restored, identity)).toBe(true);
    expect(parseOrderIdentity({ ...identity })).toEqual(identity);
    expect(orderIdentityOf({ orderId: 'A-001', ts: 5 })).toEqual({ orderId: 'A-001', ts: 5 });
  });

  it('orderMatchesIdentity: 受付番号と保存時刻の両方が一致するときだけ true', () => {
    const row = { orderId: 'A-001', ts: 10 };
    expect(orderMatchesIdentity(row, { orderId: 'A-001', ts: 10 })).toBe(true);
    expect(orderMatchesIdentity(row, { orderId: 'A-001', ts: 11 })).toBe(false);
    expect(orderMatchesIdentity(row, { orderId: 'A-002', ts: 10 })).toBe(false);
  });

  it('op を当てても識別子は変わらない (parse → apply → serialize の往復)', () => {
    const stored = parseStoredOrder(serializeOrder({ ...order(), orderId: 'A-001', ts: 1_700_000_000_123 }))!;
    const before = orderIdentityOf(stored);
    for (const op of [
      { kind: 'fulfill', value: true },
      { kind: 'kitchenDone', value: true },
      { kind: 'markReady', value: true },
      { kind: 'setTable', table: 'B2' },
      { kind: 'itemCooked', index: 0, value: true },
      { kind: 'itemServed', index: 0, value: true },
    ] as const) {
      const next = parseStoredOrder(serializeOrder(applyOrderOp(stored, op, 1_800_000_000_000)))!;
      expect(orderIdentityOf(next)).toEqual(before);
    }
  });

  it('orderRowKey / orderFeedTarget: 同じ txHash の 2 件を別の値にする', () => {
    const a = { txHash: TX, orderId: 'A-001', ts: 10 };
    const b = { txHash: TX, orderId: 'A-001', ts: 11 };
    const c = { txHash: TX, orderId: 'A-002', ts: 10 };
    expect(new Set([a, b, c].map(orderRowKey)).size).toBe(3);
    expect(orderRowKey(a)).toBe(`${TX}:10:A-001`);
    // 受付番号に ':' があっても、txHash と ts の後ろなので別の注文とぶつからない。
    expect(orderRowKey({ txHash: TX, orderId: '1:A', ts: 1 })).not.toBe(orderRowKey({ txHash: TX, orderId: 'A', ts: 11 }));
    expect(orderFeedTarget({ ...order(), ...a })).toEqual({ txHash: TX, orderId: 'A-001', ts: 10 });
  });

  it('parseOrderStatusPointer: 識別子つきは identity を返し、片方だけ・形が違うものは null', () => {
    const base = { merchant: '0xabc', chainId: 137, txHash: TX };
    expect(parseOrderStatusPointer(JSON.stringify({ ...base, orderId: 'A-001', ts: 10 }))).toEqual({
      ...base,
      identity: { orderId: 'A-001', ts: 10 },
    });
    expect(parseOrderStatusPointer(JSON.stringify({ ...base, orderId: 'A-001', ts: 0 }))).toEqual({
      ...base,
      identity: { orderId: 'A-001', ts: 0 },
    });
    // 識別子の無い古い pointer は identity の欄そのものが無い。
    expect(parseOrderStatusPointer(JSON.stringify(base))).toEqual(base);
    for (const broken of [{ orderId: 'A-001' }, { ts: 10 }, { orderId: 'A-001', ts: '10' }, { orderId: 'A-001', ts: null }, { orderId: '', ts: 10 }, { orderId: 'x'.repeat(65), ts: 10 }]) {
      expect(parseOrderStatusPointer(JSON.stringify({ ...base, ...broken }))).toBeNull();
    }
  });

  it('parseOrderFeedOp: 新旧どちらの形でも、body の受付番号 + 保存時刻を identity として返す', () => {
    const identity = { orderId: 'A-001', ts: 10 };
    expect(parseOrderFeedOp({ txHash: TX, ...identity, op: { kind: 'markReady', value: true } })).toEqual({
      txHash: TX,
      op: { kind: 'markReady', value: true },
      identity,
    });
    expect(parseOrderFeedOp({ txHash: TX, ...identity, fulfilled: false })).toEqual({
      txHash: TX,
      op: { kind: 'fulfill', value: false },
      identity,
    });
    expect(parseOrderFeedOp({ txHash: TX, ...identity })).toEqual({ txHash: TX, op: { kind: 'fulfill', value: true }, identity });
    // 識別子の無い body (更新前の画面) は identity の欄そのものが無い。
    expect(parseOrderFeedOp({ txHash: TX, op: { kind: 'markReady', value: true } })).toEqual({
      txHash: TX,
      op: { kind: 'markReady', value: true },
    });
    expect(parseOrderFeedOp({ txHash: TX, fulfilled: true })).toEqual({ txHash: TX, op: { kind: 'fulfill', value: true } });
  });

  it.each([
    ['受付番号だけ', { orderId: 'A-001' }],
    ['保存時刻だけ', { ts: 10 }],
    ['保存時刻が文字列', { orderId: 'A-001', ts: '10' }],
    ['受付番号が空', { orderId: '', ts: 10 }],
    ['受付番号が 65 文字', { orderId: 'x'.repeat(65), ts: 10 }],
  ])('parseOrderFeedOp: %s の body は、新旧どちらの形でも null (別の注文へ当てない)', (_label, broken) => {
    expect(parseOrderFeedOp({ txHash: TX, ...broken, op: { kind: 'markReady', value: true } })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, ...broken, fulfilled: true })).toBeNull();
    expect(parseOrderFeedOp({ txHash: TX, ...broken })).toBeNull();
  });
});

describe('orderRelay: selectOrderForStatus (注文状況の照会が返す 1 件)', () => {
  const DIGEST = `0x${'d'.repeat(64)}`;
  const OTHER_DIGEST = `0x${'e'.repeat(64)}`;
  const loc = (identity?: { orderId: string; ts: number }, chainId = 137) => ({
    txHash: TX,
    chainId,
    ...(identity ? { identity } : {}),
  });
  const first = (over: Partial<StoredOrder> = {}) => order({ orderId: 'A1', ts: 100, ...over });
  const second = (over: Partial<StoredOrder> = {}) => order({ orderId: 'A1', ts: 200, ...over });

  it('識別子の無い古い pointer は、今までと同じ txHash + chainId の最初の一致 (同じ結びつけの行が進んでいても見ない)', () => {
    const rows = [second({ bindingDigest: DIGEST }), first({ bindingDigest: DIGEST, fulfilled: true })];
    expect(selectOrderForStatus(rows, loc())).toBe(rows[0]);
    expect(selectOrderForStatus(rows, loc(undefined, 1))).toBeNull();
    expect(selectOrderForStatus([order({ txHash: `0x${'9'.repeat(64)}` })], loc())).toBeNull();
  });

  it('識別子の無い古い pointer: 最初の一致が別の注文でも、その注文の写しの状態までは返さない', () => {
    // B (別の注文) → A の 1 回目 → A の 2 回目 の順に保存。B の古い pointer の最初の一致は A の 2 回目 (今までと同じ)。
    const rows = [second({ bindingDigest: DIGEST }), first({ bindingDigest: DIGEST, ready: true }), order({ orderId: 'B2', ts: 50, bindingDigest: OTHER_DIGEST })];
    expect(selectOrderForStatus(rows, loc())).toBe(rows[0]);
  });

  it('txHash は大文字小文字を区別せずに一致させる', () => {
    const rows = [first()];
    expect(selectOrderForStatus(rows, { txHash: TX.toUpperCase().replace('0X', '0x'), chainId: 137 })).toBe(rows[0]);
  });

  it('識別子のある pointer は、その注文を返す。一致が無ければ null (同じ txHash の別の注文へ落とさない)', () => {
    const rows = [second(), first()];
    expect(selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 100 }))).toBe(rows[1]);
    expect(selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 200 }))).toBe(rows[0]);
    expect(selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 300 }))).toBeNull();
    expect(selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 100 }, 1))).toBeNull();
  });

  // 保存の応答が失われて画面が送り直すと、同じ注文が保存時刻だけ違う 2 行になる (結びつけは同じ)。
  it.each([
    ['pointer が新しい行・お店は古い行を操作', { orderId: 'A1', ts: 200 }, 1],
    ['pointer が古い行・お店は新しい行を操作', { orderId: 'A1', ts: 100 }, 0],
  ])('同じ結びつけの 2 行 (%s): 進んだ方の状態を返す', (_label, identity, operated) => {
    for (const [over, state] of [
      [{ kitchenDone: true }, 'preparing'],
      [{ ready: true, readyAt: 555 }, 'ready'],
      [{ fulfilled: true }, 'done'],
    ] as const) {
      const rows = [second({ bindingDigest: DIGEST }), first({ bindingDigest: DIGEST })];
      rows[operated] = { ...rows[operated], ...over };
      const picked = selectOrderForStatus(rows, loc(identity))!;
      expect(picked).toBe(rows[operated]);
      expect(orderPickupState(picked)).toBe(state);
    }
  });

  it('進み具合の順は 受付済み < 調理中 < 準備完了 < 受け渡し済み', () => {
    const steps: Partial<StoredOrder>[] = [{}, { kitchenDone: true }, { ready: true }, { fulfilled: true }];
    for (let lower = 0; lower < steps.length; lower++) {
      for (let higher = lower + 1; higher < steps.length; higher++) {
        // 指す行が遅れている場合と、進んでいる場合の両方で、進んだ方が返る。
        const behind = [second({ bindingDigest: DIGEST, ...steps[higher] }), first({ bindingDigest: DIGEST, ...steps[lower] })];
        expect(selectOrderForStatus(behind, loc({ orderId: 'A1', ts: 100 }))).toBe(behind[0]);
        const ahead = [second({ bindingDigest: DIGEST, ...steps[lower] }), first({ bindingDigest: DIGEST, ...steps[higher] })];
        expect(selectOrderForStatus(ahead, loc({ orderId: 'A1', ts: 100 }))).toBe(ahead[1]);
      }
    }
  });

  it('同じ結びつけの 2 行が同じ状態なら、pointer の指す行を返す', () => {
    const rows = [second({ bindingDigest: DIGEST, ready: true }), first({ bindingDigest: DIGEST, ready: true })];
    expect(selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 100 }))).toBe(rows[1]);
    expect(selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 200 }))).toBe(rows[0]);
  });

  it('指す行の方が進んでいれば、指す行を返す (遅れている写しへ戻さない)', () => {
    const rows = [second({ bindingDigest: DIGEST }), first({ bindingDigest: DIGEST, fulfilled: true })];
    expect(selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 100 }))).toBe(rows[1]);
  });

  it.each([
    ['結びつけが違う', OTHER_DIGEST, DIGEST],
    ['相手に結びつけが無い', undefined, DIGEST],
    ['指す行に結びつけが無い', DIGEST, undefined],
    ['どちらにも結びつけが無い', undefined, undefined],
  ])('%s 2 行は別の注文: 相手が進んでいても、指す行の状態だけを返す', (_label, otherDigest, targetDigest) => {
    const withDigest = (digest: string | undefined) => (digest ? { bindingDigest: digest } : {});
    const rows = [second({ ...withDigest(otherDigest), fulfilled: true }), first(withDigest(targetDigest))];
    const picked = selectOrderForStatus(rows, loc({ orderId: 'A1', ts: 100 }))!;
    expect(picked).toBe(rows[1]);
    expect(orderPickupState(picked)).toBe('received');
  });

  it('同じ結びつけでも、txHash か chainId が違う行は見ない', () => {
    const target = first({ bindingDigest: DIGEST });
    const otherTx = second({ bindingDigest: DIGEST, fulfilled: true, txHash: `0x${'9'.repeat(64)}` });
    const otherChain = second({ bindingDigest: DIGEST, fulfilled: true, chainId: 1 });
    expect(selectOrderForStatus([otherTx, otherChain, target], loc({ orderId: 'A1', ts: 100 }))).toBe(target);
  });
});
