// 決済QR の会計のカードで、JPYC のガスレス (回収) の手数料が出るときだけ、利用料を 0 円にする道 (通常決済) を 1 行で添える。
// 2026-12-02 user 承認の文言。お客様の支払い画面 (RecoverFeeNotice を共有) には出さない (この部品はお店の画面だけ)。

import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import ja from '../../messages/ja.json';
import en from '../../messages/en.json';
import { QrAmountSection } from '@/components/qr/QrAmountSection';
import { readQrSettings } from '@/hooks/useQrSettings';
import { defaultDeploymentForSymbol } from '@/lib/tokens';

const noop = () => {};

function Providers({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="ja" messages={ja}>
      {children}
    </NextIntlClientProvider>
  );
}

function Section({ recoverBillAmount }: { recoverBillAmount: bigint | null }) {
  return (
    <QrAmountSection
      header={<span>設定</span>}
      settings={readQrSettings()}
      setSettings={noop}
      deployment={defaultDeploymentForSymbol('jpyc')}
      mode="amount"
      setMode={noop}
      amount="100"
      setAmount={noop}
      resetConvert={noop}
      fiatHint={null}
      rateHint={null}
      canShowConvert={false}
      rateOk={false}
      convert={null}
      convertExpired={false}
      convertRemaining={0}
      convertTargetDisplay=""
      convertAnchorDisplay=""
      applyConvert={noop}
      recalcConvert={noop}
      revertConvert={noop}
      fxWarning={null}
      acknowledgeFxWarning={noop}
      recoverBillAmount={recoverBillAmount}
      recoverGasMode="merchant"
      discount={null}
      chargeText={null}
    />
  );
}

describe('QrAmountSection: ガスレスの手数料の下の 1 行', () => {
  it('JPYC のガスレスの手数料が出るとき、0 円にする道を添える', () => {
    render(<Section recoverBillAmount={100n * 10n ** 18n} />, { wrapper: Providers });
    expect(screen.getByText(ja.QrGenerator.gaslessFeeHint)).toBeInTheDocument();
  });

  it('ガスレスの手数料が無いとき (通常決済・USDC・お店負担・金額なし) は出さない', () => {
    render(<Section recoverBillAmount={null} />, { wrapper: Providers });
    expect(screen.queryByText(ja.QrGenerator.gaslessFeeHint)).toBeNull();
  });

  it('文言 (ja・en) は承認どおり', () => {
    expect(ja.QrGenerator.gaslessFeeHint).toBe(
      'お客様はガス代なしで払えます。利用料を 0 円にするなら、通常決済（お客様がガス代を払う）に切り替えられます。',
    );
    expect(en.QrGenerator.gaslessFeeHint).toBe(
      'Your customers pay without gas. To make the fee 0, you can switch to standard payment, where the customer pays the network fee.',
    );
  });
});
