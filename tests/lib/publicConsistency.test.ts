// @vitest-environment node
// 公開情報の整合性 (2026-11-30 の外部の整合性チェックへの裁定・user 承認)。トップ FAQ と QR を作る画面の説明が、
// ガイド・料金ページ・実装とずれないように固定する。
import { describe, expect, it } from 'vitest';
import ja from '@/messages/ja.json';
import en from '@/messages/en.json';
import { readFileSync } from 'node:fs';
import { DISCLOSED_STORE_USDC_PAYMENT } from '@/lib/legal';

describe('トップ FAQ と QR を作る画面の説明の整合', () => {
  it('ウォレットの案内はウォレットのガイドと同じ (試していない Rabby を勧めない)', () => {
    expect(ja.Landing.faqA3).not.toContain('Rabby');
    expect(en.Landing.faqA3).not.toContain('Rabby');
    expect(ja.Landing.faqA3).toContain('PC では MetaMask、スマホでは HashPort Wallet / MetaMask Mobile / マイナウォレット');
    expect(en.Landing.faqA3).toContain('Recommend MetaMask on desktop, and HashPort Wallet / MetaMask Mobile / Myna Wallet on phones');
  });

  // 別チェーンからの支払いは USDC だけで、QR が受け付けるときだけ (params.crossChain === false・分配つき・期限切れでは出ない:
  // components/PaymentForm.tsx の CrossChainHint の enabled)。
  it('別チェーンからの CCTP は USDC だけ・受け付ける QR のときだけ (JPYC は選んだチェーンで払う)', () => {
    expect(ja.Landing.faqA2).toContain('JPYC は選んだチェーンで支払い、USDC は別チェーンからの支払いを受け付ける QR なら Circle CCTP V2 で別チェーンからも支払えます');
    expect(en.Landing.faqA2).toContain('JPYC is paid on the chosen chain; USDC can also be paid from other source chains via Circle CCTP V2 when the QR accepts it');
    expect(ja.Landing.faqA2).not.toContain('自動決済');
  });

  it('USDC のガスレスのガス代は、お客様の上乗せかお店の負担かをお店が選べる (QR を作る画面の負担の欄と同じ)', () => {
    // 負担の欄 (gasLabel) は USDC のガスレスで出る (components/QrGenerator.tsx の hideGasMode)。説明はその欄を指す。
    expect(ja.QrGenerator.payModeGaslessDesc).toContain('お客様の上乗せにするかお店の負担にするかは、下の「ネットワーク手数料の負担方法」で選べます');
    expect(ja.QrGenerator.gasLabel.startsWith('ネットワーク手数料の負担方法')).toBe(true);
    expect(en.QrGenerator.payModeGaslessDesc).toContain('choose below under “Gas-equivalent burden” whether it is added for the customer or absorbed by the shop');
    expect(en.QrGenerator.gasLabel.startsWith('Gas-equivalent burden')).toBe(true);
    expect(ja.QrGenerator.payModeGaslessDesc).not.toContain('お客様が USDC でガスを支払います');
    // お客様の上乗せを選ぶとお客様はガス相当額を USDC で払うので、冒頭は「ガス代なし」でなく「ガス代用のトークンを用意せずに」
    // (en の without gas tokens と同じ・POL や ETH の名前は出さない = tests/components/QrGenerator.test.tsx の和らげ)。
    expect(ja.QrGenerator.payModeGaslessDesc.startsWith('お客様はガス代用のトークンを用意せずに支払えます。')).toBe(true);
    expect(en.QrGenerator.payModeGaslessDesc.startsWith('Customers pay without gas tokens.')).toBe(true);
    expect(en.QrGenerator.payModeGaslessDesc).not.toContain('customers pay gas in USDC');
  });
});

describe('README・FEATURES のデジタル商品の USDC (Base) 購入の利用料', () => {
  // 開示の SoT (lib/legal.ts の DISCLOSED_STORE_USDC_PAYMENT) が 0 bps の間だけ「0%」と書ける。料率を変えたらここが落ちる。
  it('「USDC (Base) 購入は 0%」は SoT の openPayFeeBps = 0 と同じ', () => {
    expect(DISCLOSED_STORE_USDC_PAYMENT.openPayFeeBps).toBe(0);
    expect(DISCLOSED_STORE_USDC_PAYMENT.chainName).toBe('Base');
    expect(readFileSync('README.md', 'utf8')).toContain(
      'for USDC (Base) purchases, which the seller can allow per product, the OpenPay fee is **0%**.',
    );
    const features = readFileSync('docs/FEATURES.md', 'utf8');
    expect(features).toContain('USDC (Base) purchases, when the seller allows them, carry a 0% OpenPay fee');
    expect(features).toContain('For USDC (Base) purchases, which the seller can allow per product, the OpenPay fee is **0%**.');
  });
});
