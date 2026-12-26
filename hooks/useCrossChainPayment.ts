'use client';

// useCrossChainPayment — wagmi を wire して balance fetch + decision +
// executeOption を一括提供する hook。queryKey に networkEnv/account/target を含め
// 環境横断 cache 衝突を防ぐ。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { createPublicClient, type Address, type Hex, type PublicClient } from 'viem';
import { chainObjectForId, transportForChain } from '@/lib/chains';
import { useAccount, usePublicClient, useSwitchChain, useWalletClient } from 'wagmi';
import { env, isArcCrossChainEnabled } from '@/lib/env';
import { readAllCrossChainBalances } from '@/lib/crossChain/balance';
import {
  CrossChainBurnUnresolvedError,
  CrossChainQuoteExpiredError,
  CrossChainRecoveryBurnBlockedError,
  assertForwardQuoteBinding,
  assertGatewayTransferEnabled,
  executeCctpTransfer,
  executeGatewayTransfer,
  type CctpResumeState,
  type CrossChainProgress,
  type ExecuteCctpTransferArgs,
  type ExecuteCctpTransferResult,
  type ExecuteGatewayTransferArgs,
  type ExecuteGatewayTransferResult,
  type GatewayResumeState,
  type NewTransferBlockReason,
  type OnMerchantMint,
} from '@/lib/crossChain/execute';
import { BUYER_SOURCE_TARGETS, CROSS_CHAIN_DISABLED, isForwardOnlyDestination, CROSS_CHAIN_BURN_AUTORESUME } from '@/lib/crossChain/config';
import {
  normalizeBurnTxHash,
  verifyBurnTxHash,
  type BurnIntentMarker,
  type BurnSlot,
} from '@/lib/crossChain/burnMarker';
import { buildPaymentLogEvent, logPaymentEvent } from '@/lib/paymentLog';
import {
  acceptForwardQuote,
  fetchCctpBurnFees,
  type AcceptedQuote,
  estimateCctpMaxFee,
  CCTP_V2_TOKEN_MESSENGER_ADDRESS,
} from '@/lib/crossChain/cctp';
import { estimateGatewayMaxFee } from '@/lib/crossChain/gateway';
import { selectPath, type PathDecision } from '@/lib/crossChain/router';
import {
  computeCctpFastFee,
  enumeratePathOptions,
  type PathOption,
} from '@/lib/crossChain/pathEnumerator';
import { domainForChainId } from '@/lib/crossChain/config';
import { withInvoiceLock } from '@/lib/crossChain/invoiceLock';
import type { CircleDomain, CrossChainTarget } from '@/lib/crossChain/types';
import { computeCrossChainFeeSplit } from '@/lib/crossChain/feeSplit';
import {
  clearResumeState,
  loadGatewayResumeState,
  archiveGatewayResumeState,
  saveGatewayResumeStateStrict,
  loadGatewayReceipts,
  loadGatewayConfirmingStates,
  saveGatewayReceipt,
  scanGatewayResumeStates,
  hasResumeState,
  loadResumeStateDiscriminated,
  loadResumeState,
  readResumeStateForScan,
  ResumeStoreReadError,
  saveResumeState,
  saveResumeStateStrict,
  type ResumeSessionKey,
  type ResumeState,
} from '@/lib/crossChain/resumeStore';
import { activeGatewayAttempt, gatewayCanRelease, gatewayHasOutstanding, reconcileGatewayReceipt, type GatewayReplacement, type GatewayRequestGuard } from '@/lib/crossChain/gatewayRecovery';
import { backfillGatewayPayerReceipt } from '@/lib/payerReceipt';
import { resolveDeployment } from '@/lib/tokens';

export interface UseCrossChainPaymentArgs {
  targetChainId: number;
  /** 請求額 (invoice amount, atomic)。cross-chain では顧客はこの額を source USDC
   *  で支出。0n のとき decision は skip (UI 起動時の判断遅延回避)。 */
  requiredAtomic: bigint;
  recipient: Address;
  /** OpenPay 利用料の送り先 (operator)。fee=0 (Phase 1 alpha) では使われない。 */
  feeReceiver: Address;
  enabled?: boolean;
  /** 同じ請求に同一チェーンで送った支払いの結果が分からない間は true。新しい送金だけを止め、既存の burn の続きは通す。
   *  Arc 宛て (forward) は同一チェーンの USDC ガスレスの対象外なので、見ない。 */
  newTransferBlocked?: boolean;
  /** この画面の別チェーン払いが済んだ後は true。本送金の新しい送金だけを止め、既存の送金の続きと利用料の分は通す (Arc 宛ても同じ)。 */
  paymentCompleted?: boolean;
  /** 実行中に別の口座でつなぎ直している間は true。切断中と同じに扱い、次の口座の記録・残高を読まない。 */
  suspended?: boolean;
  /** 実行を始める直前 (この請求の排他を取れた後) に呼ぶ。断った実行では呼ばない。 */
  onAttemptStart?: (amount: bigint) => void;
}

export type ExecuteResult =
  | ExecuteGatewayTransferResult
  | ExecuteCctpTransferResult;

export interface PendingForwardRecovery {
  kind: 'scanning' | 'unreadable' | 'pending';
  sourceChainId?: number;
  state?: CctpResumeState;
}

export interface PendingGatewayRecovery {
  kind: 'scanning' | 'unreadable' | 'pending';
  key?: ResumeSessionKey;
  state?: GatewayResumeState;
  replacementAllowed?: boolean;
  entries?: PendingGatewayRecovery[];
}

export interface UseCrossChainPaymentReturn {
  gatewayRecovery?: PendingGatewayRecovery;
  recheckGateway: (replacement?: GatewayReplacement, sourceChainId?: number, invoicePayable?: boolean) => Promise<void>;
  pendingRecovery?: PendingForwardRecovery;
  recoveryQuote?: AcceptedQuote;
  recheckForward: (consent?: boolean) => Promise<void>;

  /** undefined = balance 取得中 or 0 amount。自動 best path (selectPath) */
  decision: PathDecision | undefined;
  /** 全 viable source chain x path options (CrossChainSourceChooser 用)。
   *  balances 取得前 / 0 amount は []。direct option を含む。 */
  pathOptions: PathOption[];
  progress: CrossChainProgress | undefined;
  isExecuting: boolean;
  /** merchant 送金が不可逆境界を越えたか。同一 mount 中の親 UI 排他用。
   *  A-1: 既存の理由 (この mount の実行・Gateway・D9) と、保存済みの CCTP の証拠・読めない CCTP の記録・
   *  続きの記録が消えていて止めたこと (recordMissing) の OR。 */
  isCommitted: boolean;
  /** A-1: 保存済み CCTP 記録の走査がこの請求でまだ終わっていない (親の直接払いを閉じたままにする)。 */
  cctpRecoveryScanning: boolean;
  /** A-1: この請求の CCTP 記録はあるのに読めない (送金済みかを判定できない・ロックは保つ)。 */
  cctpRecoveryUnreadable: boolean;
  /** A-1: 保存済みの CCTP の burn の証拠がある送金元 (再開できる)。 */
  cctpRecoverySources: readonly number[];
  /** A-1: CCTP の記録が読めない送金元 (この送金元からは新しい送金をしない)。 */
  cctpUnreadableSources: readonly number[];
  /** A-1: CCTP の記録を読み直す (storage の取得拒否が直った後に、再読み込みせず確かめ直すため)。 */
  recheckCctpRecords: () => void;
  /** A-1: Gateway の記録があり、すべてこの mount で確かめて解除できると分かっている。 */
  gatewayReleasable: boolean;
  result: ExecuteResult | undefined;
  error: Error | undefined;
  refetchBalances: () => Promise<unknown>;
  isFetchingBalances: boolean;
  balancesError: Error | null;
  /** Chooser で user が選択した PathOption で実行。
   *  direct option は何もせず null (caller の既存 path に委譲)、cross-chain
   *  option (gateway / cctp-v2) のみ実行する。continuation = 前の送金の続きとして押した (記録が残っているときだけ進める)。 */
  executeOption: (option: PathOption, continuation?: Continuation) => Promise<ExecuteResult | null>;
  /** 未確定になった送金 (burnUnresolved) の続きを、chooser の選択に関係なく、その送金元で進める。 */
  continueUnresolved: (withoutNewBurn?: boolean) => Promise<void>;
  /** 「続きから支払う」を出すときに読み、押したときに executeOption へ渡す。 */
  continuationOf: (option: PathOption) => Continuation;
  /** この請求で、続きとして始めた操作の記録がもう無く、送金せずに止めた (読み込み直すまで支払いを塞ぐ)。 */
  recordMissing: boolean;
  /** この請求が別の画面で進んでいて、送金せずに止めたか。読み込み直すまで残る。 */
  inOtherWindow: boolean;
  /** 指定 option に中断再開可能な保存 state があるか (再 Pay で続きから再開可)。 */
  isOptionResumable: (option: PathOption) => boolean;
  /** A1: 前回 burn の状態を自動判定できず money-path を止めた状態。UI が専用パネルを出す。
   *  'wait' = 時間を置いて再試行 / 'manual' = 買い手が explorer で確認して二段確認。 */
  burnUnresolved: BurnUnresolvedInfo | undefined;
  /** manual パネルの二段確認完了。次の実行だけ曖昧な状態からの再 burn を許可する。 */
  armManualReburn: () => void;
  /** 二段確認が武装済みか (UI の表示切替用)。 */
  isManualReburnArmed: boolean;
  /** D4: 買い手が explorer で見つけた burn tx hash を貼って続きから再開する。
   *  on-chain (receipt + DepositForBurn log) が marker と一致した場合だけ採用し、
   *  一致しなければ state を一切変えずに理由を返す。 */
  adoptBurnTxHash: (input: string) => Promise<AdoptBurnTxHashResult>;
}

