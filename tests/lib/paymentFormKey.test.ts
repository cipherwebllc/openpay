import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { payFormKey, tipFormKey } from '@/lib/paymentFormKey';
import { parseNativeTipParams, parsePayParams, parseTipParams } from '@/lib/url';

// /pay の PaymentDetails・チップの TipForm・NativeTipForm を作り直す key (lib/paymentFormKey.ts)。URL から parse した支払いの
// 中身から作り、同じ URL なら同じ・中身が違えば違う。

const MERCHANT = '0x1111111111111111111111111111111111111111';
const OTHER_MERCHANT = '0x2222222222222222222222222222222222222222';

function payKey(query: string): string {
  const parsed = parsePayParams(new URLSearchParams(query));
  if (!parsed.ok) throw new Error(`parse failed: ${query}`);
  return payFormKey(parsed.params);
}
function tipKey(address: string, query: string): string {
  const parsed = parseTipParams(address, new URLSearchParams(query));
  if (!parsed.ok) throw new Error(`parse failed: ${query}`);
  return tipFormKey(parsed.params);
}
function nativeTipKey(address: string, query: string): string {
  const parsed = parseNativeTipParams(address, new URLSearchParams(query));
  if (!parsed.ok) throw new Error(`parse failed: ${query}`);
  return tipFormKey(parsed.params);
}

describe('payFormKey (/pay の画面を作り直す key)', () => {
  const PAY = `to=${MERCHANT}&token=usdc&chain=base&amount=300`;

  it('同じ URL を parse した結果は同じ key (query の並び順にも依らない)', () => {
    expect(payKey(PAY)).toBe(payKey(PAY));
    expect(payKey(`amount=300&chain=base&token=usdc&to=${MERCHANT}`)).toBe(payKey(PAY));
  });

  it.each([
    ['お店 (受取先) だけ違う', `to=${OTHER_MERCHANT}&token=usdc&chain=base&amount=300`],
    ['額だけ違う', `to=${MERCHANT}&token=usdc&chain=base&amount=301`],
    ['額が無い (お客様が入力する)', `to=${MERCHANT}&token=usdc&chain=base`],
    ['chain だけ違う', `to=${MERCHANT}&token=usdc&chain=polygon&amount=300`],
    ['token だけ違う', `to=${MERCHANT}&token=jpyc&chain=polygon&amount=300`],
    ['経路 (mode) だけ違う', `${PAY}&mode=standard`],
    ['ガス代の負担だけ違う', `${PAY}&gas=merchant`],
    ['分配 (split) だけ違う', `${PAY}&split=${OTHER_MERCHANT}:10`],
    ['cross-chain の可否だけ違う', `${PAY}&crossChain=false`],
  ])('%s → 違う key', (_label, query) => {
    expect(payKey(query)).not.toBe(payKey(PAY));
  });

  // 記録と表示だけの値は送金の中身を変えないので、key に入れない (支払いの途中でこれらが変わっても作り直さず、
  // 試みた時点の値で履歴・控えを書く今の動きを保つ)。
  it.each([
    ['商品名', '&pname=Coffee'],
    ['店名', '&store=Cafe'],
    ['値引きの表示', '&disc=10'],
    ['管理番号', '&rcpt=R-1'],
  ])('%s だけが違う URL は同じ key', (_label, extra) => {
    const parsed = parsePayParams(new URLSearchParams(`${PAY}${extra}`));
    // 前提: その値は parse されている (URL の名前の書き間違いで同じ key になっているのではない)。
    expect(parsed.ok && JSON.stringify(parsed.params)).not.toBe(JSON.stringify((parsePayParams(new URLSearchParams(PAY)) as { params: unknown }).params));
    expect(payKey(`${PAY}${extra}`)).toBe(payKey(PAY));
  });

  it('会計の印 (bk) は parse した params に入らないので、key にも入らない', () => {
    const bk = 'Zm9vYmFyYmE';
    expect(payKey(`${PAY}&bk=${bk}`)).toBe(payKey(PAY));
    expect(payKey(`${PAY}&bk=${bk}`)).not.toContain(bk);
  });

  it('/pay の form は、PaymentDetails の key にこの関数を使う', () => {
    const payForm = readFileSync(path.join(process.cwd(), 'components/PaymentForm.tsx'), 'utf8');
    expect(payForm).toContain('<PaymentDetails key={payFormKey(parsed.params)} params={parsed.params} />');
  });
});

describe('tipFormKey (チップの画面を作り直す key)', () => {
  const TIP = 'token=jpyc&chain=polygon';

  it('チップ: 同じ URL は同じ key・受取先 / token / chain / 表示の値が違えば違う key', () => {
    expect(tipKey(MERCHANT, TIP)).toBe(tipKey(MERCHANT, TIP));
    expect(tipKey(MERCHANT, 'chain=polygon&token=jpyc')).toBe(tipKey(MERCHANT, TIP));
    expect(tipKey(OTHER_MERCHANT, TIP)).not.toBe(tipKey(MERCHANT, TIP));
    expect(tipKey(MERCHANT, 'token=usdc&chain=polygon')).not.toBe(tipKey(MERCHANT, TIP));
    expect(tipKey(MERCHANT, 'token=jpyc&chain=kaia')).not.toBe(tipKey(MERCHANT, TIP));
    // TipForm は金額の候補などを mount のときの params から初期化するので、表示の値だけの違いでも作り直す。
    expect(tipKey(MERCHANT, `${TIP}&preset=100,500`)).not.toBe(tipKey(MERCHANT, TIP));
    expect(tipKey(MERCHANT, `${TIP}&name=Alice`)).not.toBe(tipKey(MERCHANT, TIP));
  });

  it('ネイティブのチップ: 同じ URL は同じ key・受取先 / chain が違えば違う key', () => {
    expect(nativeTipKey(MERCHANT, 'native=polygon')).toBe(nativeTipKey(MERCHANT, 'native=polygon'));
    expect(nativeTipKey(OTHER_MERCHANT, 'native=polygon')).not.toBe(nativeTipKey(MERCHANT, 'native=polygon'));
    expect(nativeTipKey(MERCHANT, 'native=kaia')).not.toBe(nativeTipKey(MERCHANT, 'native=polygon'));
  });

  it('チップの page は、TipForm と NativeTipForm の key にこの関数を使う', () => {
    const tipPage = readFileSync(path.join(process.cwd(), 'app/[locale]/tip/[address]/page.tsx'), 'utf8');
    expect(tipPage).toContain('<TipForm key={tipFormKey(parsed.params)} params={parsed.params} />');
    expect(tipPage).toContain('<NativeTipForm key={tipFormKey(parsedNative.params)} params={parsedNative.params} />');
  });
});
