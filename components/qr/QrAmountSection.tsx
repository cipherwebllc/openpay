'use client';

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'next-intl';
import { RecoverFeeNotice } from '../RecoverFeeNotice';
import { buildRecoverFeeDisplay } from '@/lib/recoverFeeDisplay';
import { GASLESS_RELAY_MAX_JPYC } from '@/lib/gaslessRelayLimit';
import { QuickAmountEditor } from './QuickAmountEditor';
import { ConvertPanel } from './ConvertPanel';
import { DiscountField } from '../DiscountField';
import type { DiscountInput } from '@/hooks/useDiscountInput';
import { QUICK_AMOUNT_MAX, type QrSettings } from '@/hooks/useQrSettings';
import type { TokenDeployment } from '@/lib/tokens';
import type { GasMode } from '@/lib/fee';
import { editGroupedAmount, groupAmountDigits, normalizeAmountList, truncateAmount } from '@/lib/amount';

export type Mode = 'amount' | 'static';

type ConvertPanelProps = ComponentProps<typeof ConvertPanel>;

const noopSubscribe = () => () => {};

// 会計のカード (2026-10 磨き上げ P2): 先頭にお店の設定の要約 (header)、その下に金額を主役に置く
// (金額 / よく使う金額 / 他の通貨建て / 手数料の開示)。通貨・チェーン・受取先・支払い方法は「お店の設定」シートへ。
// 金額・モード・FX・保存設定の状態は QrGenerator が持つ。ここは描画と、いまの通貨のよく使う金額の編集だけ。
export function QrAmountSection({
  header,
  settings,
  setSettings,
  deployment,
  mode,
  setMode,
  amount,
  setAmount,
  resetConvert,
  fiatHint,
  rateHint,
  canShowConvert,
  rateOk,
  convert,
  convertExpired,
  convertRemaining,
  convertTargetDisplay,
  convertAnchorDisplay,
  applyConvert,
  recalcConvert,
  revertConvert,
  fxWarning,
  acknowledgeFxWarning,
  recoverBillAmount,
  recoverGasMode,
  discount,
  chargeText,
}: {
  /** カードの先頭 (お店の設定の要約)。 */
  header: ReactNode;
  settings: QrSettings;
  setSettings: Dispatch<SetStateAction<QrSettings>>;
  deployment: TokenDeployment;
  mode: Mode;
  setMode: Dispatch<SetStateAction<Mode>>;
  amount: string;
  setAmount: Dispatch<SetStateAction<string>>;
  resetConvert: () => void;
  fiatHint: string | null;
  /** USDC のときの参考レート (例「1 USDC ≈ ¥158.19 (参考)」)。null なら出さない。 */
  rateHint: string | null;
  canShowConvert: boolean;
  rateOk: boolean;
  convert: ConvertPanelProps['convert'];
  convertExpired: boolean;
  convertRemaining: number;
  convertTargetDisplay: string;
  convertAnchorDisplay: string;
  applyConvert: () => void;
  recalcConvert: () => void;
  revertConvert: () => void;
  fxWarning: ConvertPanelProps['fxWarning'];
  acknowledgeFxWarning: () => void;
  recoverBillAmount: bigint | null;
  recoverGasMode: GasMode;
  /** 値引き (任意・plans/discount-common.md)。金額ありの QR・為替換算なしのときだけ渡す (null = 出さない)。 */
  discount: DiscountInput | null;
  /** 値引き後の請求金額 (例「980 JPYC」)。使える値引きがあるときだけ。 */
  chargeText: string | null;
}) {
  const t = useTranslations('QrGenerator');
  // 手数料の開示 (RecoverFeeNotice) と同じ計算で、ガスレスで受け付けられる額かを見る (0 円にする道の 1 行に使う)。
  // 受け付けられる = 手数料より大きく (tooSmall でない)、relay の 1 回の上限 (既定 5 万 JPYC の固定コピー・
  // lib/gaslessRelayLimit.ts。お客様が払う額 = 請求額) 以下。超える額では relay が断るので「ガス代なしで払えます」が偽になる。
  const recoverFee =
    recoverBillAmount !== null ? buildRecoverFeeDisplay(recoverBillAmount, deployment.chainId, recoverGasMode) : null;
  const showGaslessFeeHint =
    recoverFee !== null &&
    !recoverFee.tooSmall &&
    recoverBillAmount !== null &&
    recoverBillAmount <= GASLESS_RELAY_MAX_JPYC * 10n ** BigInt(deployment.decimals);
  const amountInputRef = useRef<HTMLInputElement>(null);
  // 開いたら金額欄に focus を置く (すぐ金額を打てるように)。HTML の autofocus 属性は使わない: server の HTML に
  // 出ると focus を移すのはブラウザで、WebKit は描画が遅いと後から移し、そのとき別の要素にある focus (設定ボタンや
  // 開いたシート) も奪う (仕様にある「もう focus があれば autofocus しない」の判定が WebKit に無い)。
  // どう開いたかで分ける (マウントした時点の値を覚える・hydrate 中だけ server の値 true が返る)。
  // - ページを開いた直後 (hydrate): まだ何も focus されていない (body か null) ときだけ移す。hydrate までの間に
  //   ユーザーが移した focus は奪わない。スクロールもしない (それまでに下へスクロールした人を引き戻さない)。
  // - タブの切替などで client だけでマウント: 押したタブのボタンに focus があっても金額欄へ移す (以前の autoFocus と同じ)。
  // どちらでも、開いているモーダルの中の focus は奪わない。
  const hydrating = useSyncExternalStore(noopSubscribe, () => false, () => true);
  const mountedByHydration = useRef(hydrating);
  useEffect(() => {
    const active = document.activeElement;
    if (active?.closest('[aria-modal="true"]')) return;
    const byHydration = mountedByHydration.current;
    if (byHydration && active && active !== document.body) return;
    amountInputRef.current?.focus({ preventScroll: byHydration });
  }, []);
  // 値引きを開いている間は、入力欄が「値引き前の金額」だと分かるように見出しを変える (請求金額は値引きの下に出す)。
  const amountLabel = discount?.open
    ? t('amountLabelBeforeDiscount', { symbol: deployment.displaySymbol })
    : t('amountLabel', { symbol: deployment.displaySymbol });
  // 金額は桁区切りつきで見せる (1500 → 1,500・よく使う金額や QR の画面と同じ表記)。持つ値は区切りなしのまま
  // (QR の URL に入るのはこの値)。編集ごとに caret より左の文字の数 (区切りを除く) を覚えておき、描画後に同じ
  // 位置へ戻す (区切りが増減しても末尾へ飛ばない)。値が変わらない編集でも描画し直して置き直す。
  const caretLeftRef = useRef<number | null>(null);
  const [, setCaretTick] = useState(0);
  useLayoutEffect(() => {
    const el = amountInputRef.current;
    const left = caretLeftRef.current;
    caretLeftRef.current = null;
    if (!el || left === null || document.activeElement !== el) return;
    let pos = 0;
    for (let seen = 0; pos < el.value.length && seen < left; pos += 1) {
      if (el.value[pos] !== ',') seen += 1;
    }
    el.setSelectionRange(pos, pos);
  });
  const [editingQuick, setEditingQuick] = useState(false);

  // クイック金額は token (JPYC=円 / USDC=ドル) ごとに独立。エディタ・適用とも
  // 現在の token のサブリストだけを操作する。
  const tokenQuickAmounts = settings.quickAmounts[settings.token];

  function updateQuickAmount(idx: number, value: string) {
    setSettings((s) => ({
      ...s,
      quickAmounts: {
        ...s.quickAmounts,
        [s.token]: s.quickAmounts[s.token].map((q, i) =>
          i === idx ? truncateAmount(value, deployment.decimals) : q,
        ),
      },
    }));
  }

  function addQuickAmount() {
    setSettings((s) => ({
      ...s,
      quickAmounts: {
        ...s.quickAmounts,
        [s.token]: [...s.quickAmounts[s.token], ''],
      },
    }));
  }

  function removeQuickAmount(idx: number) {
    setSettings((s) => {
      const next = s.quickAmounts[s.token].filter((_, i) => i !== idx);
      return {
        ...s,
        quickAmounts: {
          ...s.quickAmounts,
          [s.token]: next.length > 0 ? next : [''],
        },
      };
    });
  }

  // 現在の token decimals に合わせて truncate してから表示・適用する。truncate 後に
  // 重複した値は除外 (例: 0.1234567890123 と 0.1234567890124 を保存 → USDC では
  // どちらも 0.123456 に潰れるので片方のみ残す)。
  const activeQuickAmounts = useMemo(
    () => normalizeAmountList(tokenQuickAmounts, deployment.decimals),
    [tokenQuickAmounts, deployment.decimals],
  );

  return (
    <section
      aria-labelledby="qr-amount-heading"
      className="rounded-2xl bg-white shadow-card ring-1 ring-slate-200/70 print:hidden"
    >
      <div className="border-b border-slate-100 px-5 py-4">{header}</div>
      <div className="space-y-4 px-5 pb-5 pt-4">
        {/* 狭い画面 (英語・360px) では切替を次の行の右へ回す (見出しを 2 行に割らない・カードからはみ出さない)。 */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 id="qr-amount-heading" className="whitespace-nowrap text-sm font-semibold text-slate-700">
            {amountLabel}
          </h2>
          {/* 金額指定 / 据え置き (金額なし) の切替。金額が主役なので小さく右に置く。 */}
          <div className="ml-auto inline-flex shrink-0 rounded-full bg-slate-100 p-0.5">
            {(
              [
                ['amount', t('modeAmount')],
                ['static', t('modeStatic')],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                onClick={() => {
                  if (m === 'amount' && mode === 'static') {
                    // iOS のキーボードを開けるよう、表示を反映してからタップ中に focus する。
                    flushSync(() => setMode('amount'));
                    amountInputRef.current?.focus();
                  } else {
                    setMode(m);
                  }
                  resetConvert();
                }}
                className={`rounded-full px-2.5 py-1 text-xs font-semibold transition ${
                  mode === m
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* 非表示でも node を保持し、再表示で入力欄を作り直さない。 */}
        <div className="space-y-4" hidden={mode !== 'amount'}>
          {/* 金額ヒーロー: 入力欄を「表示器」化して数字を主役に。通貨記号は控えめな接尾、
              その下に参考円とレート (USDC のみ・JPYC は ¥ ペッグで冗長ゆえ非表示)。 */}
          <div className="rounded-2xl bg-slate-50 px-5 py-4 ring-1 ring-slate-200 transition focus-within:bg-white focus-within:ring-2 focus-within:ring-brand">
            <div className="flex items-baseline gap-2">
              <input
                ref={amountInputRef}
                type="text"
                inputMode="decimal"
                value={groupAmountDigits(amount)}
                onChange={(e) => {
                  const el = e.target;
                  const edit = editGroupedAmount({
                    value: el.value,
                    caret: el.selectionStart ?? el.value.length,
                    inputType: (e.nativeEvent as InputEvent).inputType ?? '',
                    prev: amount,
                    decimals: deployment.decimals,
                  });
                  caretLeftRef.current = edit.caretLeft;
                  if (edit.amount === amount) setCaretTick((n) => n + 1);
                  setAmount(edit.amount);
                  resetConvert();
                }}
                // 空のときに淡い例の額 (1,000) は出さない (2026-11-03 user 裁定)。淡い色では読めず (白地で 1.48:1)、
                // 濃くすると額がもう入っているように見える。額はすぐ下の「よく使う金額」から 1 タップでも入る。
                aria-label={amountLabel}
                className="min-h-11 min-w-0 flex-1 bg-transparent text-right text-4xl font-bold tabular-nums tracking-tight text-slate-900 focus:outline-none sm:text-5xl"
              />
              <span className="shrink-0 text-lg font-semibold text-slate-500">
                {deployment.displaySymbol}
              </span>
            </div>
            {fiatHint && (
              <div className="mt-1 text-right text-sm font-medium text-slate-500">
                {fiatHint}
              </div>
            )}
            {rateHint && (
              <div className="mt-0.5 text-right text-xs text-slate-500">{rateHint}</div>
            )}
          </div>

          {/* 値引き (任意)。使わない店には「値引きを追加」の 1 行だけ。使える値引きがあれば値引き後の請求金額を添える。 */}
          {discount && (
            <div className="space-y-2 text-sm">
              <DiscountField
                discount={discount}
                idPrefix="qr"
                symbol={deployment.displaySymbol}
                decimals={deployment.decimals}
              />
              {chargeText && (
                <p className="flex items-baseline justify-between px-1">
                  <span className="font-semibold text-slate-700">{t('bottomAmountLabel')}</span>
                  <span className="text-xl font-bold tabular-nums text-slate-900">{chargeText}</span>
                </p>
              )}
            </div>
          )}

          {/* よく使う金額: 1 行のチップ (通貨記号は金額欄に 1 度だけ・読み上げには付ける)。編集は右の小さなボタンから。 */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500">{t('quickAmountsTitle')}</span>
              <button
                type="button"
                onClick={() => setEditingQuick((v) => !v)}
                aria-expanded={editingQuick}
                className="text-xs font-semibold text-brand hover:underline"
              >
                {editingQuick ? t('quickAmountsDone') : t('quickAmountsEdit')}
              </button>
            </div>
            {activeQuickAmounts.length > 0 && (
              <div className="grid grid-cols-4 gap-2">
                {activeQuickAmounts.map((q) => {
                  const selected = amount === q;
                  return (
                    <button
                      key={q}
                      type="button"
                      onClick={() => {
                        setAmount(q);
                        resetConvert();
                      }}
                      className={`truncate rounded-full border px-2 py-2 text-sm font-semibold tabular-nums transition ${
                        selected
                          ? 'border-brand bg-brand/5 text-brand-dark'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-brand hover:text-brand-dark'
                      }`}
                    >
                      {groupAmountDigits(q)}
                      <span className="sr-only"> {deployment.displaySymbol}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {editingQuick && (
              <QuickAmountEditor
                items={tokenQuickAmounts}
                max={QUICK_AMOUNT_MAX}
                onUpdate={updateQuickAmount}
                onAdd={addQuickAmount}
                onRemove={removeQuickAmount}
              />
            )}
          </div>
        </div>
        {mode === 'static' && (
          <p className="rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-500">
            {t('staticHint')}
          </p>
        )}

        <ConvertPanel
          canShowConvert={canShowConvert}
          rateOk={rateOk}
          convert={convert}
          convertExpired={convertExpired}
          convertRemaining={convertRemaining}
          convertTargetDisplay={convertTargetDisplay}
          convertAnchorDisplay={convertAnchorDisplay}
          amount={amount}
          displaySymbol={deployment.displaySymbol}
          isUsdc={settings.token === 'usdc'}
          onApply={applyConvert}
          onRecalc={recalcConvert}
          onRevert={revertConvert}
          fxWarning={fxWarning}
          onAcknowledgeFxWarning={acknowledgeFxWarning}
        />

        <RecoverFeeNotice
          billAmount={recoverBillAmount}
          chainId={deployment.chainId}
          gasMode={recoverGasMode}
          tone="neutral"
          groupDigits
        />
        {/* お店の画面だけ (RecoverFeeNotice はお客様の支払い画面と共有なので、0 円にする道はここで添える)。
            手数料の開示が出て、その金額をガスレスで受け付けられるとき (JPYC のガスレス = 回収・金額指定・
            金額が手数料より大きい) に限る。受け付けられない額 (tooSmall) では「ガス代なしで払えます」が偽になる。 */}
        {showGaslessFeeHint && <p className="mt-2 text-xs leading-relaxed text-slate-600">{t('gaslessFeeHint')}</p>}
      </div>
    </section>
  );
}
