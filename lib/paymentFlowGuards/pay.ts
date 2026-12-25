import {
  isRelayIpRateLimitedError,
  isRelayResponseUnknownError,
} from '@/lib/relay/relayResponseError';
import type {
  GaslessGuardState,
  RelayGuardState,
  SubmitReadinessInput,
} from './types';

// /pay (PaymentForm) の送信可否 policy (R14)。PaymentForm から式を変えずに移したもの。
// Checkout / Tip と 1 つの述語にまとめない (意図的に異なる):
// - relay / gasless の曖昧応答・復元中・IP 制限の封鎖を current route と独立に全経路へ効かせる
//   (preflight の切替と競合して route が変わっても二重払いへ波及させない)。
// - 動的 QR の FX 期限 (expired / 時刻計測前) で送信を止める (Pay だけ)。
// - cross-chain 実行中/完了と Arc の回復 scan 完了前は直接送金を止める。
// - 分配 (split) つきの QR を JPYC・通常決済で払う組み合わせを止める (Pay だけが split を持つ)。

export type PayGuardInput = SubmitReadinessInput & {
  isStandard: boolean;
  useRelay: boolean;
  standard: {
    isRestoring: boolean;
    isPending: boolean;
    isUnknown: boolean;
    isFeeError: boolean;
    hasActiveIntent: boolean;
    data: unknown;
  };
  relay: RelayGuardState;
  gasless: GaslessGuardState;
  crossChainLocked: boolean;
  crossChainResult: unknown;
  params: { token: string; chain?: string; expiresAt?: number };
  address: string | undefined;
  arcScannedScope: string;
  arcRecoveryScope: string;
  // この請求の宛先・受取人に CCTP の中断記録がこのブラウザにある (lib/crossChain/cctpResumePresence)。
  cctpResumeSaved: boolean;
  merchantUnderflow: boolean;
  expired: boolean;
  timeMeasured: boolean;
  // split つきの QR を JPYC・通常決済 (standard) で払おうとしている (PaymentForm の splitBlock)。
  splitBlocked: boolean;
  // 前に送った USDC ガスレスの支払いの記録があり、いま確かめ直せる (接続・チェーン・経路・口座の準備がそろっている)。
  circleRecheckReady: boolean;
};

