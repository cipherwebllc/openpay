// 額が入って初めて出る署名の説明は、読み込む間に親の表示を巻き込まない (loading を渡すと next/dynamic が自分の Suspense 境界を持つ)。
// 境界が無いとフォーム全体が一瞬隠れ、額の欄のフォーカスが外れて入力が途切れる。jsdom では起きないので宣言を確かめる。
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it.each(['PaymentForm', 'TipForm', 'CheckoutForm', 'NativeTipForm'])('%s の SignReassurance は loading を持つ', (form) => {
  const source = readFileSync(`components/${form}.tsx`, 'utf8');
  const declaration = source.match(/const SignReassurance = dynamic\(([\s\S]*?)\n\);/)?.[1];
  expect(declaration).toContain('loading: () => null');
});
