'use client';

// /history ページの本体。client component (LocalStorage 読み込みのため)。
// page.tsx は server component で metadata だけ管理し、ここを mount する。
//
// 全フィルタ状態 (通貨/状態/検索/期間) をここに集約 → applyHistoryFilters で単一の
// filtered を導出 → list・summary・toolbar(両 CSV) に渡す ("見えるもの = 書き出すもの")。

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useTranslations, useLocale } from 'next-intl';
import { env } from '@/lib/env';
import { HISTORY_MAX_ENTRIES, removeHistoryEntry } from '@/lib/history';
import {
  applyHistoryFilters,
  summarizeHistory,
  EMPTY_HISTORY_FILTERS,
  type HistoryFilters,
} from '@/lib/historyFilters';
import {
  buildLedger,
  applyLedgerFilters,
  ledgerAssetCounts,
  ledgerDirectionCounts,
} from '@/lib/ledger';
import { useHistory } from '@/hooks/useHistory';
import { usePayerReceipts } from '@/hooks/usePayerReceipts';
import { useMarketRates } from '@/hooks/useMarketRates';
import { useSiweSession } from '@/hooks/useSiweSession';
import { useBillingInvoice } from '@/hooks/useBillingInvoice';
import { useCsvPassStatus } from '@/hooks/useCsvPassStatus';
import { NonCustodialNotice } from './NonCustodialNotice';
import { safeDynamic } from './safeDynamic';
import { BillingDueBanner } from './BillingDueBanner';
import { HistoryEmptyState } from './HistoryEmptyState';
import { HistoryRow } from './HistoryRow';
import { LedgerPaidRow } from './LedgerPaidRow';
import { HistoryToolbar } from './HistoryToolbar';
import { HistorySummary } from './HistorySummary';
import { FreeeSyncPanel } from './FreeeSyncPanel';
import { PushNotifyPanel } from './PushNotifyPanel';
import { AccountingAffiliates } from './AccountingAffiliates';
import { PwaInstallHint } from './PwaInstallHint';

// 押したときだけ開くので First Load JS から外し、ページを開いた後に先読みする (bundle 予算)。
const CsvPassModal = safeDynamic('CsvPassModal', () => import('./CsvPassModal').then((m) => m.CsvPassModal));

