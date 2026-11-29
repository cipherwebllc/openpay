'use client';

// 店員用リンクの切り替えの確認カード。保存済みのトークンと違う店員用リンクを開いたとき、受注の一覧の
// 代わりに出す (hooks/useOrderStaffToken.ts)。厨房 / ホールのボードと呼出モニターで同じ文言を読む。
// お店を取り違えないための確認で、破壊的な操作ではないので赤は使わない。

import { useTranslations } from 'next-intl';

export function OrderTokenSwitchCard({
  size,
  onSwitch,
  onKeep,
}: {
  // 各画面のサインインのカードと大きさを合わせる (呼出モニターは店頭の大きい画面向けに一回り大きい)。
  size: 'board' | 'monitor';
  onSwitch: () => void;
  onKeep: () => void;
}) {
  const t = useTranslations('OrderFulfillment');
  const large = size === 'monitor';
  const button = large ? 'rounded-xl px-5 py-2.5 text-base font-semibold' : 'rounded-xl px-4 py-2 text-sm font-semibold';
  return (
    <div
      className={
        large
          ? 'rounded-3xl border border-slate-200 bg-white p-8 text-center'
          : 'rounded-2xl border border-slate-200 bg-white p-6 text-center'
      }
    >
      <p className={large ? 'text-base text-slate-700' : 'text-sm text-slate-700'}>
        {t('tokenSwitchPrompt')}
      </p>
      {/* 主ボタン (brand 色・先頭) は安全側の「いまのお店のまま使う」。このカードが出るのは、保存済みの
          リンクがまだ有効なのに別のお店のリンクを開いたとき = 間違いか、だまされて開いたときが多い
          (お店がリンクを再発行したあとは、保存済みが無効なので確認なしで切り替わり、ここへ来ない)。 */}
      <div className="mt-4 flex flex-col justify-center gap-2 sm:flex-row">
        <button
          type="button"
          onClick={onKeep}
          // 透明の枠線 = 枠線つきの隣のボタンと高さを揃える (縦に積んだときに 2px ずれない)。
          className={`${button} border border-transparent bg-brand text-white hover:bg-brand-dark`}
        >
          {t('tokenSwitchKeep')}
        </button>
        <button
          type="button"
          onClick={onSwitch}
          className={`${button} border border-slate-300 bg-white text-slate-700 hover:border-slate-400`}
        >
          {t('tokenSwitchConfirm')}
        </button>
      </div>
    </div>
  );
}