/** adoptBurnTxHash の結果。ok=false の reason は UI の inline error 文言に 1:1 対応する。 */
export type AdoptBurnTxHashResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'format' | 'notfound' | 'reverted' | 'mismatch' | 'unavailable';
    };

/** burnUnresolved の表示に必要な最小情報 (Error からの抽出結果)。 */
export interface BurnUnresolvedInfo {
  kind: 'wait' | 'manual';
  slot: BurnSlot;
  /** 決定表の行番号 (設計 §4)。サポート問い合わせ時の識別子にもなる。 */
  row: number;
  /** 二段確認で再 burn を開けてよい状態か (false = 一致 burn が複数見つかっている等)。 */
  reburnable: boolean;
  sourceChainId: number;
  depositor: Address;
  burnTxHash?: Hex;
}

// A-1: D9 (reload 後の committed 復元) と同じ判定。burn hash / burn-intent marker /
// attestation のどれかが保存されている = 不可逆境界を越えた (または一歩手前の) 記録がある。
function hasCommittedEvidence(s: ResumeState | undefined): boolean {
  return !!s && (
    ('burnTxHash' in s && !!s.burnTxHash) ||
    ('burnIntent' in s && !!s.burnIntent) ||
    ('merchantAttestation' in s && !!s.merchantAttestation)
  );
}

// 前の送金の続きとして始めた操作が、保存した記録に何を求めるか。
// 'sent' = 送った (または送る直前の) 証拠 / 'adopted' = 'sent' に加えて、新しい burn はしない (確かめた hash の続き・選んでいない送金元の再確認) /
// 'record' = 記録があること (approve だけの中断など・Gateway)。
export type Continuation = 'sent' | 'adopted' | 'record';

function cctpRecoveryOption(target: CrossChainTarget, requiredAtomic: bigint): PathOption {
  return {
    key: `cctp-v2-${target.chainId}`, kind: 'cctp-v2', recoveryOnly: true,
    sourceChainId: target.chainId, sourceDomain: target.domain,
    sourceBalanceAtomic: 0n, serviceFeeAtomic: computeCctpFastFee(requiredAtomic),
    estimatedGasUnits: 200_000n, gasOnChainId: target.chainId, etaSeconds: 30,
  };
}

// A-1: Gateway の記録が、この mount で確かめて解除できると分かっているか (safeExecuteOption の
// allReleasable と同じ条件・あちらは変えずに、関所と UI の判断だけがこれを使う)。
const sameGatewayAuthorization = (a: GatewayResumeState, b: GatewayResumeState) =>
  activeGatewayAttempt(a.merchant)?.transferSpecHash === activeGatewayAttempt(b.merchant)?.transferSpecHash &&
  activeGatewayAttempt(a.fee)?.transferSpecHash === activeGatewayAttempt(b.fee)?.transferSpecHash;

function gatewayEntriesReleasable(
  entries: readonly { key: ResumeSessionKey; state: GatewayResumeState }[],
  checked: ReadonlyMap<number, GatewayResumeState>,
): boolean {
  return entries.every((e) => {
    const c = checked.get(e.key.sourceChainId);
    return !!c && gatewayCanRelease(c) && gatewayCanRelease(e.state) && sameGatewayAuthorization(c, e.state);
  });
}

