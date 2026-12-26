'use client';

// CrossChainHint — PaymentForm の augmentation panel。
// direct path 可能 / amount 0 / token != usdc / crossChain=false なら非表示
// (= 既存 Pay button / OnrampCta に委譲)。cross-chain options が 1 件以上ある時に
// CrossChainSourceChooser を表示、user 選択で executeOption を呼ぶ。
//
// phase 4b-1.7 リファクタ: 旧 UI は auto-decision 1 経路を提示するだけだったが、
// buyer が複数 chain (Avalanche / Polygon / Base 等) に USDC を持つケースで
// 「能動的 source 選択 + per-chain fee 内訳」を提供する。direct path は
// chooser に含めるが、既存の direct 経路 (useBatchPayment / useStandardPayment)
// に委譲するため execute は no-op (= 既存 Pay button が処理する)。

import { useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { formatUnits, type Address } from 'viem';
import { useTranslations } from 'next-intl';
import { useCrossChainPayment, type Continuation } from '@/hooks/useCrossChainPayment';
import type { ExecuteResult } from '@/hooks/useCrossChainPayment';
import { CrossChainRecoveryBurnBlockedError, type CrossChainProgress } from '@/lib/crossChain/execute';
import type { PathOption } from '@/lib/crossChain/pathEnumerator';
import { isForwardOnlyDestination, CROSS_CHAIN_DISABLED } from '@/lib/crossChain/config';
import { ResumeStoreReadError, ResumeStoreWriteError } from '@/lib/crossChain/resumeStore';
import { blockExplorerUrl } from '@/lib/chains';
import { CrossChainSourceChooser } from './CrossChainSourceChooser';
import { shortAddress } from '@/lib/format';
import { logger } from '@/lib/logger';

// 中断再開でしか描画されない説明パネルなので、/pay・/tip の First Load JS には載せない
// (予算は既に上限張り付き — 掟: 増えたら予算を上げる前にまず code-split)。
const CrossChainGatewayRecoveryPanel = dynamic(() => import('./CrossChainGatewayRecoveryPanel').then((m) => m.CrossChainGatewayRecoveryPanel), { ssr: false });

const CrossChainForwardPendingPanel = dynamic(() => import('./CrossChainForwardPendingPanel').then((m) => m.CrossChainForwardPendingPanel), { ssr: false });

const CrossChainBurnUnresolvedPanel = dynamic(
  () =>
    import('./CrossChainBurnUnresolvedPanel').then(
      (m) => m.CrossChainBurnUnresolvedPanel,
    ),
  { ssr: false },
);

export interface CrossChainHintProps {
  /** PaymentForm の token (token !== 'usdc' なら hint を出さない) */
  token: 'usdc' | 'jpyc';
  /** crossChain が許可されているか (URL の crossChain flag) */
  enabled: boolean;
  /** merchant 受取 chain id */
  targetChainId: number;
  /** merchant 受取 address */
  recipient: Address;
  /** 請求額 (invoice amount, atomic)。顧客は source USDC でこの額を支出。
   *  ネットワークガスは native (ETH/POL) 別途負担で USDC 額には含めない。 */
  requiredAtomic: bigint;
  /** OpenPay 利用料の送り先 (operator)。fee=0 (Phase 1 alpha) では使われない。 */
  feeReceiver: Address;
  /** USDC decimals (= 6)。表示で formatUnits に使う */
  displayDecimals: number;
  /** USDC token address (paymentLog 用) */
  tokenAddress: Address;
  /** 同一チェーンの直接送金がガスレスか (= ガスレス決済モードで paymaster が効く)。
   *  cross-chain (Gateway/CCTP) は常にガス顧客負担なので chooser で「直接送金=ガスレス /
   *  cross-chain=ガス代要」を出し分けるために使う。standard モードや paymaster 無効時は
   *  false (直接送金もガス顧客負担)。 */
  directIsGasless: boolean;
  /** 親の通常決済が pending / unknown / success の間、cross-chain execute だけを止める。 */
  executionDisabled?: boolean;
  /** 同じ請求に同一チェーンで送った支払いの結果が分からない間は true。新しい送金だけを止める (既存の送金の続きは通す)。 */
  newTransferBlocked?: boolean;
  /** この画面の別チェーン払いが済んだ後は true。前に始めた送金の続きだけを出し、新しい送金は出さない。 */
  paymentCompleted?: boolean;
  /** 実行中または不可逆境界到達後の親 Pay 排他状態を通知する。 */
  onExecutingChange?: (executing: boolean) => void;
  /** onExecutingChange(true) の理由が、いまの額の記録を調べている間だけなら true (親は支払いを止めたまま、額の欄は閉じない)。 */
  onRecordScanChange?: (scanning: boolean) => void;
  /** cross-chain 完了結果を親の成功 UI へ伝える。 */
  onSuccess?: (result: ExecuteResult) => void;
  /** 実行中に別の口座でつなぎ直している間は true (useCrossChainSession)。親の支払いは、作り直した部品が走査して報告するまで塞ぐ。 */
  suspended?: boolean;
  /** 支払いの実行中 (再確認も含む) だけ true (ロックは含めない)。onSuccess の後に false を伝える。 */
  onRunningChange?: (running: boolean) => void;
  /** execute 開始時点の請求額を親に snapshot させる。 */
  onAttemptStart?: (amount: bigint) => void;
}

// 走査結果を持たない hook (test の stub 等) でも参照が毎描画で変わらないようにする。
const NO_SOURCES: readonly number[] = [];

export function CrossChainHint(props: CrossChainHintProps) {
  const t = useTranslations('CrossChainHint');
  const { onSuccess, onExecutingChange, onRecordScanChange, onRunningChange, suspended = false } = props;
  // hook は常に呼ぶ (条件付きフック禁止)、enabled=false で react-query が skip。
  // CROSS_CHAIN_DISABLED env が ON のときは incident response として hook 全停止。
  const attemptedAtomicRef = useRef<bigint | null>(null);
  const hook = useCrossChainPayment({
    targetChainId: props.targetChainId,
    requiredAtomic: props.requiredAtomic,
    recipient: props.recipient,
    feeReceiver: props.feeReceiver,
    newTransferBlocked: props.newTransferBlocked,
    paymentCompleted: props.paymentCompleted,
    suspended,
    onAttemptStart: (amount) => {
      attemptedAtomicRef.current = amount;
      props.onAttemptStart?.(amount);
    },
    enabled:
      !CROSS_CHAIN_DISABLED &&
      props.token === 'usdc' &&
      props.enabled &&
      props.requiredAtomic > 0n,
  });
  const {
    decision,
    pathOptions: hookPathOptions,
    progress,
    isExecuting,
    isCommitted,
    result,
    error,
  } = hook;
  const successNotifiedHashRef = useRef<string | null>(null);
  // user 選択 state。default = options[0] (auto-best、enumerator は direct →
  // gateway → cctp-v2 / balance 降順で sort 済)。options 変化に追従するため
  // useEffect で再同期。
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // A-1: 保存済みの CCTP の burn の証拠がある送金元 / 記録が読めない送金元 (hook の走査結果)。
  const cctpRecoverySources = hook.cctpRecoverySources ?? NO_SOURCES;
  const cctpUnreadableSources = hook.cctpUnreadableSources ?? NO_SOURCES;
  // A-1: CCTP の再開 (残高が請求額を割った source は hook が recoveryOnly で足す) を、残高の取得中や
  // 経路判定が onramp (どの chain も残高不足) のとき・別の送金元の記録が読めないときに隠さない。
  // decision は残高だけで決まるため、pathOptions だけでは下の onramp 判定を越えられない。再開できるかは
  // recoveryOnly の印ではなく、保存済みの burn の証拠がある送金元かで決める (残高が足りれば通常の選択肢)。
  const hasCctpRecovery = hookPathOptions.some((o) => o.kind === 'cctp-v2' &&
    (o.recoveryOnly || cctpRecoverySources.includes(o.sourceChainId)));
  // A-1: Gateway の記録を確かめて解除できると分かっても (置き換えを待つ等で) 記録が残る間は Gateway のパネルが
  // 出続ける。CCTP の記録もあるとパネルが CCTP の回復 (再開・記録の確かめ直し) を覆って操作が無くなるので、
  // そのときはパネルを残したまま、その下に CCTP の回復を出す (Gateway の状態と再確認も見えたままにするため。
  // 新しい送金はどちらも関所 assertNoUnresolvedRecovery を通る)。Gateway の回復はパネルが受け持つので、
  // 下の chooser からは Gateway の回復専用の選択肢を外す。enabled 等で CCTP の UI が出ない請求は従来どおり。
  const showCctpBelowGateway = !!hook.gatewayRecovery && hook.gatewayRecovery.kind !== 'scanning' &&
    !!hook.gatewayReleasable && (hasCctpRecovery || !!hook.cctpRecoveryUnreadable) &&
    !CROSS_CHAIN_DISABLED && props.token === 'usdc' && props.enabled && props.requiredAtomic > 0n;
  // 支払いが済んだのにこの部品が結果を持たない間 (Gateway は請求や口座が変わると結果を手放す) は、新しい送金を出さない。
  const resumeOnly = !!props.paymentCompleted && !result;
  const pathOptions = useMemo(() => showCctpBelowGateway || resumeOnly
    ? hookPathOptions.filter((o) => o.kind === 'gateway' && o.recoveryOnly ? !showCctpBelowGateway
      : !resumeOnly || (o.kind === 'cctp-v2' && (o.recoveryOnly || cctpRecoverySources.includes(o.sourceChainId))))
    : hookPathOptions,
  [showCctpBelowGateway, resumeOnly, hookPathOptions, cctpRecoverySources]);
  useEffect(() => {
    if (pathOptions.length === 0) {
      setSelectedKey(null);
      return;
    }
    // 現選択が options から消えた場合のみ再 default。既選択が残っていれば維持。
    setSelectedKey((cur) => {
      if (cur && pathOptions.some((o) => o.key === cur)) return cur;
      return pathOptions[0].key;
    });
  }, [pathOptions]);
  const selectedOption =
    pathOptions.find((o) => o.key === selectedKey) ?? null;
  const hasGatewayRecovery = pathOptions.some((o) => o.kind === 'gateway' && o.recoveryOnly);

  // Sentry observability。useEffect は早期 return 前に呼ぶ必要があるため
  // (React rules of hooks)、内部 if guard で空 trigger を抑止する。
  useEffect(() => {
    if (result) {
      logger.info('cross-chain.execute.success', {
        bridge: result.path,
        destChainId: result.destChainId,
        mintTxHash: result.mintTxHash,
        recipient: props.recipient,
        valueAtomic: (
          attemptedAtomicRef.current ?? props.requiredAtomic
        ).toString(),
      });
      const identity = result.path === 'gateway' ? `${result.transferSpecHash}:${result.mintTxHash ?? ''}` : result.mintTxHash;
      if (successNotifiedHashRef.current !== identity) {
        successNotifiedHashRef.current = identity;
        onSuccess?.(result);
      }
    }
  }, [result, props.recipient, props.requiredAtomic, onSuccess]);

  useEffect(() => {
    // 成功は onSuccess 側の settled lock に引き継ぐ。失敗時は不可逆境界前だけ false に
    // 戻し、burn / attestation 後は親の通常 Pay を同一 mount 中ずっと封鎖する。
    // A-1: CCTP の保存記録の走査中も塞ぐ (走査完了と committed は同じ描画で立つので、外れる瞬間を作らない)。
    const locked = isExecuting || isCommitted || (!!hook.pendingRecovery && hook.pendingRecovery.kind !== 'scanning');
    const scanning = hook.pendingRecovery?.kind === 'scanning' || hook.gatewayRecovery?.kind === 'scanning' || !!hook.cctpRecoveryScanning;
    onExecutingChange?.(suspended || (!result && (locked || scanning)));
    // suspended の間は、次の口座の記録をまだ調べていないので、調べ終わったとは伝えない。
    if (!suspended) onRecordScanChange?.(!result && !locked && scanning);
  }, [suspended, isCommitted, isExecuting, result, onExecutingChange, onRecordScanChange, hook.pendingRecovery, hook.gatewayRecovery, hook.cctpRecoveryScanning]);

  // 親は false を受けてこの部品を作り直すことがあるので、結果を伝える上の effect より後に置く。
  useEffect(() => { onRunningChange?.(isExecuting); }, [isExecuting, onRunningChange]);

  useEffect(() => {
    if (error) {
      logger.error('cross-chain.execute.failed', {
        error,
        targetChainId: props.targetChainId,
        valueAtomic: props.requiredAtomic.toString(),
        decisionPath: decision?.path,
      });
    }
  }, [error, props.targetChainId, props.requiredAtomic, decision?.path]);

  useEffect(() => {
    if (hook.balancesError) {
      logger.warn('cross-chain.balance-query.failed', {
        error: hook.balancesError,
        targetChainId: props.targetChainId,
      });
    }
  }, [hook.balancesError, props.targetChainId]);

  function recheckForward(consent = false) {
    if (props.executionDisabled || isExecuting) return;
    void hook.recheckForward(consent);
  }

  // 前の送金の続きを押したが、その記録がもう無かった (hook が送金せずに止め、親の支払いも塞いでいる)。この後に残高が減って
  // 選択肢が消えても理由が残るよう、ほかの表示より先に出す。
  // 別の画面で進んでいて断ったとき (inOtherWindow) も同じ形で出す。
  const stoppedNotice = (hook.recordMissing || hook.inOtherWindow) && !isExecuting ? (
    <div role="alert" className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
      <p className="font-semibold text-amber-900">{t(hook.recordMissing ? 'recordMissingTitle' : 'otherWindowTitle')}</p>
      <p className="text-xs text-amber-800">{t(hook.recordMissing ? 'recordMissingBody' : 'otherWindowBody')}</p>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="min-h-11 w-full rounded-lg border border-amber-400 bg-white px-3 py-2 text-xs font-semibold text-amber-900"
      >
        {t('recordMissingReload')}
      </button>
    </div>
  ) : null;
  if (stoppedNotice && !result) return stoppedNotice;

  const gatewayPanel = hook.gatewayRecovery && hook.gatewayRecovery.kind !== 'scanning' && <CrossChainGatewayRecoveryPanel
    recovery={hook.gatewayRecovery} enabled={props.enabled && !resumeOnly} busy={isExecuting || !!props.executionDisabled}
    onRecheck={(replacement, sourceChainId) => {
      if (props.executionDisabled || isExecuting) return;
      void hook.recheckGateway(replacement, sourceChainId, props.enabled && !resumeOnly);
    }}
  />;
  // Persisted Gateway recovery remains reachable after flags, balances or routing change.
  if (gatewayPanel && !result && !isExecuting && !showCctpBelowGateway) return gatewayPanel;

  // 回復は enabled/残高/option の gate より先。kill switch 後も資金の確認を閉じない。
  // 実行中 (execute / recheck) は onStep の strict 保存で pendingRecovery が立つが、その間は
  // 通常の進捗表示 (forward_pending 等) を出し、パネルで chooser を覆わない (E2E で観測した混乱)。
  if (hook.pendingRecovery && !result && !isExecuting) return <div className="space-y-3">
    <CrossChainForwardPendingPanel
      recovery={hook.pendingRecovery} quote={resumeOnly ? undefined : hook.recoveryQuote} busy={isExecuting}
      disabled={props.executionDisabled}
      onRecheck={() => recheckForward()}
      onConsent={() => recheckForward(true)}
    />
    {hook.burnUnresolved && <CrossChainBurnUnresolvedPanel
      kind={hook.burnUnresolved.kind} sourceChainId={hook.burnUnresolved.sourceChainId}
      depositor={hook.burnUnresolved.depositor} burnTxHash={hook.burnUnresolved.burnTxHash}
      reburnable={hook.burnUnresolved.reburnable} armed={hook.isManualReburnArmed}
      onArm={hook.armManualReburn}
      onRetry={() => recheckForward()}
      onAdoptHash={async (hash) => {
        const adopted = await hook.adoptBurnTxHash(hash);
        if (adopted.ok) recheckForward();
        return adopted;
      }}
    />}
  </div>;

  // A-1: CCTP の記録があるのに読めない間は、hook が親の直接払いのロックを保つ。何も出さずに止まった画面に
  // しないよう、enabled / 残高 / option の gate より先に理由を出す (回復の選択肢があれば chooser の上に出す)。
  const cctpUnreadableNotice = hook.cctpRecoveryUnreadable && !result ? (
    <div className="space-y-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
      <p>{t('cctpRecordUnreadable')}</p>
      {/* 記録は自動では読み直さない (storage の取得拒否が直っても走査し直すまでロックが残る) ので、
          再読み込みせずに確かめ直す導線を置く。読めた記録は通常どおり再開・解除の判断に使われる。 */}
      <button
        type="button"
        onClick={() => hook.recheckCctpRecords?.()}
        className="min-h-11 w-full rounded-lg border border-amber-400 bg-white px-3 py-2 text-xs font-semibold text-amber-900"
      >
        {t('cctpRecordRecheck')}
      </button>
    </div>
  ) : null;
  if (cctpUnreadableNotice && !isExecuting && !hasCctpRecovery) {
    return showCctpBelowGateway
      ? <div className="space-y-3">{gatewayPanel}{cctpUnreadableNotice}</div>
      : cctpUnreadableNotice;
  }

  // 成功 panel は path 完了時のみ。
  if (result) {
    const explorer = blockExplorerUrl(result.destChainId);
    return (
      // Gateway の利用料や hash の再確認が残っている成功では、その再確認を断った理由も出す。
      <div className="space-y-3">{hook.inOtherWindow && stoppedNotice}<SuccessPanel
        bridge={result.path}
        recipient={props.recipient}
        valueAtomic={attemptedAtomicRef.current ?? props.requiredAtomic}
        displayDecimals={props.displayDecimals}
        destChainId={result.destChainId}
        mintTxHash={result.mintTxHash}
        explorerBase={explorer}
        // D3: 利用料 (付帯) だけが未確定でも決済は成立している。買い手には「追加の支払いは
        // 不要」を二次通知として伝える (本送金の成功表示を濁さない)。
        feeUnresolved={
          result.path === 'cctp-v2' ? result.feeBurnUnresolved !== undefined : result.feeUnresolved
        }
      />{result.path === 'gateway' && (result.feeUnresolved || !result.mintTxHash) && !hook.inOtherWindow && gatewayPanel}</div>
    );
  }

  if (
    CROSS_CHAIN_DISABLED ||
    props.token !== 'usdc' ||
    !props.enabled ||
    props.requiredAtomic <= 0n
  ) {
    return null;
  }

  // balance fetch 中 (decision 未確定 = options も未) は loading hint。
  if (!resumeOnly && !decision && hook.isFetchingBalances && !hasGatewayRecovery && !hasCctpRecovery) {
    return (
      <p className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-2 text-xs text-slate-500">
        {t('balancesLoading')}
      </p>
    );
  }

  // options なし or decision が onramp のみ (= どの chain にも balance なし)
  // は何も出さず OnrampCta (PaymentForm 側) に委譲。
  if (pathOptions.length === 0) return null;
  if (decision?.path === 'onramp' && !isForwardOnlyDestination(props.targetChainId) && !hasGatewayRecovery && !hasCctpRecovery) return null;

  // direct のみで cross-chain option なし → 既存 Pay button に完全委譲、本 panel 非表示。
  // (chooser 表示しても direct 1 件しか出ず情報価値ゼロ、UI スペース節約)
  const hasCrossChain = pathOptions.some((o) => o.kind !== 'direct');
  if (!hasCrossChain) return null;

  // continuation = 押したボタンが「続きから支払う」だった (hook は、その記録が残っているときだけ進める)。
  async function onPay(continuation?: Continuation) {
    if (!selectedOption || props.executionDisabled) return;
    // direct option は既存 Pay button に委譲 (UX 上 chooser からも実行できる
    // 方が一貫性あるが、execute path が違う = useBatchPayment / useStandardPayment
    // を経由する必要があるため、本 panel では NOTE 表示 + 親 Pay button に
    // 誘導する。)
    if (selectedOption.kind === 'direct') {
      // user 操作で direct を選んだが、本 panel は cross-chain 実行 hook 限定。
      // 親 PaymentForm の Pay button を案内する text は UI 上に常時表示しているので
      // ここでは何もしない (= no-op、panel 残る)。
      return;
    }
    try {
      // 会計ログ (KV) は useCrossChainPayment の onMerchantMint が merchant mint 確定時
      // (fee mint より前) に発火する。fee mint 失敗でも merchant 着金を取りこぼさず、売上総額
      // (saleAmount) / bridgeFeeMax / burnTxHash など v3 フィールドも含めて記録する。ここでは
      // 実行のみ (success panel は hook.result state が駆動)。
      await hook.executeOption(selectedOption, continuation);
    } catch {
      // 実行エラーは hook.error に反映される (ここでは何もしない)。
    }
  }

  async function onContinueUnresolved(withoutNewBurn = false) {
    if (props.executionDisabled) return;
    try {
      await hook.continueUnresolved(withoutNewBurn);
    } catch {
      // 実行エラーは hook.error に反映される (onPay と同じ)。
    }
  }

  // D4: 買い手が貼った burn tx hash が on-chain 検証を通ったら、そのまま続き
  // (Iris poll → mint) を走らせる。検証に落ちた場合は panel が inline error を出すだけで
  // 実行しない (state も変えない)。
  async function onAdoptHash(hash: string) {
    const res = await hook.adoptBurnTxHash(hash);
    if (res.ok) void onContinueUnresolved(true);
    return res;
  }

  const isDirectSelected = selectedOption?.kind === 'direct';
  // 中断再開: 選択中 option に保存済みの途中 state があれば、再 Pay で続きから
  // 再開できる (送金済みは再送しない)。UI で明示して二重支払いの不安を消す。
  const resumable =
    !isDirectSelected &&
    selectedOption !== null &&
    hook.isOptionResumable(selectedOption) &&
    // A-1: 記録が読めない送金元は「続きから」にしない (実行しても hook が止める・押せない状態で見せる)。
    !(selectedOption.kind === 'cctp-v2' && cctpUnreadableSources.includes(selectedOption.sourceChainId));
  const continuation = resumable ? hook.continuationOf(selectedOption) : undefined;
  const burnUnresolved = hook.burnUnresolved;
  const payButtonDisabled =
    isExecuting ||
    !!props.executionDisabled ||
    // 前回 burn が mempool に居る可能性がある間は、再 Pay 自体を押させない (押しても
    // 同じ wait に落ちるだけで、買い手には「二重に払うのでは」という不安だけが残る)。
    burnUnresolved?.kind === 'wait' ||
    // 同一 mount で committed を観測したのに resume 保存が無い場合、再 execute は
    // 二重 burn/debit になり得る。D4b は行わず、この mount の子ボタンだけ fail-closed。
    (isCommitted && !resumable) ||
    !!selectedOption?.disabledReason ||
    !selectedOption ||
    isDirectSelected;

  return (
    <div className="space-y-3">
      {showCctpBelowGateway && gatewayPanel}
      {cctpUnreadableNotice}
      <CrossChainSourceChooser
        options={pathOptions}
        selectedKey={selectedKey}
        onSelect={(o) => setSelectedKey(o.key)}
        requiredAtomic={props.requiredAtomic}
        displayDecimals={props.displayDecimals}
        directIsGasless={props.directIsGasless}
      />
      {isDirectSelected && (
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
          {t('directSelectedHint')}
        </p>
      )}
      {resumable && !isExecuting && !burnUnresolved && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          {t('resumeHint')}
        </p>
      )}
      {burnUnresolved && (
        <CrossChainBurnUnresolvedPanel
          kind={burnUnresolved.kind}
          sourceChainId={burnUnresolved.sourceChainId}
          depositor={burnUnresolved.depositor}
          burnTxHash={burnUnresolved.burnTxHash}
          reburnable={burnUnresolved.reburnable}
          armed={hook.isManualReburnArmed}
          onArm={hook.armManualReburn}
          onAdoptHash={onAdoptHash}
          // 別の送金元や直接払いを選んでいる間は、確かめるだけにする (選んでいない送金元で新しい送金を始めない)。
          onRetry={() => void onContinueUnresolved(
            selectedOption?.kind !== 'cctp-v2' || selectedOption.sourceChainId !== burnUnresolved.sourceChainId,
          )}
        />
      )}
      {!isDirectSelected && (
        <button
          type="button"
          onClick={() => void onPay(continuation)}
          disabled={payButtonDisabled}
          className="w-full rounded-lg bg-sky-600 px-3 py-2.5 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
        >
          {isExecuting
            ? `${t('inProgress')}${progress ? ` — ${formatProgress(progress, t)}` : ''}`
            : resumable
              ? t('payResume')
              : t('payWithSelected')}
        </button>
      )}
      {/* A-1: 読めない記録での実行拒否は上の cctpUnreadableNotice が理由を出す (実行後の再走査で立つ)。再走査で読めたときはここで出す。 */}
      {error && !burnUnresolved && !(error instanceof ResumeStoreReadError && hook.cctpRecoveryUnreadable) && (
        <p className="text-xs text-red-700">
          {t('errorPrefix')}:{' '}
          {error instanceof ResumeStoreWriteError
            ? // marker を書けない = 二重 burn を防げないので送金しなかった、という
              // 「安全側に倒した」旨を専用文言で伝える (生の例外文は買い手に無意味)。
              t('errorStorageBlocked')
            : error instanceof CrossChainRecoveryBurnBlockedError || error instanceof ResumeStoreReadError
              ? // A-1: 回復専用の選択肢で決定表が burn を返した (確かめられた事実ではない場合を含む)。
                // 送金せず、記録とロックは残す。文言は「ここでは送金していない・前回の取引と残高を確かめる」だけ。
                t('errorRecoveryBurnBlocked')
              : error.message}
        </p>
      )}
    </div>
  );
}