export function HistoryView() {
  const t = useTranslations('History');
  const locale = useLocale();
  const { entries, hydrated: historyHydrated } = useHistory();
  const { receipts, hydrated: receiptsHydrated } = usePayerReceipts();
  const hydrated = historyHydrated && receiptsHydrated;
  const { data: rates } = useMarketRates();
  const usdcJpy = rates?.usdcJpy;
  const [filters, setFilters] = useState<HistoryFilters>(EMPTY_HISTORY_FILTERS);
  // CSV パス購入モーダルの開閉 (W1)。CSV ボタン押下 (pass ロック時) で開く。購入成功で passLocked が
  // flip しても自動で閉じない (中の success 表示を見せる・閉じるのは利用者の close 操作のみ)。
  // CSV パスの購入モーダル。0 = 閉じている。押すたびに増やして key にし、読み込みに失敗しても次に押せば読み直す。
  const [passModal, setPassModal] = useState(0);
  useEffect(() => {
    if (env.enableCsvPass) CsvPassModal.preload();
  }, []);
  // push 通知タップの着地 (?from=push): 最新の受取エントリを短時間ハイライトして
  // 「鳴った→開いた→この着金」を 1 動作で閉じる。query は読了後に除去 (リロード再発火と
  // SW の既存タブ focus 一致を素の URL に戻すため)。useSearchParams は Suspense 境界を
  // 要求するため使わず、mount 後に window から 1 回読む (SSR/hydration 安全)。
  const [flashFromPush, setFlashFromPush] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('from') !== 'push') return;
    setFlashFromPush(true);
    params.delete('from');
    const rest = params.toString();
    window.history.replaceState(
      null,
      '',
      window.location.pathname + (rest ? `?${rest}` : ''),
    );
    const timer = setTimeout(() => setFlashFromPush(false), 3500);
    return () => clearTimeout(timer);
  }, []);

  // 受取 (HistoryEntry) + 支払い (PayerReceipt) を時系列統合した ledger。方向は保存元で確定。
  const ledger = useMemo(() => buildLedger(entries, receipts), [entries, receipts]);
  // 一覧表示用 (direction を含む全フィルタ適用)。
  const visible = useMemo(
    () => applyLedgerFilters(ledger, filters),
    [ledger, filters],
  );
  // 件数バッジは ledger 全体基準 (他フィルタで変動させない)。通貨/種別とも。
  const counts = useMemo(() => ledgerAssetCounts(ledger), [ledger]);
  const directionCounts = useMemo(
    () => ledgerDirectionCounts(ledger),
    [ledger],
  );

  // 集計 / 会計 CSV は受取(収入)のみ基準。direction フィルタは無視される
  // (applyHistoryFilters は HistoryEntry=受取のみを扱い direction フィールドを持たない)。
  const receivedFiltered = useMemo(
    () => applyHistoryFilters(entries, filters),
    [entries, filters],
  );
  const summary = useMemo(
    () => summarizeHistory(receivedFiltered, usdcJpy),
    [receivedFiltered, usdcJpy],
  );

  const hasEntries = entries.length > 0 || receipts.length > 0;

  // OpenPay 利用料 (a1) の **延滞ゲート**: a1 点灯中、店主が前月分の利用料を延滞している
  // (前月に請求あり + 未払い + 月初猶予超過) ときだけ、履歴をぼかし + 会計CSVをロックする。
  // soft-gate (生tx はエクスプローラで見える・回避可) で、本当の関所はサーバ側 relay ゲート。
  // **fail-open に倒す**: 延滞が**確定**したときだけ締める。未ログイン・読込中・未延滞・a1 OFF・
  // bypass(アルファ) は全て解放 — 履歴閲覧は原則無料で、確定した延滞店だけ締めてリテンションを守る。
  // (判定は /api/billing/invoice の delinquent = relay ゲートと同一のサーバ権威ロジック。)
  const usageFeeActive = env.enableUsageFee;
  const { isSignedIn, isLoading: sessionLoading } = useSiweSession();
  const invoice = useBillingInvoice(isSignedIn && usageFeeActive);
  // a1 延滞ロック (確定した延滞のみ・bypass/未ログイン/読込中は解放)。これは履歴をぼかす唯一の経路。
  const a1Locked =
    usageFeeActive && isSignedIn && invoice.data?.delinquent === true;

  // CSV 24時間パスの CSV ゲート (独立合成・Codex P2)。パス点灯中は有効なパスが確認できるまで CSV を
  // ロックして CsvPassPaywall を出す。**未サインインもパス保持ではありえないのでロック**し、Paywall が
  // 接続→サインイン→100 JPYC のファネルを出す (サインイン導線がここにしか無いため isSignedIn 必須に
  // すると ゲート自体が不到達になる)。bypass(アルファ) 中は status が active=true を返すのでロックしない。
  // **履歴閲覧はぼかさない** (a1 の blur とは別系統・パスは CSV のみ)。Pro ⊃ CSV: server 側 status が
  // pro:exp も見て active を返す (Pro 加入者はパス無しでも解放)。
  const passActive = env.enableCsvPass;
  const passStatus = useCsvPassStatus(isSignedIn && passActive);
  // 読込中 (セッション確認中 or サインイン済で status 取得中) はロック判定を保留し、既保持者に
  // paywall が一瞬出る点滅を防ぐ。確定後のみロックする。**未サインインは必ずロック**する: react-query は
  // query を disable しても前回の data ({active:true}) を残すため、`data?.active !== true` だけだと保持者が
  // サインアウトしても CSV が開いたままになる (Codex 指摘)。`!isSignedIn ||` で signed-out を明示ロック。
  const passResolving =
    passActive && (sessionLoading || (isSignedIn && passStatus.isLoading));
  const passLocked =
    passActive &&
    !passResolving &&
    (!isSignedIn || passStatus.data?.active !== true);

  // CSV ダウンロードのロックは a1 延滞 OR パス未保持 (独立評価)。閲覧ぼかしは a1Locked のみ。
  // UI 操作の制御のみ。CSV は localStorage 履歴からクライアント生成され、保護境界ではない。
  // D5: CSV パスは既定 OFF のまま維持し、server entitlement をデータへのアクセス制御と扱わない。
  const csvLocked = a1Locked || passLocked;
  const feeGated = a1Locked; // 履歴ぼかし + a1 paywall は延滞時のみ (従来挙動を不変に保つ)。

  // 集計 + 一覧 (= 整形表示の「データ部」)。延滞時は blur + overlay でぼかし、CSV は csvLocked。
  const summaryAndList = (
    <>
      <HistorySummary summary={summary} />
      {directionCounts.out > 0 && (
        <p className="text-[11px] text-slate-500">
          {t('summaryReceivedOnlyNote')}
        </p>
      )}
      {visible.length === 0 ? (
        <p className="rounded-xl bg-white px-4 py-8 text-center text-sm text-slate-500 shadow-card ring-1 ring-slate-200/70">
          {t('filterEmpty')}
        </p>
      ) : (
        <ul className="space-y-2">
          {visible.map((it) =>
            it.direction === 'in' && it.received ? (
              <HistoryRow
                key={it.id}
                entry={it.received}
                onRemove={removeHistoryEntry}
                flash={
                  flashFromPush &&
                  it.id ===
                    visible.find((v) => v.direction === 'in' && v.received)?.id
                }
              />
            ) : it.paid ? (
              <LedgerPaidRow key={it.id} receipt={it.paid} />
            ) : null,
          )}
        </ul>
      )}
    </>
  );

  // 整形表示・CSV の「データ部」。閲覧は原則無料で、延滞 (feeGated) のときだけ CSV ロック +
  // 一覧/集計をぼかして利用料の支払い (/billing) へ誘導する。freee 連携パネルは無料機能で
  // ゲート外 (下で別途描画・延滞でも使える = freee 有料アプリ規約の「対価必須」状態を作らない)。
  const dataSections = (
    <>
      <HistoryToolbar
        entries={receivedFiltered}
        filters={filters}
        onFiltersChange={setFilters}
        counts={counts}
        directionCounts={directionCounts}
        usdcJpy={usdcJpy}
        csvLocked={csvLocked}
        csvLockReason={a1Locked ? 'fee' : 'pass'}
        // pass ロック時に CSV ボタン押下で購入モーダルを開く (a1 延滞 'fee' では disabled なので無効)。
        onCsvPassRequired={() => setPassModal((n) => n + 1)}
        // パス保持中の有効期限 (パス点灯 + status active 時のみ・bypass/未付与は null で「有効: …」非表示)。
        csvPassExpiresAt={
          passActive && passStatus.data?.active === true
            ? (passStatus.data?.expiresAt ?? null)
            : null
        }
      />
      {feeGated ? (
        <div className="relative">
          <div
            className="pointer-events-none select-none space-y-4 blur-sm"
            aria-hidden
          >
            {summaryAndList}
          </div>
          <div className="absolute inset-0 z-10 flex items-start justify-center p-4">
            <div className="mt-8 w-full max-w-sm rounded-xl border border-amber-300 bg-white/95 p-4 text-center shadow-sm">
              <p className="text-sm font-semibold text-slate-900">
                {t('feeGateTitle')}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-slate-600">
                {t('feeGateBody')}
              </p>
              <Link
                href={`/${locale}/billing`}
                className="mt-3 inline-block rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
              >
                {t('feeGateCta')}
              </Link>
            </div>
          </div>
        </div>
      ) : (
        summaryAndList
      )}
    </>
  );

  return (
    <div className="mx-auto w-full max-w-3xl">
      <section className="space-y-4">
        <div>
          <h2 className="text-xl font-bold text-slate-900">{t('pageTitle')}</h2>
          <p className="mt-1 text-sm text-slate-600">{t('pageDescription')}</p>
        </div>

        <NonCustodialNotice variant="full" />

        {/* 予告バナー: 利用料が未払いで猶予中のときだけ非ブロッキングで告知 (延滞後はゲートが引き継ぐ)。 */}
        <BillingDueBanner />

        {hydrated && hasEntries && (
          <p className="text-[11px] text-slate-500">
            {t('browserScopeNote', {
              count: entries.length,
              max: HISTORY_MAX_ENTRIES,
            })}
          </p>
        )}

        {/* 履歴に出ない入金 (USDC や、印刷した QR での入金など) があることと、その一覧のガイド (/guide/history) への 1 行。
            履歴が空のときこそ要る (払われたのに出ない) ので、件数によらず hydrate 後に出す。リンクの名前は可視の文字 (掟 8)。 */}
        {hydrated && (
          <p className="text-[11px] text-slate-500">
            {t.rich('notInHistoryNote', {
              link: (chunks) => (
                <Link
                  href={`/${locale}/guide/history`}
                  prefetch={false}
                  className="font-medium text-emerald-700 underline underline-offset-2 hover:text-emerald-900"
                >
                  {chunks}
                </Link>
              ),
            })}
          </p>
        )}

        {/* 閲覧は無料。CSV ダウンロードのみ csvLocked で toolbar 内ロック + paywall を出す。 */}
        {!hydrated ? (
          <div className="h-32" aria-hidden />
        ) : !hasEntries ? (
          <HistoryEmptyState />
        ) : (
          dataSections
        )}

        {/* freee 連携は無料機能。basic ゲートの外に置き、未払いユーザーも使えるようにする
            (freee の有料アプリ規約を回避するため「対価を払わないと使えない」状態を作らない)。 */}
        {hydrated && hasEntries && env.enableFreeeSync && (
          <FreeeSyncPanel entries={receivedFiltered} usdcJpy={usdcJpy} />
        )}

        {/* Web Push 着金通知 (flag OFF / 未サインイン / 非対応は panel 内で自動 inert)。
            hydrate 後にだけ mount (SSR skeleton のチラつき回避)。 */}
        {hydrated && <PushNotifyPanel />}

        <AccountingAffiliates />

        {/* A2HS 導線: 売上確認を毎日開く店主に、ホーム画面への追加を提案する。
            hydrate 後にだけ出す (loading skeleton のチラつきを避ける)。standalone /
            dismiss 済は PwaInstallHint 側で自動非表示。 */}
        {hydrated && (
          <PwaInstallHint
            title={t('installHintTitle')}
            iosStep3={t('installHintIosStep3')}
          />
        )}
      </section>

      {/* CSV パス購入モーダル (W1)。CSV ボタン押下 (pass ロック時) で開く。購入成功で passLocked が
          flip しても自動で閉じない (中の success 表示を見せる)。 */}
      {passModal > 0 && <CsvPassModal key={passModal} open onClose={() => setPassModal(0)} />}
    </div>
  );
}