export function useCrossChainPayment(
  args: UseCrossChainPaymentArgs,
): UseCrossChainPaymentReturn {
  const { address } = useAccount();
  const account = args.suspended ? undefined : address;
  const { data: walletClient } = useWalletClient();
  // source client は選択経路の chain ごとに再利用し、wallet の宛先への切替に追従させない。
  // 残高取得と D4 の hash 採用は、それぞれ別の chain 指定 client を使う。
  const sourcePublicClients = useRef(new Map<number, PublicClient>());
  const destPublicClient = usePublicClient({ chainId: args.targetChainId });
  const { switchChainAsync } = useSwitchChain();
  const enabled = args.enabled !== false && Boolean(account);

  const forwardOnly = isForwardOnlyDestination(args.targetChainId);
  const executionRef = useRef(false);
  // 関所は実行の途中でも今の値を読む (押した後に分かった場合も、wallet に触れる前に止める)。
  const newTransferBlocked = useRef(false);
  if (!args.suspended) newTransferBlocked.current = args.newTransferBlocked === true; // 替わった先の口座の都合で、前の口座の実行を止めない
  const paymentCompleted = useRef(false);
  paymentCompleted.current = args.paymentCompleted === true;
  const [forwardQuotes, setForwardQuotes] = useState<Readonly<Record<number, AcceptedQuote>>>({});
  const [quoteRevision, setQuoteRevision] = useState(0);
  const [recoveryQuote, setRecoveryQuote] = useState<AcceptedQuote>();
  const [recovery, setRecovery] = useState<PendingForwardRecovery>();
  const [scannedScope, setScannedScope] = useState('');
  const recoveryScope = `${account}:${args.targetChainId}:${args.recipient}:${args.requiredAtomic}`;
  const pendingRecovery = useMemo(() => forwardOnly && account && scannedScope !== recoveryScope
    ? { kind: 'scanning' as const } : recovery, [forwardOnly, account, scannedScope, recoveryScope, recovery]);
  const [gatewayRecovery, setGatewayRecovery] = useState<PendingGatewayRecovery>();
  const [gatewayReceiptRevision, setGatewayReceiptRevision] = useState(0);
  const [gatewayScannedScope, setGatewayScannedScope] = useState('');
  const gatewayChecked = useRef(new Map<number, GatewayResumeState>());
  const gatewayOwnsCommit = useRef(false);
  const gatewayCheckedScope = useRef(recoveryScope);
  const [gatewayEntries, setGatewayEntries] = useState<{ key: ResumeSessionKey; state: GatewayResumeState }[]>([]);
  const [progress, setProgress] = useState<CrossChainProgress | undefined>();
  const [isExecuting, setIsExecuting] = useState(false);
  const [isCommitted, setIsCommitted] = useState(false);
  // 続きの記録が消えていて止めた請求 (markRecordMissing)。Gateway の走査・再確認の解除に外されないよう、独立に持つ。
  const [recordMissingScopes, setRecordMissingScopes] = useState<readonly string[]>([]);
  const recordMissing = recordMissingScopes.includes(recoveryScope);
  // 別の画面で進んでいて断った請求。相手が終わった直後に、記録の消えた古い画面から新しく送らせないよう、読み込み直すまで塞ぐ。
  const [otherWindowScopes, setOtherWindowScopes] = useState<readonly string[]>([]);
  const inOtherWindow = otherWindowScopes.includes(recoveryScope);
  const markOtherWindow = useCallback(() => {
    setOtherWindowScopes((scopes) => scopes.includes(recoveryScope) ? scopes : [...scopes, recoveryScope]);
  }, [recoveryScope]);
  const attemptStart = useRef(args.onAttemptStart);
  attemptStart.current = args.onAttemptStart;
  // 送金に進みうる入口は、すべてここを通す。二重押しと親の支払いは同期で塞ぎ、記録の読み取り・表示の reset・実行は排他の中でだけ行う。
  // 呼び出し側は、先に executionRef を見て実行中なら呼ばない。断ったときは undefined (前の結果・エラー・同意には触れない)。
  const runExclusive = useCallback(async <T,>(run: () => Promise<T>, verifyOnly = false): Promise<{ value: T } | undefined> => {
    if (inOtherWindow) return undefined;
    const announceStart = attemptStart.current; // 控えは、押した時点の請求の内容で作る
    executionRef.current = true;
    if (!verifyOnly) setIsExecuting(true);
    try {
      const outcome = await withInvoiceLock(recoveryScope, () => {
        if (!verifyOnly) announceStart?.(args.requiredAtomic);
        return run();
      });
      if (outcome.acquired) return outcome;
      markOtherWindow();
      return undefined;
    } finally {
      executionRef.current = false;
      if (!verifyOnly) setIsExecuting(false);
    }
  }, [recoveryScope, inOtherWindow, markOtherWindow, args.requiredAtomic]);
  const [result, setResult] = useState<ExecuteResult | undefined>();
  const [error, setError] = useState<Error | undefined>();
  // 未確定の案内と二段確認の同意は、それが出た請求 (口座・宛先・金額) にだけ効かせる。
  const [unresolved, setUnresolved] = useState<{ scope: string; info: BurnUnresolvedInfo } | undefined>();
  const burnUnresolved = unresolved?.scope === recoveryScope ? unresolved.info : undefined;
  const latestScope = useRef(recoveryScope);
  useEffect(() => {
    latestScope.current = recoveryScope;
    return () => { latestScope.current = ''; };
  }, [recoveryScope]);
  // 二段確認は「次の 1 回の実行」にだけ効かせる (押しっぱなしで常時 auto 再 burn に
  // ならないよう、実行開始時に消費する)。render を跨いで即時に読みたいので ref。
  const manualReburnArmedRef = useRef<string | undefined>(undefined);
  const [manualReburnArmed, setManualReburnArmed] = useState<string | undefined>();
  const manualReburnTarget = burnUnresolved ? `${recoveryScope}:${burnUnresolved.sourceChainId}` : undefined;
  const isManualReburnArmed = manualReburnTarget !== undefined && manualReburnArmed === manualReburnTarget;

  // D4: 未確定 slot の送金元 chain の read client (hash 貼付け検証に使う)。burnUnresolved が
  // 無い間は現接続 chain の client (= 未使用)。
  const unresolvedSourceClient = usePublicClient({
    chainId: burnUnresolved?.sourceChainId,
  });

  const balancesQuery = useQuery({
    queryKey: [
      'crossChain.balances',
      env.networkEnv,
      account ?? null,
      args.targetChainId,
    ],
    queryFn: async () => {
      if (!account) throw new Error('account not connected');
      return readAllCrossChainBalances(account);
    },
    enabled,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!forwardOnly || !enabled || pendingRecovery || !isArcCrossChainEnabled()) return;
    let cancelled = false;
    const refresh = async () => {
      setForwardQuotes({});
      const entries = await Promise.all(BUYER_SOURCE_TARGETS.map(async (target) => {
        try {
          const fee = await fetchCctpBurnFees(target.domain, 26, { forward: true });
          return [target.chainId, acceptForwardQuote({ sourceDomain: target.domain, destDomain: 26,
            sourceChainId: target.chainId, destChainId: args.targetChainId,
            recipient: args.recipient, valueAtomic: String(args.requiredAtomic) }, fee)] as const;
        } catch {
          // 1 source の fee API 障害を他 source の選択肢へ波及させない。失敗経路は disabled。
          return undefined;
        }
      }));
      if (!cancelled) setForwardQuotes(Object.fromEntries(entries.filter((e) => e !== undefined)));
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 300_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [forwardOnly, enabled, pendingRecovery, args.targetChainId, args.recipient, args.requiredAtomic, quoteRevision]);

  const decision = useMemo<PathDecision | undefined>(() => {
    if (!balancesQuery.data) return undefined;
    if (args.requiredAtomic <= 0n) return undefined;
    return selectPath({
      targetChainId: args.targetChainId,
      requiredAtomic: args.requiredAtomic,
      balances: balancesQuery.data,
    });
  }, [balancesQuery.data, args.requiredAtomic, args.targetChainId]);

  // 中断再開 state の session key。runCore の内部で組む key と同一定義 (account /
  // kind / chain / recipient / 金額)。mount 時の committed 復元 (D9)・hash 貼付け採用 (D4)・
  // isOptionResumable が同じ key を参照するために切り出してある。
  const sessionKeyFor = useCallback(
    (
      kind: 'gateway' | 'cctp-v2',
      sourceChainId: number,
    ): ResumeSessionKey | undefined => {
      if (!account || args.requiredAtomic <= 0n) return undefined;
      const { feeAmount, bridgedAmount } = computeCrossChainFeeSplit(
        args.requiredAtomic,
        'usdc',
        'standard',
      );
      return {
        account,
        kind,
        sourceChainId,
        destChainId: args.targetChainId,
        recipient: args.recipient,
        valueAtomic: bridgedAmount,
        feeAtomic: feeAmount,
      };
    },
    [account, args.requiredAtomic, args.targetChainId, args.recipient],
  );

  // A-1: CCTP (Arc 以外の宛先) の再開を残高から切り離す。enumeratePathOptions は残高が請求額を
  // 割った source を落とすので、burn 後に mint が終わらないまま (宛先のガス不足・タブを閉じた・
  // RPC 障害) 残高が減ると、再読込で選択肢ごと消え、D9 の committed 復元も再開ボタンも hash 貼付け
  // パネルも届かなくなる (= 親フォームの直接払いのロックが外れて二重払いできる)。Gateway の
  // recoveryOnly と同じく、保存された記録そのものを起点に全 buyer source を走査する。
  const [cctpRecoveryTargets, setCctpRecoveryTargets] = useState<readonly CrossChainTarget[]>([]);
  // 走査が終わった scope。終わるまでは cctpRecoveryScanning として親のロックを保つ (Gateway の scanning と同じ)。
  const [cctpScannedScope, setCctpScannedScope] = useState('');
  // 記録はあるのに読めない (getItem の例外・JSON の破損・ブラウザでの storage の取得拒否) source。
  // 送金済みかを判定できない。
  const [cctpUnreadableSources, setCctpUnreadableSources] = useState<readonly number[]>([]);
  // ロックの理由は独立に持つ (第 9 回レビュー A-1)。既存の isCommitted (Gateway の走査・再確認と、この
  // mount の実行が立て外しする) とは別に、「保存済みの CCTP の burn の証拠がある」(cctpRecoveryTargets) と
  // 「CCTP の記録が読めない」(cctpUnreadableSources) を走査の結果としてだけ持ち、外に出す committed は
  // その OR にする。Gateway の解除 (setIsCommitted(false)) は CCTP の理由に触れず、CCTP の走査も
  // isCommitted には触れない。どちらも走査完了と同じ描画で立つので、親への通知は false を挟まない。
  const scanCctpRecovery = useCallback(() => {
    const found: CrossChainTarget[] = [];
    const unreadable: number[] = [];
    if (!forwardOnly) {
      for (const target of BUYER_SOURCE_TARGETS) {
        if (target.chainId === args.targetChainId) continue;
        const key = sessionKeyFor('cctp-v2', target.chainId);
        if (!key) continue;
        const entry = readResumeStateForScan(key);
        if (entry.kind === 'unreadable') unreadable.push(target.chainId);
        else if (entry.kind === 'present' && hasCommittedEvidence(entry.state)) found.push(target);
      }
    }
    // 同じ集合なら参照を保つ (pathOptions と Chooser の選択を作り直さない)。
    setCctpRecoveryTargets((current) =>
      current.length === found.length && current.every((t, i) => t === found[i]) ? current : found);
    setCctpUnreadableSources((current) =>
      current.length === unreadable.length && current.every((c, i) => c === unreadable[i]) ? current : unreadable);
    setCctpScannedScope(recoveryScope);
  }, [forwardOnly, sessionKeyFor, args.targetChainId, recoveryScope]);
  useEffect(() => { scanCctpRecovery(); }, [scanCctpRecovery]);
  const cctpRecoverySources = useMemo(() => cctpRecoveryTargets.map((t) => t.chainId), [cctpRecoveryTargets]);
  const cctpBlocksNewTransfer = cctpRecoverySources.length > 0 || cctpUnreadableSources.length > 0;

  // 関所のうち、保存した記録を見る部分。burn の印を書く直前にも同じ検査を通す (commitBurnIntent)。
  const assertNoOtherRecord = useCallback((attempt: { kind: 'cctp-v2' | 'gateway'; sourceChainId: number; slot: BurnSlot; row?: number }) => {
    const block = (reason: NewTransferBlockReason): never => {
      throw new CrossChainRecoveryBurnBlockedError({ slot: attempt.slot, row: attempt.row, sourceChainId: attempt.sourceChainId, reason });
    };
    for (const target of BUYER_SOURCE_TARGETS) {
      if (target.chainId === args.targetChainId) continue;
      const key = sessionKeyFor('cctp-v2', target.chainId);
      if (!key) continue;
      const entry = readResumeStateForScan(key);
      if (entry.kind === 'unreadable') block('cctp-unreadable');
      const self = attempt.kind === 'cctp-v2' && target.chainId === attempt.sourceChainId;
      if (!self && entry.kind === 'present' && hasCommittedEvidence(entry.state)) block('cctp-record');
    }
    if (attempt.kind === 'cctp-v2') {
      // Gateway の記録は safeExecuteOption と同じ条件 (この mount で確かめて解除できる) を満たさなければ止める。
      // Gateway の新しい認可どうしの判断は既存の executor (fresh / replacement / recheckOnly) に任せる。
      const scope = sessionKeyFor('gateway', 0);
      const scan = scope && !forwardOnly ? scanGatewayResumeStates(scope) : undefined;
      if (scan?.kind === 'unreadable') block('gateway-unresolved');
      const entries = scan?.kind === 'ok' ? scan.entries : [];
      if (!gatewayEntriesReleasable(entries, gatewayChecked.current)) block('gateway-unresolved');
    }
  }, [args.targetChainId, sessionKeyFor, forwardOnly]);

  // A-1: 新しく価値を送る操作の関所 (1 か所)。CCTP の決定表が burn を返した後の approve / burn と、Gateway の
  // 新しい認可 / 置き換えの署名は、どちらも executor が wallet に触れる直前にここを呼ぶ (表は PR 本文)。
  // 何の波及を断つ防御か: 別の送金元・別の経路に「送ったかもしれない」記録が残ったまま新しい送金を始めると、
  // その記録の送金が届いていた場合に二重払いになる。今回の操作の対象の確認 (例: B の未送金) では、別の記録
  // (例: 読めない A) から送っていないことは証明できない。保存は同期で読めるので、呼ばれた時点の状態で決める。
  // 既存の burn の続き (adopt / mint) と、決定表が burn と判定したその送金元自身の記録は通す。
  const assertNoUnresolvedRecovery = useCallback((attempt: {
    kind: 'cctp-v2' | 'gateway'; sourceChainId: number; recoveryOnly?: boolean; slot: BurnSlot; row?: number;
  }) => {
    const block = (reason: NewTransferBlockReason): never => {
      throw new CrossChainRecoveryBurnBlockedError({ slot: attempt.slot, row: attempt.row, sourceChainId: attempt.sourceChainId, reason });
    };
    if (newTransferBlocked.current) block('same-chain-unsettled');
    if (paymentCompleted.current && attempt.slot === 'merchant') block('payment-completed');
    // 回復専用の選択肢は残高検査を経ていないので、新しい burn は始めない。
    if (attempt.recoveryOnly) block('recovery-only');
    assertNoOtherRecord(attempt);
  }, [assertNoOtherRecord]);

  const pathOptions = useMemo<PathOption[]>(() => {
    if (args.requiredAtomic <= 0n) return [];
    const options = balancesQuery.data ? enumeratePathOptions({
      targetChainId: args.targetChainId,
      requiredAtomic: args.requiredAtomic,
      balances: balancesQuery.data,
      forwardQuotes,
    }) : [];
    if (forwardOnly || !account || result) return options;

    const recoveryOptions: PathOption[] = gatewayEntries.map<PathOption>(({ key }) => ({
      key: `gateway-${domainForChainId(key.sourceChainId)}`, kind: 'gateway', recoveryOnly: true,
      sourceChainId: key.sourceChainId, sourceDomain: domainForChainId(key.sourceChainId)!,
      sourceBalanceAtomic: 0n, serviceFeeAtomic: estimateGatewayMaxFee(args.requiredAtomic),
      estimatedGasUnits: 150_000n, gasOnChainId: args.targetChainId, etaSeconds: 5,
    })).filter((o) => o.sourceDomain !== undefined);
    // A-1: 保存済み CCTP 記録の source は残高に関係なく回復専用で出す。残高が足りて enumerator が
    // 同じ source を出しているときは既存の選択肢をそのまま使い、何も足さない (既存経路は不変)。
    const cctpRecoveryOptions: PathOption[] = cctpRecoveryTargets
      .filter((target) => !options.some((o) => o.key === `cctp-v2-${target.chainId}`))
      .map((target) => cctpRecoveryOption(target, args.requiredAtomic));
    return [...recoveryOptions, ...cctpRecoveryOptions, ...options.filter((o) => !recoveryOptions.some((r) => r.key === o.key))];
  }, [balancesQuery.data, args.requiredAtomic, args.targetChainId, forwardQuotes,
    forwardOnly, account, result, gatewayEntries, cctpRecoveryTargets]);

  const scanGateway = useCallback(() => {
    if (gatewayCheckedScope.current !== recoveryScope) {
      gatewayChecked.current.clear(); gatewayCheckedScope.current = recoveryScope;
      // Gateway invoice changes must not reset the existing CCTP completion/commitment behavior.
      setResult((current) => current?.path === 'gateway' ? undefined : current);
      if (gatewayOwnsCommit.current) { setError(undefined); setProgress(undefined); }
    }
    const scope = sessionKeyFor('gateway', 0);
    if (forwardOnly || !scope) {
      setGatewayRecovery(undefined); setGatewayEntries([]); setGatewayScannedScope(recoveryScope);
      if (gatewayOwnsCommit.current) setIsCommitted(false);
      gatewayOwnsCommit.current = false;
      return;
    }
    const scan = scanGatewayResumeStates(scope);
    const pending: PendingGatewayRecovery | undefined = scan.kind === 'unreadable'
      ? { kind: 'unreadable' } : scan.entries.length ? { kind: 'pending', ...scan.entries[0] } : undefined;
    setGatewayEntries(scan.kind === 'ok' ? scan.entries : []);
    setGatewayRecovery(pending);
    setGatewayScannedScope(recoveryScope);
    // Persisted classification is evidence to recheck, never permission to unlock on reload.
    if (pending || gatewayOwnsCommit.current) setIsCommitted(!!pending);
    gatewayOwnsCommit.current = !!pending;
    return pending;
  }, [forwardOnly, sessionKeyFor, recoveryScope]);
  useEffect(() => { scanGateway(); }, [scanGateway]);

  useEffect(() => {
    if (!account || !destPublicClient || forwardOnly) return;
    let cancelled = false; let running = false;
    const poll = async () => {
      if (running) return;
      running = true;
      try {
        for (const record of loadGatewayConfirmingStates(account, args.targetChainId)) {
          const state = await reconcileGatewayReceipt(destPublicClient, args.targetChainId, record.state);
          if (cancelled) return;
          saveGatewayResumeStateStrict(record.key, state, record.state);
          if (state.completion === 'settled') {
            archiveGatewayResumeState(record.key, state);
            scanGateway();
          } else if (activeGatewayAttempt(state.merchant)?.status !== activeGatewayAttempt(record.state.merchant)?.status) scanGateway();
        }
        for (const record of loadGatewayReceipts(account, args.targetChainId)) {
          const state = await reconcileGatewayReceipt(destPublicClient, args.targetChainId, record.state);
          if (cancelled) return;
          saveGatewayReceipt({ ...record, state });
          const merchant = activeGatewayAttempt(state.merchant);
          if (merchant?.settledTxHash) backfillGatewayPayerReceipt(args.targetChainId, merchant.transferSpecHash, merchant.settledTxHash);
        }
      } catch {
        // Background receipt/storage failures must not affect a new invoice, its lock, or onSuccess.
      } finally { running = false; }
    };
    void poll();
    const timer = setInterval(() => void poll(), 10_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [account, args.targetChainId, destPublicClient, forwardOnly, gatewayReceiptRevision, scanGateway]);

  const scanRecovery = useCallback(() => {
    if (!forwardOnly || !account) { setRecovery(undefined); setScannedScope(recoveryScope); return; }
    let pending: PendingForwardRecovery | undefined;
    for (const target of BUYER_SOURCE_TARGETS) {
      const key = sessionKeyFor('cctp-v2', target.chainId);
      if (!key) continue;
      const entry = loadResumeStateDiscriminated(key);
      if (entry.kind === 'unreadable') { pending = { kind: 'unreadable', sourceChainId: target.chainId }; break; }
      if (entry.kind === 'present' && (entry.state.burnIntent || entry.state.burnTxHash)) {
        pending ??= { kind: 'pending', sourceChainId: target.chainId, state: entry.state };
      }
    }
    setRecovery(pending);
    setScannedScope(recoveryScope);
    return pending;
  }, [forwardOnly, account, sessionKeyFor, recoveryScope]);
  useEffect(() => { scanRecovery(); setRecoveryQuote(undefined); }, [scanRecovery]);

  // D9: mount 時 (reload 後) に marker / burn hash / attestation が残っていれば committed を
  // 復元する。復元しないと、再読込しただけで親フォームの直接決済ロックが外れ、burn 済 (または
  // 「送るつもり」が確定済) の決済をもう一度別経路で払えてしまう。marker は「不可逆境界の
  // 一歩手前」なので、reload を跨いでも塞ぎ続ける (設計 §7)。
  useEffect(() => {
    if (forwardOnly || isCommitted) return;
    for (const option of pathOptions) {
      if (option.kind !== 'cctp-v2') continue;
      const key = sessionKeyFor(option.kind, option.sourceChainId);
      if (!key) continue;
      const s = loadResumeState<ResumeState>(key);
      if (!s) continue;
      if (
        ('burnTxHash' in s && !!s.burnTxHash) ||
        ('burnIntent' in s && !!s.burnIntent) ||
        ('merchantAttestation' in s && !!s.merchantAttestation)
      ) {
        setIsCommitted(true);
        return;
      }
    }
  }, [pathOptions, sessionKeyFor, isCommitted, forwardOnly]);

  // 選択経路と再開用の core: source chain + path kind + destDomain を受け取り、
  // Gateway / CCTP V2 dispatch を行う。
  type ExecuteCoreArgs =
    | {
        kind: 'gateway';
        replacement?: GatewayReplacement;
        newPayment?: boolean;
        continuation?: Continuation;
        sourceChainId: number;
        sourceDomain: CircleDomain;
        destDomain: CircleDomain;
      }
    | {
        kind: 'cctp-v2';
        forward?: ExecuteCctpTransferArgs['forward'];
        /** A-1: 回復専用の選択肢からの実行。executor は判定が burn なら approve の前で止める。 */
        recoveryOnly?: boolean;
        continuation?: Continuation;
        sourceChainId: number;
        sourceDomain: CircleDomain;
        destDomain: CircleDomain;
      };

  // 前の送金の続きとして始めた操作 (「続きから支払う」・確認待ちの再確認・tx hash の採用・Arc / Gateway の再確認) なのに、その
  // 記録がもう無い。記録は送金が完了すると消える (別のタブで完了した場合を含む) ので、そのまま進めると新しい送金になる。送金せずに
  // 止め、読み込み直すまでこの請求の支払いを塞ぐ (前の送金の結果を確かめる前に払わせない)。
  const markRecordMissing = useCallback((sourceChainId: number) => {
    setRecordMissingScopes((scopes) => scopes.includes(recoveryScope) ? scopes : [...scopes, recoveryScope]);
    // 既に立っている isCommitted は外さない。どの請求のロックかを区別しないので、読み込み直すまで残すほうに倒す。
    return new CrossChainRecoveryBurnBlockedError({ slot: 'merchant', sourceChainId, reason: 'record-missing' });
  }, [recoveryScope]);
  // 続きの記録を読む。「なし」と「読めない」を初回の送金に化けさせず、読めた state をそのまま実行に使わせる。
  const readContinuation = useCallback((kind: 'gateway' | 'cctp-v2', sourceChainId: number, continuation: Continuation): ResumeState => {
    const key = sessionKeyFor(kind, sourceChainId);
    if (!key) throw new Error('wallet not connected');
    const entry = kind === 'gateway' ? loadGatewayResumeState(key) : forwardOnly ? loadResumeStateDiscriminated(key) : readResumeStateForScan(key);
    if (entry.kind === 'unreadable') throw new ResumeStoreReadError();
    if (entry.kind === 'absent' || (continuation !== 'record' && !hasCommittedEvidence(entry.state))) throw markRecordMissing(sourceChainId);
    return entry.state;
  }, [sessionKeyFor, forwardOnly, markRecordMissing]);

  const runCore = useCallback(
    async (core: ExecuteCoreArgs): Promise<ExecuteResult> => {
      if (core.kind === 'cctp-v2') gatewayOwnsCommit.current = false;
      if (forwardOnly && (core.kind !== 'cctp-v2' || !core.forward)) throw new Error('Arc requires explicit forwarding option');
      if (!account || !walletClient || !destPublicClient) {
        throw new Error('wallet not connected');
      }
      const destDeployment = resolveDeployment('usdc', args.targetChainId);
      if (!destDeployment) {
        throw new Error(
          `USDC deployment missing for target chainId ${args.targetChainId}`,
        );
      }
      const sourceDeployment = resolveDeployment('usdc', core.sourceChainId);
      if (!sourceDeployment) {
        throw new Error(
          `USDC deployment missing for source chainId ${core.sourceChainId}`,
        );
      }
      let sourcePublicClient = sourcePublicClients.current.get(core.sourceChainId);
      if (!sourcePublicClient) {
        const sourceChain = chainObjectForId(core.sourceChainId);
        // USDC deployment と chain 定義のずれが、不明瞭な RPC エラーとして決済へ波及するのを防ぐ。
        if (!sourceChain) {
          throw new Error(`Unsupported source chainId ${core.sourceChainId}`);
        }
        sourcePublicClient = createPublicClient({
          chain: sourceChain,
          transport: transportForChain(core.sourceChainId),
        });
        sourcePublicClients.current.set(core.sourceChainId, sourcePublicClient);
      }

      const reportProgress: (p: CrossChainProgress) => void = (p) => {
        setProgress(p);
      };

      // 請求額を merchant 本送金 (bridgedAmount) と OpenPay 利用料 (feeAmount) に分割。
      // fee=0 (Phase 1) では実質 merchant 宛 1 本ブリッジ、fee>0 で execute 側の
      // bridgeFee guard が operator 宛 2 本目を復活させる。
      const { feeAmount, bridgedAmount } = computeCrossChainFeeSplit(
        args.requiredAtomic,
        'usdc',
        'standard',
      );

      // 中断再開: payment params で session key を作り、完了済みステップを
      // localStorage から復元 (resume)、各ステップ完了で保存 (onStep)。
      // CCTP は全完了で削除、Gateway は完了後も identity / receipt 回収履歴を保持する。
      const sessionKey: ResumeSessionKey = {
        account,
        kind: core.kind,
        sourceChainId: core.sourceChainId,
        destChainId: args.targetChainId,
        recipient: args.recipient,
        valueAtomic: bridgedAmount,
        feeAtomic: feeAmount,
      };
      // commitBurnIntent が marker を混ぜ込むために、直近の resume state を保持する。
      // scan 後の storage 障害を「記録なし→新 burn」へ波及させない。forward は判別読取を維持。
      const gatewayScan = core.kind === 'gateway' ? scanGatewayResumeStates(sessionKey) : undefined;
      if (gatewayScan?.kind === 'unreadable') throw gatewayScan.error;
      const continued = core.continuation ? readContinuation(core.kind, core.sourceChainId, core.continuation) : undefined;
      const recovered = continued ? { kind: 'present' as const, state: continued } : core.kind === 'gateway' ? loadGatewayResumeState(sessionKey) : forwardOnly ? loadResumeStateDiscriminated(sessionKey) : undefined;
      if (recovered?.kind === 'unreadable') throw recovered.error;
      const loaded = forwardOnly || core.kind === 'gateway' ? undefined : (continued ?? loadResumeState(sessionKey)) as CctpResumeState | undefined;
      let latestState: ResumeState = (forwardOnly || core.kind === 'gateway')
        ? { ...(recovered?.kind === 'present' ? recovered.state : {}) }
        : { ...loaded };
      // 排他を使えないブラウザの最低線: 送金の一歩手前で保存した記録を読み直し、実行中に別の画面が進めた跡があれば止める。
      // 読み直しと保存は一体ではないので、ほぼ同時に進んだ 2 つまでは止められない (それを止めるのは Web Locks)。
      // 相手が終わると記録は消えるので、止めた請求は読み込み直すまで塞ぐ (残った approve の記録から送り直させない)。
      const stopIfOtherWindow = (check: () => void) => {
        try {
          check();
        } catch (e) {
          // 記録を読めなかったときも同じに扱う (見えない間に相手が終えて記録が消えると、後からは確かめられない)。
          markOtherWindow();
          throw e;
        }
      };
      let recordStored = core.kind === 'cctp-v2' && (loaded !== undefined || recovered?.kind === 'present');
      const assertOwnRecord = () => {
        const entry = readResumeStateForScan(sessionKey);
        if (entry.kind === 'unreadable') throw new ResumeStoreReadError();
        const stored = entry.kind === 'present' ? entry.state as CctpResumeState : undefined;
        const known = latestState as CctpResumeState;
        // 知らない印・hash がある = 別の画面が書いた。あったはずの記録が無い = 別の画面で完了した。
        const changed = stored ? (['burnIntent', 'burnTxHash', 'mintTxHash', 'feeBurnIntent', 'feeBurnTxHash', 'feeMintTxHash'] as const)
          .some((field) => stored[field] !== undefined && JSON.stringify(stored[field]) !== JSON.stringify(known[field])) : recordStored;
        if (changed) throw new CrossChainRecoveryBurnBlockedError({ slot: 'merchant', sourceChainId: core.sourceChainId, reason: stored ? 'cctp-record' : 'record-missing' });
      };
      const otherGateways = gatewayEntries.filter((e) => e.key.sourceChainId !== core.sourceChainId);
      // ほかの送金元の記録が、この画面に出しているものと違えば (増えた・消えた・認可が替わった・読めない)、別の画面が進めたと見て止める。
      const assertOtherGatewaysUnchanged = () => {
        const scan = scanGatewayResumeStates(sessionKey);
        const stored = scan.kind === 'ok' ? scan.entries.filter((e) => e.key.sourceChainId !== core.sourceChainId) : undefined;
        const unchanged = stored?.length === otherGateways.length && stored.every((e) =>
          otherGateways.some((shown) => shown.key.sourceChainId === e.key.sourceChainId && sameGatewayAuthorization(shown.state, e.state)));
        if (!unchanged) throw new CrossChainRecoveryBurnBlockedError({ slot: 'merchant', sourceChainId: core.sourceChainId, reason: 'gateway-unresolved' });
      };
      if (core.kind === 'gateway') stopIfOtherWindow(assertOtherGatewaysUnchanged);
      const onStep = (s: ResumeState, beforeSigning?: GatewayResumeState, beforeRequest?: GatewayRequestGuard) => {
        // approve の記録 (まだ送っていない) で、別の画面の送金の記録を消さない。
        if (core.kind === 'cctp-v2' && 'approveTxHash' in s && s.approveTxHash !== (latestState as CctpResumeState).approveTxHash) {
          stopIfOtherWindow(() => {
            assertNoOtherRecord({ kind: 'cctp-v2', sourceChainId: core.sourceChainId, slot: 'merchant' });
            assertOwnRecord();
          });
        }
        // Gateway の署名の直前。自分の送金元の記録は、下の保存 (beforeSigning) が照合する。
        if (core.kind === 'gateway' && beforeSigning) stopIfOtherWindow(() => {
          assertNoOtherRecord({ kind: 'gateway', sourceChainId: core.sourceChainId, slot: 'merchant' });
          assertOtherGatewaysUnchanged();
        });
        latestState = forwardOnly ? { ...latestState, ...s,
          forward: { ...(latestState as CctpResumeState).forward!, ...(s as CctpResumeState).forward! } } : s;
        // D4a: 親子 UI の同一 mount 排他は storage 成否より先に確定する。CCTP は
        // merchant burn hash / burn-intent marker、Gateway は署名前の intent 保存が
        // 送金の不可逆境界。approveTxHash だけでは資金移動前なので committed にせず、
        // 失敗時の通常 Pay を許す。
        if (
          (core.kind === 'cctp-v2' &&
            (('burnTxHash' in s && !!s.burnTxHash) ||
              ('burnIntent' in s && !!s.burnIntent))) ||
          (core.kind === 'gateway' && ('merchant' in s || 'merchantAttestation' in s))
        ) {
          setIsCommitted(true);
        }
        // Gateway と forwarding は全 step を strict 保存し、記録喪失からの再署名を防ぐ。
        // 既存の legacy CCTP step 記録の best-effort 方針は維持する。
        if (forwardOnly) {
          saveResumeStateStrict(sessionKey, latestState);
          if (latestScope.current === recoveryScope) setRecovery({ kind: 'pending', sourceChainId: core.sourceChainId, state: latestState as CctpResumeState });
        } else if (core.kind === 'gateway') {
          gatewayOwnsCommit.current = true;
          const gatewayState = s as GatewayResumeState;
          saveGatewayResumeStateStrict(sessionKey, gatewayState, beforeSigning, beforeRequest);
          if (gatewayState.completion === 'settled') {
            archiveGatewayResumeState(sessionKey, gatewayState);
            gatewayChecked.current.delete(core.sourceChainId);
            setGatewayReceiptRevision((v) => v + 1);
            scanGateway();
          } else {
            if (gatewayState.completion === 'confirming') setGatewayReceiptRevision((v) => v + 1);
            gatewayChecked.current.set(core.sourceChainId, gatewayState);
            const outstanding = gatewayHasOutstanding(gatewayState);
            setGatewayRecovery(outstanding ? { kind: 'pending', key: sessionKey, state: gatewayState }
              : otherGateways.length ? { kind: 'pending', ...otherGateways[0] } : undefined);
            setGatewayEntries([...otherGateways, ...(outstanding ? [{ key: sessionKey, state: gatewayState }] : [])]);
            // Every source must be freshly releasable before another path can pay this invoice.
            setIsCommitted(!gatewayCanRelease(gatewayState) || !gatewayEntriesReleasable(otherGateways, gatewayChecked.current));
            // この送金元を解除できても、ほかの送金元が変わっていたら、親の支払いも新しい署名もさせない。
            if (gatewayCanRelease(gatewayState)) stopIfOtherWindow(assertOtherGatewaysUnchanged);
          }
        } else {
          saveResumeState(sessionKey, s);
          recordStored ||= readResumeStateForScan(sessionKey).kind === 'present';
        }
      };

      // A1: burn-intent marker の fail-closed 永続化。read-back まで確認できた場合だけ
      // 「送るつもり」を確定させ、そこで初めて親 UI を排他する。
      // ※ 上の D4a コメント (排他は storage 成否より先) とは順序が逆になるが、理由が違う:
      //   D4a は best-effort 保存が前提で「保存できなくても送金は起きた」側に倒す。marker は
      //   fail-closed なので「書けた ⇒ 送る ⇒ 塞ぐ」で一貫する (書けなければ burn しないので
      //   塞ぐ必要もなく、親の通常決済を使わせる方が正しい)。
      const commitBurnIntent = (marker: BurnIntentMarker, slot: BurnSlot, metadata?: { forward: NonNullable<CctpResumeState['forward']> }) => {
        stopIfOtherWindow(() => {
          assertNoOtherRecord({ kind: 'cctp-v2', sourceChainId: core.sourceChainId, slot });
          assertOwnRecord();
        });
        const next: CctpResumeState = {
          ...(latestState as CctpResumeState),
          ...metadata,
          ...(slot === 'merchant'
            ? { burnIntent: marker }
            : { feeBurnIntent: marker }),
        };
        saveResumeStateStrict(sessionKey, next); // 失敗は throw → burn しない
        latestState = next;
        recordStored = true;
        setIsCommitted(true);
      };

      // merchant mint 確定時に会計ログ (KV) を発火する。cross-chain は買い手の端末で実行され
      // localStorage は買い手の控えにしかならないため、店舗向けの会計記録は KV ログが本筋。
      // 値は全て unreconciled (reported): merchantAmount=bridgedAmount は bridge intent (実着金
      // = minted は bridge fee 控除後で B-3 の receipt 照合で確定)、bridgeFeeMax は ceiling。
      // resume で複数回発火し得るので、集計層が (bridge+chainId+mintTxHash) で dedup する。
      const onMerchantMint: OnMerchantMint = (info) => {
        const bridgeFeeMax =
          info.forward ? BigInt(info.forward.maxFeeAtomic) : core.kind === 'cctp-v2'
            ? estimateCctpMaxFee(bridgedAmount)
            : estimateGatewayMaxFee(bridgedAmount);
        void logPaymentEvent(
          buildPaymentLogEvent(
            {
              flow: 'direct',
              chainId: args.targetChainId,
              tokenAddress: destDeployment.address,
              merchant: args.recipient,
              merchantAmount: info.forward ? BigInt(info.forward.verifiedNetAtomic) : bridgedAmount,
              customer: account,
              feeReceiver: args.feeReceiver,
              feeAmount, // OpenPay cross-chain 利用料 (Phase1 alpha = 0)
              saleAmount: args.requiredAtomic, // 請求総額 (gross)
              bridge: core.kind,
              sourceChainId: core.sourceChainId,
              bridgedAmount: info.forward ? BigInt(info.forward.grossAtomic) : bridgedAmount,
              bridgeFeeMax,
              burnTxHash: info.burnTxHash,
              gatewayTransferSpecHash: info.transferSpecHash,
            },
            { result: 'success', txHash: info.mintTxHash },
          ),
        );
      };

      if (core.kind === 'gateway') {
        const resume = recovered?.kind === 'present' ? recovered.state as GatewayResumeState : undefined;
        if (resume?.merchantAttestation) setIsCommitted(true);
        const gatewayArgs: ExecuteGatewayTransferArgs = {
          replacement: core.replacement,
          newPayment: core.newPayment,
          recheckOnly: !gatewayEntriesReleasable(otherGateways, gatewayChecked.current),
          walletClient,
          sourcePublicClient,
          destPublicClient,
          switchChainAsync,
          account,
          sourceChainId: core.sourceChainId,
          destChainId: args.targetChainId,
          sourceDomain: core.sourceDomain,
          destDomain: core.destDomain,
          sourceToken: sourceDeployment.address,
          destToken: destDeployment.address,
          recipient: args.recipient,
          valueAtomic: bridgedAmount,
          feeReceiver: args.feeReceiver,
          feeAmount,
          resume,
          onStep,
          onProgress: reportProgress,
          onMerchantMint,
          // A-1: 新しい認可・置き換えの署名の直前の関所 (CCTP の未解決の記録を見る)。
          assertNewAuthorizationAllowed: (phase) => assertNoUnresolvedRecovery({
            kind: 'gateway', sourceChainId: core.sourceChainId, slot: phase }),
        };
        const result = await executeGatewayTransfer(gatewayArgs);
        // Completed identities live only in the receipt store; never resume them for a new invoice.
        return result;
      }
      // cctp-v2
      const resume = forwardOnly ? latestState as CctpResumeState : loaded;
      // marker (送るつもり) だけでも不可逆境界の一歩手前なので、親フォームの直接決済・
      // 別チェーン決済を塞ぐ (hash が残っていない中断からの復元も含めて排他する)。
      if (resume?.burnTxHash || resume?.burnIntent) setIsCommitted(true);
      // 二段確認は 1 回の実行で消費する (arm したまま放置しても次回以降に効かない)。
      const allowManualReburn = manualReburnArmedRef.current === `${recoveryScope}:${core.sourceChainId}`;
      if (!forwardOnly || core.forward?.allowBurn !== false) {
        manualReburnArmedRef.current = undefined;
        setManualReburnArmed(undefined);
      }
      const cctpArgs: ExecuteCctpTransferArgs = {
        forward: core.forward,
        walletClient,
        sourcePublicClient,
        destPublicClient,
        switchChainAsync,
        account,
        sourceChainId: core.sourceChainId,
        destChainId: args.targetChainId,
        destDomain: core.destDomain,
        sourceDomain: core.sourceDomain,
        sourceToken: sourceDeployment.address,
        recipient: args.recipient,
        valueAtomic: bridgedAmount,
        feeReceiver: args.feeReceiver,
        feeAmount,
        resume,
        onStep,
        onProgress: reportProgress,
        onMerchantMint,
        commitBurnIntent,
        allowManualReburn,
        allowAutoReburn: CROSS_CHAIN_BURN_AUTORESUME,
        // A-1: 新しい burn の直前の関所 (Arc の forward は executor の入口で別の経路へ分かれ、ここは通らない)。
        assertNewBurnAllowed: (info) => assertNoUnresolvedRecovery({
          kind: 'cctp-v2', sourceChainId: core.sourceChainId,
          // 'adopted' の続きも、本送金の新しい burn はしない (利用料の分は従来どおり)。
          recoveryOnly: core.recoveryOnly || (core.continuation === 'adopted' && info.slot === 'merchant'), ...info }),
      };
      const result = await executeCctpTransfer(cctpArgs);
      if (!forwardOnly || (latestState as CctpResumeState).forward?.state === 'verified') clearResumeState(sessionKey);
      if (forwardOnly && latestScope.current === recoveryScope) scanRecovery();
      return result;
    },
    [
      forwardOnly,
      gatewayEntries,
      scanGateway,
      scanRecovery,
      assertNoUnresolvedRecovery,
      assertNoOtherRecord,
      markOtherWindow,
      readContinuation,
      recoveryScope,
      account,
      args.recipient,
      args.requiredAtomic,
      args.feeReceiver,
      args.targetChainId,
      destPublicClient,
      switchChainAsync,
      walletClient,
    ],
  );

  const executeOption = useCallback(
    async (option: PathOption, continuation?: Continuation): Promise<ExecuteResult | null> => {
      if (forwardOnly) {
        // state reset 前に認可/排他を確認し、競合クリックで committed が解除されるのを防ぐ。
        if (paymentCompleted.current || pendingRecovery || scanRecovery() || !enabled || CROSS_CHAIN_DISABLED || !isArcCrossChainEnabled() ||
            !pathOptions.includes(option) || option.kind !== 'cctp-v2' || option.disabledReason || !option.acceptedQuote) throw new Error('Forward option unavailable');
        assertForwardQuoteBinding(option.acceptedQuote, { sourceChainId: option.sourceChainId,
          sourceDomain: option.sourceDomain, destChainId: args.targetChainId, destDomain: 26,
          recipient: args.recipient, valueAtomic: args.requiredAtomic });
        if (Date.now() >= option.acceptedQuote.expiresAt) throw new CrossChainQuoteExpiredError();

      }
      if (option.kind === 'gateway') {
        const key = sessionKeyFor('gateway', option.sourceChainId);
        const saved = key ? loadGatewayResumeState(key) : undefined;
        if (saved?.kind === 'unreadable') throw saved.error;
        assertGatewayTransferEnabled(saved?.kind === 'present' ? saved.state : undefined);
      }
      if (option.kind === 'cctp-v2' && !forwardOnly) {
        // A-1: この source の記録があるのに読めない (getItem の例外・JSON の破損) ときは、既存の
        // loadResumeState がそれを「なし」にして初回 burn へ進むのを、state reset より前に止める
        // (親の直接払いのロックと同じく、送金済みかを判定できない請求で新しい送金をさせない)。
        const key = sessionKeyFor('cctp-v2', option.sourceChainId);
        if (key && readResumeStateForScan(key).kind === 'unreadable') throw new ResumeStoreReadError();
      }
      setError(undefined);
      setResult(undefined);
      setProgress(undefined);
      if (option.kind !== 'gateway') setIsCommitted(false);
      // D2: 前回の未確定 state を捨てる。残したままだと (a) 再試行の結果が
      // 反映されず wait パネルが出っぱなしで「続きから支払う」が押せない、(b) 新しいエラーが
      // `error && !burnUnresolved` の条件で隠れる。Chooser 経路 (executeOption) は本 UI の
      // 既定の実行経路なので、ここが抜けているとパネルが実質デッドロックになる。
      setUnresolved(undefined);

      // direct option は既存 path (useBatchPayment / useStandardPayment) に委譲。
      // user-selected であっても本 hook は touch しない。
      if (option.kind === 'direct') return null;

      // option には sourceDomain しか乗らないので、target chainId → domain 解決を
      // ここで実行 (executeGateway/Cctp 共通の destDomain 必須引数のため)。
      const destDomainResolved = domainForChainId(args.targetChainId);
      if (destDomainResolved === undefined) {
        throw new Error(
          `No Circle domain for target chainId ${args.targetChainId}`,
        );
      }

      setIsExecuting(true);
      const executeResult = await runCore({
        kind: option.kind,
        ...(option.kind === 'gateway' ? { newPayment: true } : {}),
        ...(forwardOnly ? { forward: { acceptedQuote: option.acceptedQuote! } } : {}),
        ...(option.kind === 'cctp-v2' && option.recoveryOnly ? { recoveryOnly: true } : {}),
        ...(continuation ? { continuation } : {}),
        sourceChainId: option.sourceChainId,
        sourceDomain: option.sourceDomain,
        destDomain: destDomainResolved,
      });
      setResult(executeResult);
      setIsExecuting(false);
      return executeResult;
    },
    [args.targetChainId, args.recipient, args.requiredAtomic, runCore, forwardOnly, pendingRecovery, enabled, pathOptions, scanRecovery, sessionKeyFor],
  );

  // burn 状態未確定の throw は UI 専用パネルに回す (Iris timeout 等の一般エラーとは別扱い)。
  const captureBurnUnresolved = useCallback((e: unknown) => {
    if (!(e instanceof CrossChainBurnUnresolvedError)) {
      // D2: 別種のエラーになったなら前回の未確定パネルは畳む。残すと UI 側の
      // `error && !burnUnresolved` でエラーが表示されず、買い手に無言で失敗する。
      setUnresolved(undefined);
      return;
    }
    setUnresolved({ scope: recoveryScope, info: {
      kind: e.kind,
      slot: e.slot,
      row: e.row,
      reburnable: e.reburnable,
      sourceChainId: e.sourceChainId,
      depositor: e.depositor,
      burnTxHash: e.burnTxHash,
    } });
  }, [recoveryScope]);

  // 内部 throw を error state に取り込み rethrow (UI 側の catch と実行中表示の解除用)。
  const safeExecuteOption = useCallback(
    async (option: PathOption, requested?: Continuation) => {
      if (executionRef.current) throw new Error('Execution already running');
      const outcome = await runExclusive(async () => {
        try {
          // 送った証拠があった送金元 (回復専用の選択肢は残高検査も経ていない) は、押したボタンに関係なく続きとして扱う。
          // ほかの検査と state reset より前に確かめ、実行に使う state は runCore が同じ関数で読む。
          const continuation = option.kind === 'cctp-v2' && !forwardOnly && (option.recoveryOnly ||
            cctpRecoverySources.includes(option.sourceChainId) || burnUnresolved?.sourceChainId === option.sourceChainId) && requested !== 'adopted' ? 'sent' : requested;
          if (continuation && option.kind !== 'direct') readContinuation(option.kind, option.sourceChainId, continuation);
          const scope = sessionKeyFor('gateway', 0);
          const scan = scope && !forwardOnly ? scanGatewayResumeStates(scope) : undefined;
          if (scan?.kind === 'unreadable') throw new Error('Gateway recovery pending');
          const entries = scan?.kind === 'ok' ? scan.entries : [];
          const allReleasable = entries.every((e) => {
            const checked = gatewayChecked.current.get(e.key.sourceChainId);
            return checked && gatewayCanRelease(checked) && gatewayCanRelease(e.state) &&
              activeGatewayAttempt(checked.merchant)?.transferSpecHash === activeGatewayAttempt(e.state.merchant)?.transferSpecHash &&
              activeGatewayAttempt(checked.fee)?.transferSpecHash === activeGatewayAttempt(e.state.fee)?.transferSpecHash;
          });
          const existingGateway = option.kind === 'gateway' && entries.some((e) => e.key.sourceChainId === option.sourceChainId);
          if (!allReleasable && !existingGateway) throw new Error('Gateway recovery pending');
          return await executeOption(option, continuation);
        } catch (e) {
          if (e instanceof CrossChainQuoteExpiredError) setQuoteRevision((v) => v + 1);
          captureBurnUnresolved(e);
          setError(e instanceof Error ? e : new Error(String(e)));
          setIsExecuting(false);
          throw e;
        } finally {
          // 実行中に請求が変わっていたら、前の請求の走査結果で上書きしない (新しい請求は、変わったときに走査済み)。
          const current = latestScope.current === recoveryScope;
          if (current && forwardOnly) scanRecovery();
          // A-1: 同じ mount で burn 後に失敗し、その後の残高再取得で選択肢が消えても再開へ届くよう、
          // 実行のたびに保存済み CCTP 記録を読み直す (読むだけで実行・ロックには触れない)。
          if (current && !forwardOnly) scanCctpRecovery();
        }
      });
      return outcome ? outcome.value : null;
    },
    [runExclusive, executeOption, captureBurnUnresolved, forwardOnly, scanRecovery, scanCctpRecovery, sessionKeyFor,
      cctpRecoverySources, burnUnresolved, readContinuation, recoveryScope],
  );

  // 確認待ちの再確認と tx hash の採用は、chooser でいま選ばれている送金元ではなく、未確定になった送金元の続きだけを進める。
  const continueUnresolved = useCallback(async (withoutNewBurn = false) => {
    const sourceChainId = burnUnresolved?.sourceChainId;
    const target = BUYER_SOURCE_TARGETS.find((t) => t.chainId === sourceChainId);
    if (!target) return;
    // 直前の走査で記録を読めず選択肢が消えていても、記録があるか (読めるか) は safeExecuteOption が確かめる。
    const option = pathOptions.find((o) => o.kind === 'cctp-v2' && o.sourceChainId === sourceChainId) ??
      cctpRecoveryOption(target, args.requiredAtomic);
    await safeExecuteOption(option, withoutNewBurn ? 'adopted' : 'sent');
  }, [burnUnresolved, pathOptions, safeExecuteOption, args.requiredAtomic]);

  // D4: 買い手が explorer で見つけた burn の tx hash を貼って続きから再開する。
  // 「USDC は減っているが hash が resume state に残らなかった」(決定表 row 4 / 20 で
  // 再 burn も開かない状態) の唯一の自己救済経路。採否は人間の申告ではなく on-chain で決める
  // — receipt が success で、その log に marker と一致する DepositForBurn がある場合だけ
  // burnTxHash として採用する (掟 15)。一致しなければ state を一切変えない。
  const verifyAndAdopt = useCallback(
    async (input: string): Promise<AdoptBurnTxHashResult> => {
      const info = burnUnresolved;
      if (!info) return { ok: false, reason: 'unavailable' };
      const hash = normalizeBurnTxHash(input);
      if (!hash) return { ok: false, reason: 'format' };
      const key = sessionKeyFor('cctp-v2', info.sourceChainId);
      if (!key || !unresolvedSourceClient) {
        return { ok: false, reason: 'unavailable' };
      }
      const missing = (): AdoptBurnTxHashResult => {
        setUnresolved(undefined);
        setError(markRecordMissing(info.sourceChainId));
        return { ok: false, reason: 'unavailable' };
      };
      if (readResumeStateForScan(key).kind === 'absent') return missing();
      const state = loadResumeState<CctpResumeState>(key);
      const marker =
        info.slot === 'merchant' ? state?.burnIntent : state?.feeBurnIntent;
      if (!state || !marker) return { ok: false, reason: 'unavailable' };
      let verdict;
      try {
        verdict = await verifyBurnTxHash({
          client: unresolvedSourceClient,
          hash,
          marker,
          tokenMessenger: CCTP_V2_TOKEN_MESSENGER_ADDRESS,
        });
      } catch {
        // RPC 障害を「一致しなかった」に潰さない。何も変えずに「いま確認できない」を返し、
        // 買い手には時間を置いた再試行を促す (誤って再送金に倒さないための隔離)。
        return { ok: false, reason: 'unavailable' };
      }
      if (!verdict.ok) return { ok: false, reason: verdict.reason };
      // 送金済みと確かめられたので、採用できてもできなくても、この送金への再送金の同意は取り消す。
      if (manualReburnArmedRef.current === manualReburnTarget) manualReburnArmedRef.current = undefined;
      setManualReburnArmed((armed) => armed === manualReburnTarget ? undefined : armed);
      // 確かめている間に口座や請求が変わったら、前の請求の記録には触れず、続きも始めない。
      if (latestScope.current !== recoveryScope) return { ok: false, reason: 'unavailable' };
      // 確かめている間に別のタブで完了した記録を、書き戻して復活させない。
      const latest = readResumeStateForScan(key);
      if (latest.kind === 'unreadable') return { ok: false, reason: 'unavailable' };
      if (latest.kind === 'absent' || JSON.stringify((latest.state as CctpResumeState)[info.slot === 'merchant' ? 'burnIntent' : 'feeBurnIntent']) !== JSON.stringify(marker)) return missing();
      // 採用も fail-closed で書く (書けなければ採用しない = 次回また同じ判定に戻るだけ)。
      // 別のタブが先に進めた分 (mint の hash など) を消さないよう、最新の記録に足す。この案内を出した後に違う hash が入ったり、その hash の mint まで進んだりしていたら、
      // 確かめていない方で続けない (変えずに返す)。
      const hashField = info.slot === 'merchant' ? 'burnTxHash' : 'feeBurnTxHash';
      const latestState = latest.state as CctpResumeState;
      // その hash の先まで進んだ証拠 (Arc の転送の nonce 等を含む)。別の burn と混ぜると、別の送金の結果で完了にしてしまう。
      const { forward } = latestState;
      const progressed = info.slot === 'merchant'
        ? latestState.mintTxHash || forward?.sourceEvidence || forward?.nonce || forward?.candidateHash
        : latestState.feeMintTxHash;
      if (latestState[hashField] !== hash && (latestState[hashField] !== info.burnTxHash || progressed)) return { ok: false, reason: 'unavailable' };
      saveResumeStateStrict(key, { ...latestState, [hashField]: hash });
      setUnresolved(undefined);
      setError(undefined);
      return { ok: true };
    },
    [burnUnresolved, sessionKeyFor, unresolvedSourceClient, markRecordMissing, recoveryScope, manualReburnTarget],
  );
  // 確かめている間は、同じ画面の「続きから支払う」等と並行させない (先に始まった実行は、後から取り消せない)。
  const adoptBurnTxHash = useCallback(async (input: string): Promise<AdoptBurnTxHashResult> => {
    if (executionRef.current) return { ok: false, reason: 'unavailable' };
    const outcome = await runExclusive(() => verifyAndAdopt(input), true);
    return outcome ? outcome.value : { ok: false, reason: 'unavailable' };
  }, [verifyAndAdopt, runExclusive]);

  const recheckForward = useCallback(async (consent = false) => {
    // 支払いが済んだ後は、確かめるだけにする (同意しても新しい burn はしない)。
    if (consent && paymentCompleted.current) return;
    if (executionRef.current || pendingRecovery?.kind !== 'pending' || !pendingRecovery.state?.forward || !pendingRecovery.sourceChainId) return;
    const { sourceChainId } = pendingRecovery;
    const sourceDomain = domainForChainId(sourceChainId)!;
    const savedQuote = pendingRecovery.state.forward.acceptedQuote;
    // 再確認は probe-only。probe が burn を返した場合だけ新 quote を提示して二度目の同意を待つ。
    const quote = consent ? recoveryQuote : savedQuote;
    if (!quote) return;
    await runExclusive(async () => {
      try {
        setError(undefined);
        const completed = await runCore({ kind: 'cctp-v2', continuation: 'record', sourceChainId,
          sourceDomain, destDomain: 26, forward: { acceptedQuote: quote, allowBurn: consent } });
        setResult(completed);
        setRecoveryQuote(undefined);
      } catch (e) {
        if (e instanceof CrossChainQuoteExpiredError && latestScope.current === recoveryScope) setRecoveryQuote(e.replacementQuote);
        captureBurnUnresolved(e);
        setError(e instanceof Error ? e : new Error(String(e)));
      } finally {
        setIsExecuting(false);
        if (latestScope.current === recoveryScope) scanRecovery();
      }
    });
  }, [runExclusive, pendingRecovery, recoveryQuote, runCore, captureBurnUnresolved, scanRecovery, recoveryScope]);

  const recheckGateway = useCallback(async (replacement?: GatewayReplacement, sourceChainId?: number, invoicePayable = false) => {
    // An expired/disabled invoice may recover its authorization, but cannot issue a new one at the stale amount.
    if (replacement && !invoicePayable) return;
    if (executionRef.current) return;
    await runExclusive(async () => {
      const scope = sessionKeyFor('gateway', 0);
      const scan = scope ? scanGatewayResumeStates(scope) : undefined;
      // 押した欄の送金の記録がもう無ければ、別の送金元の確認や通常の支払いに替えずに止める。
      const shownKey = gatewayRecovery?.key && { ...gatewayRecovery.key, sourceChainId: sourceChainId ?? gatewayRecovery.key.sourceChainId };
      if (shownKey && loadGatewayResumeState(shownKey).kind === 'absent') {
        setError(markRecordMissing(shownKey.sourceChainId));
        scanGateway();
        return;
      }
      if (scan?.kind !== 'ok' || !scan.entries.length) { scanGateway(); return; }
      const selected = shownKey ? scan.entries.find((e) => e.key.sourceChainId === shownKey.sourceChainId) : scan.entries[0];
      // 表示していない送金元の記録が増えていたら、先に全部を表示する (確かめていない記録を残したままロックを外さない)。
      const unseen = scan.entries.some((e) => !gatewayEntries.some((shown) => shown.key.sourceChainId === e.key.sourceChainId));
      if ((shownKey && !selected) || unseen) { scanGateway(); return; }
      const current = selected ? { kind: 'pending' as const, ...selected } : gatewayRecovery?.kind === 'pending' ? gatewayRecovery : scanGateway();
      if (current?.kind !== 'pending' || !current.key) return;
      const sourceDomain = domainForChainId(current.key.sourceChainId);
      const destDomain = domainForChainId(current.key.destChainId);
      if (sourceDomain === undefined || destDomain === undefined) return;
      setError(undefined);
      try {
        if (current.state?.completion === 'confirming') {
          if (!destPublicClient) return;
          const state = await reconcileGatewayReceipt(destPublicClient, current.key.destChainId, current.state);
          saveGatewayResumeStateStrict(current.key, state, current.state);
          if (state.completion === 'settled') archiveGatewayResumeState(current.key, state);
          scanGateway();
          return; // This invoice already reported its own receipt; recheck is never another onSuccess.
        }
        const completed = await runCore({ kind: 'gateway', continuation: 'record', sourceChainId: current.key.sourceChainId, sourceDomain, destDomain, replacement });
        setResult(completed);
      } catch (e) {
        setError(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }, [runExclusive, gatewayRecovery, gatewayEntries, scanGateway, runCore, sessionKeyFor, destPublicClient, markRecordMissing]);

  // manual パネルの二段確認完了。次の実行だけ、曖昧な状態からの再 burn を許可する。
  const armManualReburn = useCallback(() => {
    manualReburnArmedRef.current = manualReburnTarget;
    setManualReburnArmed(manualReburnTarget);
  }, [manualReburnTarget]);

  // 指定 option (cross-chain) に保存済みの中断 state があるか。runCore と同じ
  // session key で localStorage を確認する。UI が「続きから再開」を案内するため。
  const isOptionResumable = useCallback(
    (option: PathOption): boolean => {
      if (option.kind === 'direct') return false;
      const key = sessionKeyFor(option.kind, option.sourceChainId);
      return key ? hasResumeState(key) : false;
    },
    [sessionKeyFor],
  );

  // 「続きから支払う」と出した時点の記録の種類。押したときに同じだけの記録が残っていることを求める (safeExecuteOption)。
  const continuationOf = useCallback((option: PathOption): Continuation => {
    const key = option.kind === 'cctp-v2' ? sessionKeyFor(option.kind, option.sourceChainId) : undefined;
    const entry = key ? readResumeStateForScan(key) : undefined;
    return entry?.kind === 'present' && hasCommittedEvidence(entry.state) ? 'sent' : 'record';
  }, [sessionKeyFor]);

  return {
    gatewayRecovery: !forwardOnly && account && args.requiredAtomic > 0n && gatewayScannedScope !== recoveryScope
      ? { kind: 'scanning' } : gatewayRecovery ? { ...gatewayRecovery,
        // A-1: CCTP の記録 (burn の証拠・読めない記録) が残る間は、置き換え (新しい認可) を案内しない
        // (押しても関所 assertNoUnresolvedRecovery が止める)。
        replacementAllowed: !cctpBlocksNewTransfer && gatewayEntries.every((e) => e.key.sourceChainId === gatewayRecovery.key?.sourceChainId ||
          (gatewayChecked.current.has(e.key.sourceChainId) && gatewayCanRelease(gatewayChecked.current.get(e.key.sourceChainId)!))),
        entries: gatewayEntries.length > 1 ? gatewayEntries.map(({ key, state }) => ({ kind: 'pending', key, state,
          replacementAllowed: !cctpBlocksNewTransfer && gatewayEntries.every((other) => other.key.sourceChainId === key.sourceChainId ||
            (gatewayChecked.current.has(other.key.sourceChainId) && gatewayCanRelease(gatewayChecked.current.get(other.key.sourceChainId)!))) })) : undefined,
      } : undefined,
    recheckGateway,
    pendingRecovery,
    recoveryQuote,
    recheckForward,
    decision,
    pathOptions,
    progress,
    isExecuting,
    // A-1: ロックの理由の OR (それぞれ独立に立て外しされる・上の scanCctpRecovery の説明)。
    isCommitted: isCommitted || recordMissing || inOtherWindow || cctpRecoverySources.length > 0 || cctpUnreadableSources.length > 0,
    cctpRecoveryScanning: !forwardOnly && !!account && args.requiredAtomic > 0n && cctpScannedScope !== recoveryScope,
    cctpRecoveryUnreadable: cctpUnreadableSources.length > 0,
    cctpRecoverySources,
    cctpUnreadableSources,
    recheckCctpRecords: scanCctpRecovery,
    gatewayReleasable: gatewayEntries.length > 0 && gatewayEntriesReleasable(gatewayEntries, gatewayChecked.current),
    result,
    error,
    refetchBalances: balancesQuery.refetch,
    isFetchingBalances: balancesQuery.isFetching,
    balancesError: balancesQuery.error as Error | null,
    executeOption: safeExecuteOption,
    recordMissing,
    inOtherWindow,
    continueUnresolved,
    continuationOf,
    isOptionResumable,
    burnUnresolved,
    armManualReburn,
    isManualReburnArmed,
    adoptBurnTxHash,
  };
}