function formatProgress(
  p: CrossChainProgress,
  t: ReturnType<typeof useTranslations>,
): string {
  switch (p.kind) {
    case 'forward_pending':
      return t('progressForwardPending');
    case 'sign':
      return t('progressSign');
    case 'attest':
      return t('progressAttest');
    case 'switch_chain':
      return t('progressSwitchChain', { chainId: p.targetChainId });
    case 'approve':
      return t('progressApprove');
    case 'source_tx_pending':
      return t('progressSourceTxPending');
    case 'poll_attestation':
      return t('progressPollAttestation');
    case 'dest_tx_pending':
      return t('progressDestTxPending');
    case 'fee_sign':
      return t('progressFeeSign');
    case 'fee_attest':
      return t('progressFeeAttest');
    case 'fee_source_tx_pending':
      return t('progressFeeSourceTxPending');
    case 'fee_dest_tx_pending':
      return t('progressFeeDestTxPending');
    case 'burn_probe':
      return t('progressBurnProbe');
    case 'burn_unconfirmed':
      return t('progressBurnUnconfirmed');
    case 'fee_burn_unconfirmed':
      return t('progressFeeBurnUnconfirmed');
  }
}

function SuccessPanel({
  bridge,
  recipient,
  valueAtomic,
  displayDecimals,
  destChainId,
  mintTxHash,
  explorerBase,
  feeUnresolved,
}: {
  bridge: 'gateway' | 'cctp-v2';
  recipient: Address;
  valueAtomic: bigint;
  displayDecimals: number;
  destChainId: number;
  mintTxHash?: `0x${string}`;
  explorerBase: string | undefined;
  feeUnresolved?: boolean;
}) {
  const t = useTranslations('CrossChainHint');
  return (
    <div className="space-y-1 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm">
      <p className="font-semibold text-emerald-900">
        {t('successTitle', {
          bridge: t(bridge === 'gateway' ? 'bridgeGateway' : 'bridgeCctp'),
        })}
      </p>
      <p className="text-xs text-emerald-800">
        {t('successDescription', {
          amount: formatUnits(valueAtomic, displayDecimals),
          recipient: shortAddress(recipient),
          chainId: destChainId,
        })}
      </p>
      {feeUnresolved && (
        <p className="text-xs text-emerald-800">{t('feeUnresolvedNotice')}</p>
      )}
      {explorerBase && mintTxHash && (
        <a
          href={`${explorerBase}/tx/${mintTxHash}`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-emerald-700 underline"
        >
          {t('viewOnExplorer')}
        </a>
      )}
    </div>
  );
}