export function derivePayGuards({
  isStandard,
  useRelay,
  standard,
  relay,
  gasless,
  crossChainLocked,
  crossChainResult,
  params,
  address,
  arcScannedScope,
  arcRecoveryScope,
  cctpResumeSaved,
  activeQuote,
  isConnected,
  wrongChain,
  saData,
  breakdown,
  insufficientBalance,
  balanceLoading,
  merchantUnderflow,
  expired,
  timeMeasured,
  splitBlocked,
  circleRecheckReady,
}: PayGuardInput) {
  // relay 送信中に preflight の切替操作と競合して route が standard へ変わっていても、
  // response-unknown / IP 制限の再送封鎖を外さないため current route とは独立に判定する。
  const relayResponseUnknown = isRelayResponseUnknownError(relay.error);
  const relayAmbiguous = relay.recoveryState != null || relayResponseUnknown;
  // Pimlico は broadcast 後の receipt 取得失敗を relay と同じ unknown として保持する。
  // current route が後から変わってもラッチを外さず、2 本目の UserOperation 送信を防ぐ。
  const gaslessAmbiguous = gasless.isUnknown;
  // pending record store (localStorage) が読めず未解決 UserOp の有無を判定できない状態。
  // broadcast 済みとは言い切れないので ambiguous とは別扱いにし、gasless 経路だけを塞ぐ
  // (standard は localStorage に依存しないため、この fail-closed を波及させない)。
  const gaslessStoreUnavailable =
    !isStandard && !useRelay && gasless.pendingStoreUnavailable;
  // 確認中の支払い (gasless.isUnknown) があり、その支払いを送り直す前に端末へ保存できない。表示だけに使う
  // (送信可否の式には入れない): 「記録を保存できません」の欄の本文を、通常送信の案内から「送り直せません」に替える
  // (確認中は上の gaslessAmbiguous が通常決済も閉じているので、通常送信の案内は当てはまらない)。
  // gaslessAmbiguous は route で絞っていないので、gasless の route だけに絞った gaslessStoreUnavailable と
  // 合わせて、gasless の route のときだけ立てる。
  // 2 つが同時に立つ経路 (lib/smartAccount/pimlicoIntent.ts): resolveOpenIntent の送り直しの onNotStored と、
  // buildAndSend の作り直しの onNotStored で元の記録に戻せたとき。
  const gaslessResendBlocked = gaslessAmbiguous && gaslessStoreUnavailable;
  // 通常決済・relay の画面で確かめ直した (retryReceipt はどの経路の画面でも押せる)、またはこの画面で送った後に経路が替わった
  // ガスレスの支払いが成功していた。「支払う」を閉じ、
  // その支払いの結果の欄を別に出す。今の経路の支払いの完了・通知・確認のボタンには影響させない。
  const gaslessSettledElsewhere = (isStandard || useRelay) && !!gasless.data?.success;
  const relayIpRateLimited = isRelayIpRateLimitedError(relay.error)
    ? relay.error
    : null;
  const directFlowPending = standard.isRestoring || relay.isRestoring
    ? true
    : relayAmbiguous || gaslessAmbiguous
    ? true
    : isStandard
      ? standard.isPending
      : useRelay
        ? relay.isPending
        : gasless.isPending;
  // Arc の mount scan 完了前に直接送金が開始される波及を断つ (dynamic child の読込中も)。
  const arcRecoveryScanning = params.token === 'usdc' && params.chain === 'arc' && !!address && arcScannedScope !== arcRecoveryScope;
  // A-1: Arc 以外でも、CCTP の中断記録があれば子 (CrossChainHint) が走査して報告するまで直接送金を閉じる。
  // 報告は子が committed を立ててから届く (走査中も true) ので、ロックは外れずに crossChainLocked へ移る。
  // arcScannedScope は Arc に限らず子の報告ごとに更新される (PaymentForm の onCrossChainExecutingChange)。
  const cctpRecoveryScanning = params.token === 'usdc' && params.chain !== 'arc' && !!address && cctpResumeSaved && arcScannedScope !== arcRecoveryScope;
  const flowPending = directFlowPending || crossChainLocked || arcRecoveryScanning || cctpRecoveryScanning;
  // relay は gas quote も smart account も不要なので readiness は常に満たす。
  const gasQuoteReady = isStandard || useRelay || activeQuote.data !== undefined;
  // 送金が確定 (または broadcast 済で確定しうる) 後の再送信を禁止。再送すると同一
  // 受取人へ 2 件目の on-chain 送金 = 二重支払いになる。revert (送金未成立) は安全
  // なので再試行を許す。standard の fee-error は merchant transfer が確定済なので
  // main ボタンは禁止し、fee の再送は専用 retryFee ボタンのみに限定する。
  const directSettledNoRetry =
    relayAmbiguous ||
    gaslessAmbiguous ||
    !!relayIpRateLimited ||
    (!isStandard && !useRelay && !!gasless.data?.success) ||
    (useRelay &&
      !!relay.data &&
      (relay.data.success || !!relay.data.pending)) ||
    relay.hasActiveIntent ||
    standard.hasActiveIntent ||
    (isStandard && (!!standard.data || standard.isFeeError || standard.isUnknown));
  // 別チェーン払いの続き (確認・再開) まで止めないよう、directSettledNoRetry には入れない (新しい送金は PaymentForm が止める)。
  const settledNoRetry = directSettledNoRetry || gaslessSettledElsewhere || !!crossChainResult;

  // 「支払う」を、前に送った支払いを確かめ直すボタンに替える。新しい送金も署名もしないので、残高・見積もり・着金の不足・期限では
  // 止めない (送り終えた支払いの結果を受け取れなくなる)。
  const recheck = circleRecheckReady && !settledNoRetry;
  const canSubmit =
    isConnected &&
    !wrongChain &&
    (isStandard || useRelay || !!saData) &&
    (recheck ||
      // merchantReceives > 0 を要求 (amount 未入力だと gasless では customerPays が
      // gas 分だけ正になり得るが、店舗送金額 0 の空 batch は無意味。hook 側でも
      // calls.length===0 を弾くが、UI でも button を無効化して金額入力を促す)。
      (breakdown.merchantReceives > 0n &&
        breakdown.customerPays > 0n &&
        !insufficientBalance &&
        !balanceLoading &&
        gasQuoteReady &&
        !merchantUnderflow &&
        // 正規 /pay UI では期限目安超過後の支払いをブロック (固定レートが陳腐化しているため)。
        // 未署名 exp のため、これは敵対的な支払者へサーバ強制できる防御ではない。
        !expired)) &&
    !flowPending &&
    !settledNoRetry &&
    // gasless 経路のみ封鎖 (standard へ切り替えれば支払える)。
    !gaslessStoreUnavailable &&
    // exp 付き QR は now 計測 (effect 後) まで送信不可 = 計測前 (expired=false) の
    // 初回フレームで既期限切れ QR が送信される窓を塞ぐ。
    (params.expiresAt === undefined || timeMeasured) &&
    // split つきの QR は JPYC (利用料を取れない sponsorship 経路になる) と通常決済 (分配を無視して全額を
    // 主受取人へ送る) では送信させない (どちらの組み合わせかは PaymentForm の splitBlock が決める)。
    !splitBlocked;
  return {
    relayAmbiguous,
    gaslessAmbiguous,
    gaslessStoreUnavailable,
    gaslessResendBlocked,
    gaslessSettledElsewhere,
    relayIpRateLimited,
    directFlowPending,
    flowPending,
    gasQuoteReady,
    directSettledNoRetry,
    settledNoRetry,
    recheck,
    canSubmit,
  };
}
