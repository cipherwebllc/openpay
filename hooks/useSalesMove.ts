'use client';

// 「売上をほかのウォレットへ移す」(plans/store-sales-move.md §2.2・§2.3・P2a) の client hook。
// お店がウォレットの JPYC を、利用料 (relay の gas floor) の上乗せで自分の別のウォレットへ移す。署名はチップと同じ recover の形:
// receiveWithAuthorization (to = forwarder・nonce = 分割のコミットメント) に 1 回署名 → POST /api/relay/jpyc/move →
// OpenPay の relayer が Eip3009Forwarder.settle を送る → 送り先へ移す額・OpenPay へ利用料。
//
// 応答の分類と latch は hooks/useJpycEip3009Payment.ts の postRelayPayload・hooks/useUsageFeePayment.ts の
// postUsageFeeRelay と **同じ語彙・同じ分岐順** にする (どれか 1 つだけが新しい応答を fallback 安全と読むと、その hook だけ
// 再署名 = 二重の送金の経路が残る・tests/hooks/relayResponseClassification.test.tsx が 4 つの hook を 1 つの表で固定する)。
//   - 200 ok + txHash → 成功。200 reverted + txHash → 成立しなかった (JPYC は動いていない・次は新しい署名で構わない)。
//   - 202 pending → 送信済み・未確定。throw せずに返し、保持を続ける (次は nonce の status 照会だけ)。返した後、同じ画面でも
//     その照会を始め、終端の結果が分かれば pending の結果に代えて出す (第 10 回レビュー G-2・開き直しを待たない)。
//   - 429 ip_rate_limited → 署名済みの payload を memory に保持し、次は同じ payload の再 POST だけ。
//   - 構造化の non-2xx → server が broadcast 前に確定させた拒否。保持を外す (次は新しい署名)。
//   - それ以外 (fetch の失敗・非 JSON・形の崩れた応答) → 応答不明。ambiguous の latch (単調) を張り、再署名しない。
// ambiguous の解き方は決済 hook と同じ: 署名は保存せず、公開 metadata (openpay:move-intent:v1・決済の枠とは別のキー) だけを
// 保存して /api/relay/jpyc/status を nonce で照会する (lib/relay/relayIntentRecovery.ts)。ページを開き直したときも同じ。
// その公開 metadata (枠) を書けない端末では送らない (第 10 回レビュー G-1): 署名の前に書けるかを確かめ、署名の後に枠そのものを
// 書いて読み戻し、読めなければ POST しない (intent_storage_unavailable)。枠が無いまま送ると、応答を失って開き直した画面が
// 未解決の移動を知らず、新しい署名 (別の nonce) = 二重の移動を許す。枠は sessionStorage (タブごと) なので、タブを閉じて
// 新しいタブで開き直す経路はこの確かめでは塞がらない (受容した限界)。
//
// 試みは 1 つずつで、試みごとに番号 (ticket) を持つ。入口 (move / moveAsync) は react-query に渡す **前に** 同期で
//   1. 試み中 (claimed / running) なら新しい mutation を作らずに断る (二度押し・並行の呼び出し)。
//   2. 番号を取り、mutation の変数に載せる。
// unmount で番号を進めるので、まだ始まっていない (react-query の待ち行列にある・offline で止まっている) 試みも無効になる。
// mutationFn は最初に番号を確かめ (保持した payload の再送・照会の分岐より前)、さらにウォレットの JPYC の読み直しと署名の
// await の後ごとに確かめる。最後の確認と枠の保存・POST の間に await は無い。無効になった試みは枠を書かず POST もしない
// (画面を離れて戻り、新しい試みが送信済みになった後で、古い署名や止まっていた再送が動いても、2 本目を送らず枠も上書きしない)。
// POST を始めた後は今までどおり保持と照会で解く。
// IP 制限 (429) で保持した署名済みの payload は、この hook の memory (retainedRef) にだけある (枠には残さない)。それを送るのは
// この hook の mutationFn の再送の分岐だけで、timer も照会 (照会は ambiguous の保持だけ・読み取りだけ) も送らない。だから
// hook が unmount すると、その payload は二度と送られない (429 は冪等の claim より前の拒否で、その POST は何も動かしていない =
// 開き直した画面で新しい署名をしても二重にはならない)。送られない署名は期限 (5 分) で失効する。
//
// 受容した限界 (決済 hook と同じ): 202 pending の後に tx が revert すると authorization は未使用に戻るが、server の冪等の記録
// (relay:idem: の hash・lib/relay/relayGuards.ts の IDEM_TTL_SEC = 1,800 秒) が残る間は /api/relay/jpyc/status が
// indeterminate を返す (hash があるのに unused を新しい署名の許可に使わない・status route)。その間この画面は「送信済み・確定待ち」の
// まま再署名を止める。解除は照会の部品 (lib/relay/relayIntentRecovery.ts) の規則どおり、**連続 2 回の unused で、最新の応答が
// expiry: 'expired' (チェーンで期限切れ未使用を証明)** のときだけ (indeterminate や応答なしは連続の数を 0 に戻す)。記録が消えて
// から開き直すと、この規則で入力に戻る。1 回の revert を理由に解除する道は作らない (置換や再送と区別できない)。照会の部品が
// 候補の tx の receipt の revert を返しても同じで、不成立にせず応答不明のまま保持する (別の tx が同じ authorization を先に
// 使っていれば JPYC は動いている・第 10 回レビュー PR-03 Codex MUST 1)。照会で新しい署名を許すのは期限切れ未使用の証明だけ。
// (200 の reverted は別: server が revert のブロックに固定して authorization が未使用だと読めたときだけ返す・lib/relay/revertRecheck.ts。)
//
// 成立が確定した後の次の移動 (第 10 回レビュー D-4): resetAfterSuccess が画面の結果だけを消して入力へ戻す。開けるのは、画面に
// 返している result が success のときだけで、送信済み・確定待ち・応答不明・照会中・未解決の枠がある間は何もしない。枠・保持・
// 控えには触らない (成立した移動の枠と保持は、成立が分かった時点で外れている)。次の移動は新しい署名 (新しい nonce) になる。
//
// 決済でもチップでもないので、お店の履歴 (lib/history・売上・CSV・集計) には入れない。支払う側の控え (lib/payerReceipt) にだけ
// 「届く額」と「利用料」を別の項目で残す (§2.2・Q6)。署名・鍵・秘密の値はログに出さない (logger には chainId と段階だけ)。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useAccount, usePublicClient, useWalletClient } from 'wagmi';
import { erc20Abi, formatUnits, type Address, type Hex } from 'viem';
import {
  AUTHORIZATION_VALIDITY_WINDOW_SEC,
  randomAuthorizationNonce,
} from '@/lib/jpycEip3009';
import {
  buildReceiveWithAuthorizationTypedData,
  type ForwarderSettleParams,
} from '@/lib/relay/forwarderIntent';
import { jpycForwarderFor, relayGasFeeValue } from '@/lib/relay/forwarderConfig';
import { isSalesMoveChain } from '@/lib/relay/salesMove';
import { resolveRelayIntent } from '@/lib/relay/relayIntentRecovery';
import { waitForStoredRelayReceipt } from '@/lib/relay/relayStoredReceipt';
import {
  isRelayIpRateLimitedError,
  isRelayResponseUnknownError,
  RelayIpRateLimitedError,
  RelayResponseUnknownError,
} from '@/lib/relay/relayResponseError';
import {
  canStoreSalesMoveIntent,
  clearSalesMoveIntent,
  loadSalesMoveIntent,
  readSalesMoveIntentSlot,
  saveSalesMoveIntent,
  type RelayIntentMetadata,
  type SalesMoveIntentMetadata,
} from '@/lib/paymentIntentStorage';
import {
  appendPayerReceipt,
  buildPayerReceipt,
  promotePayerReceiptStatus,
  type BuildPayerReceiptInput,
} from '@/lib/payerReceipt';
import { env } from '@/lib/env';
import { assertSameWallet, visiblePaymentError } from '@/lib/paymentWalletChanged';
import { logger } from '@/lib/logger';
import { isUserRejection } from '@/lib/walletErrors';
import type { TokenDeployment } from '@/lib/tokens';

export const SALES_MOVE_RELAY_URL = '/api/relay/jpyc/move';

export type SalesMoveParams = {
  /** 送り先 (画面で形と拒否を確かめた後の値)。 */
  destination: Address;
  /** 送り先に届く額 (wei)。利用料はこの額に上乗せされる。 */
  amount: bigint;
};

// success=false (pending でない) は「relay は成立したが tx が on-chain で revert」。pending は送信済み・未確定 (throw しない:
// throw すると呼出側が新しい署名へ進めてしまう)。txHash は pending (使用済みの authorization) で null になりうる。
export type SalesMoveResult = {
  txHash: Hex | null;
  success: boolean;
  pending?: boolean;
};

/** 支払う側の控えの明細の名前 (画面の言語の文言を呼出側が渡す)。 */
export type SalesMoveReceiptLabels = {
  delivered: string;
  fee: string;
  locale: string;
};

type RetainedMove = {
  // 開き直した後の照会では署名を持たないので null。status は公開 metadata の nonce で照会する。
  payload: Record<string, unknown> | null;
  intent: SalesMoveIntentMetadata;
  // false→true のみ許す単調 latch。on-chain の成功 / revert か失効が証明されたときだけ ref ごと外す。
  ambiguous: boolean;
};

/**
 * 保持の状態 (画面に出す)。'ambiguous' = 送信済みかもしれない (再署名しない・status 照会だけ)。'retry' = IP 制限で保持した
 * 署名済み payload (同じ payload の再送だけ)。null = 保持なし (次は新しい署名)。
 */
export type SalesMoveHeld = 'ambiguous' | 'retry' | null;

function heldOf(retained: RetainedMove | null): SalesMoveHeld {
  if (retained === null) return null;
  return retained.ambiguous || !retained.payload ? 'ambiguous' : 'retry';
}

type RelayResponse = {
  ok?: boolean;
  txHash?: Hex | null;
  reverted?: boolean;
  pending?: boolean;
  error?: string;
  retryAfter?: number;
};

function isRelayResponse(value: unknown): value is RelayResponse {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// tx hash は 0x + 64 桁の hex だけ。形の崩れた txHash の応答は成功・revert・pending のどれにもせず、末尾の応答不明に落とす。
function isTxHash(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function retryAfterSeconds(res: Response, body: RelayResponse): number | null {
  const raw = body.retryAfter ?? res.headers.get('retry-after');
  if (raw === null || raw === undefined || raw === '') return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : null;
}

// relay POST + 応答判定。useJpycEip3009Payment.postRelayPayload と同じ語彙・同じ分岐順 (URL だけが違う)。
async function postSalesMove(
  payload: Record<string, unknown>,
): Promise<SalesMoveResult> {
  let res: Response;
  try {
    res = await fetch(SALES_MOVE_RELAY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // POST が server に届いた後で応答だけ失われた可能性がある。通常エラーへ倒すと新しい署名が二重の移動へ波及するため、
    // 専用の曖昧状態にする。
    throw new RelayResponseUnknownError();
  }

  let parsedBody: unknown;
  try {
    parsedBody = await res.json();
  } catch {
    // body 読取失敗も broadcast 前を証明できないため、再署名してよい拒否にしない。
    throw new RelayResponseUnknownError();
  }
  if (!isRelayResponse(parsedBody)) throw new RelayResponseUnknownError();
  const body = parsedBody;

  if (res.ok && body.ok === true && isTxHash(body.txHash)) {
    return { txHash: body.txHash, success: true };
  }
  // relay は成立したが tx が revert (ウォレットの JPYC の変動等)。送金は起きていない。
  if (body.reverted === true && isTxHash(body.txHash)) {
    return { txHash: body.txHash, success: false };
  }
  // 202: broadcast 済だが未確定。throw せず pending を返す。txHash は使用済みのケースで null になりうる。
  if (
    res.status === 202 &&
    body.pending === true &&
    (body.txHash === undefined || body.txHash === null || isTxHash(body.txHash))
  ) {
    return { txHash: body.txHash ?? null, success: false, pending: true };
  }
  // 早期 IP limiter は冪等チェックより前に返る。同じ authorization の応答喪失後再送も 429 になりうるため、通常の構造化
  // error より先に専用状態へ分類する。
  if (!res.ok && res.status === 429 && body.error === 'ip_rate_limited') {
    throw new RelayIpRateLimitedError(retryAfterSeconds(res, body));
  }
  // その他の non-2xx + 構造化 {error:string} は server が broadcast 前に確定させた拒否。2xx の不完全 envelope /
  // 非構造化 non-2xx は未送信を証明できない。
  if (!res.ok && typeof body.error === 'string') throw new Error(body.error);
  throw new RelayResponseUnknownError();
}

// status の照会は既存の recover の形のまま (status route は routeKind を見ない・同じ relay:idem: を読む)。
function relayIntentOf(intent: SalesMoveIntentMetadata): RelayIntentMetadata {
  return {
    chainId: intent.chainId,
    from: intent.from,
    merchant: intent.merchant,
    merchantValue: intent.merchantValue,
    feeValue: intent.feeValue,
    nonce: intent.nonce,
    validBefore: intent.validBefore,
    routeKind: 'recover',
    issuedAt: intent.issuedAt,
  };
}

function sameIntent(a: SalesMoveIntentMetadata, b: SalesMoveIntentMetadata): boolean {
  return (
    a.chainId === b.chainId &&
    a.from.toLowerCase() === b.from.toLowerCase() &&
    a.nonce.toLowerCase() === b.nonce.toLowerCase()
  );
}

function clearSavedIntent(intent: SalesMoveIntentMetadata): void {
  const saved = loadSalesMoveIntent();
  if (saved && sameIntent(saved, intent)) clearSalesMoveIntent();
}

const JPYC_DECIMALS = 18;

type ReceiptLine = NonNullable<BuildPayerReceiptInput['lineItems']>[number];

function receiptLine(name: string, amount: string): ReceiptLine {
  return {
    name,
    quantity: 1,
    unitPrice: amount,
    amount,
    taxRate: null,
    taxCategory: 'out_of_scope',
    taxAmount: '0',
    memo: null,
  };
}

export function useSalesMove(
  deployment: TokenDeployment,
  labels: SalesMoveReceiptLabels,
) {
  const { data: walletClient } = useWalletClient();
  const { address, chainId } = useAccount();
  const publicClient = usePublicClient({ chainId: deployment.chainId });

  const retainedRef = useRef<RetainedMove | null>(null);
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  const mountedRef = useRef(true);
  // 試みの番号 (ticket)。入口で進めて mutation の変数に載せ、unmount でも進める。mutationFn の中で自分の番号でなくなった試みは
  // 何も書かずに止める (まだ始まっていない試みも、署名を待っている試みも)。
  const attemptRef = useRef(0);
  // 入口の直列化 (同期の印)。'claimed' = 入口が mutation を作った (mutationFn はまだ) ・'running' = mutationFn の中。
  // 入口 (move / moveAsync) が react-query に渡す前に見るので、2 つ目の mutation を作らない (react-query の observer は最後の
  // mutation だけを見るので、断った 2 つ目で 1 つ目の結果・送信済みの印を画面から消さない)。
  const entryRef = useRef<'idle' | 'claimed' | 'running'>('idle');
  const recoveryPromiseRef = useRef<{ retained: RetainedMove; promise: Promise<SalesMoveResult> } | null>(null);
  const recoverySleepRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryWakeRef = useRef<(() => void) | null>(null);
  const recoveryFetchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryAbortRef = useRef<AbortController | null>(null);
  // 開き直したときに枠の読み取りが投げた (読めない枠を空と区別する)。立っている間は、移す前に読み直す (runMove)。
  const slotUnreadableRef = useRef(false);
  const [storageReady, setStorageReady] = useState(false);
  const [restoredResult, setRestoredResult] = useState<SalesMoveResult | null>(null);
  const [restoredError, setRestoredError] = useState<Error | null>(null);
  const [recoveryState, setRecoveryState] = useState<'auto' | 'exhausted' | null>(null);
  // 同じ画面での照会 (202 pending の後・「もう一度確かめる」) が着いた終端の結果。mutation の data (pending) や応答不明の error は
  // そのまま残るので、これがあるときはこちらを出す。新しい試みを始めるとき・reset で消す。
  const [followedResult, setFollowedResult] = useState<SalesMoveResult | null>(null);
  // 保持 (retainedRef) の写し。ref は描画を起こさないので、変えるときは必ず setRetained を通して画面にも知らせる。
  const [held, setHeld] = useState<SalesMoveHeld>(null);
  const setRetained = useCallback((next: RetainedMove | null) => {
    retainedRef.current = next;
    if (mountedRef.current) setHeld(heldOf(next));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 署名を待っている試みを無効にする (署名が後から返っても、この hook は枠を書かず POST もしない)。
      attemptRef.current += 1;
      if (recoverySleepRef.current !== null) clearTimeout(recoverySleepRef.current);
      recoveryWakeRef.current?.();
      recoveryWakeRef.current = null;
      if (recoveryFetchTimeoutRef.current !== null) clearTimeout(recoveryFetchTimeoutRef.current);
      recoveryAbortRef.current?.abort();
    };
  }, []);

  const setRecoveryStateIfMounted = useCallback((state: 'auto' | 'exhausted' | null) => {
    if (mountedRef.current) setRecoveryState(state);
  }, []);

  // 支払う側の控え (届く額と利用料を別の明細・合計 = ウォレットから出た額)。同じ tx は receiptId (txHash) で 1 件にまとまり、
  // pending の控えは後から confirmed / failed に上がる (appendPayerReceipt)。revert は pending の控えがあるときだけ failed に
  // する (成立しなかった移動の控えを新しく作らない)。
  const recordReceipt = useCallback(
    (intent: SalesMoveIntentMetadata, txHash: Hex, status: 'confirmed' | 'pending' | 'failed') => {
      if (status === 'failed') {
        promotePayerReceiptStatus(txHash, 'failed');
        return;
      }
      const delivered = BigInt(intent.merchantValue);
      const fee = BigInt(intent.feeValue);
      const total = formatUnits(delivered + fee, JPYC_DECIMALS);
      const { delivered: deliveredLabel, fee: feeLabel, locale } = labelsRef.current;
      appendPayerReceipt(
        buildPayerReceipt({
          txHash,
          chainId: intent.chainId,
          asset: 'jpyc',
          tokenAddress: deployment.address,
          amount: total,
          merchantAddress: intent.merchant,
          payerAddress: intent.from,
          paymentMode: 'gasless',
          gasMode: 'customer',
          lineItems: [
            receiptLine(deliveredLabel, formatUnits(delivered, JPYC_DECIMALS)),
            receiptLine(feeLabel, formatUnits(fee, JPYC_DECIMALS)),
          ],
          totalAmount: total,
          feeAmount: formatUnits(fee, JPYC_DECIMALS),
          status,
          sourceRoute: '/create#move',
          locale,
        }),
      );
    },
    [deployment.address],
  );

  const resolveAmbiguous = useCallback(
    (retained: RetainedMove): Promise<SalesMoveResult> => {
      const existing = recoveryPromiseRef.current;
      if (existing?.retained === retained) return existing.promise;

      const run = (async (): Promise<SalesMoveResult> => {
        setRecoveryStateIfMounted('auto');
        const outcome = await resolveRelayIntent({
          intent: relayIntentOf(retained.intent),
          isMounted: () => mountedRef.current,
          registerSleep: (timer, wake) => {
            recoverySleepRef.current = timer;
            recoveryWakeRef.current = wake;
          },
          clearSleep: (timer) => {
            if (recoverySleepRef.current === timer) {
              recoverySleepRef.current = null;
              recoveryWakeRef.current = null;
            }
          },
          registerFetch: (timer, controller) => {
            recoveryFetchTimeoutRef.current = timer;
            recoveryAbortRef.current = controller;
          },
          clearFetch: (timer, controller) => {
            if (recoveryFetchTimeoutRef.current === timer) recoveryFetchTimeoutRef.current = null;
            if (recoveryAbortRef.current === controller) recoveryAbortRef.current = null;
          },
          waitForReceipt:
            publicClient && retained.intent.chainId === deployment.chainId
              ? async (hash, timeout) => {
                  const receipt = await publicClient.waitForTransactionReceipt({
                    hash,
                    confirmations: 1,
                    timeout,
                  });
                  return { status: receipt.status };
                }
              : (hash, timeout) => waitForStoredRelayReceipt(retained.intent.chainId, hash, timeout),
        });
        if (outcome.kind === 'expired') {
          // チェーン上で期限切れかつ未使用と証明された = この署名ではもう移らない。保持を外し、次は新しい署名を許す。
          if (retainedRef.current === retained) setRetained(null);
          clearSavedIntent(retained.intent);
          setRecoveryStateIfMounted(null);
          throw new Error('relay_unused');
        }
        if (outcome.kind === 'settled' && !outcome.success) {
          // 候補の tx の receipt が revert = 「移動が起きなかった」証拠ではない (第 10 回レビュー PR-03 Codex MUST 1)。forwarder は
          // 誰でも呼べるので、同じ authorization を別の tx が先に実行していれば (reorg・mempool を見た第三者の先回り)、この tx は
          // revert しても JPYC は動いている。照会の部品は、その authorization が別の tx で使われたかを見ずに revert を返す
          // (status route は成功の receipt を照合できたときだけ settled を返すので、ここに来るのは route と手元の RPC の食い違い)。
          // 不成立の確定にせず、保持と枠を残したまま応答不明に倒す (新しい署名を許さない・控えも failed にしない)。次は
          // 「もう一度確かめる」か開き直したときの照会で、status の新しい証拠 (成立・期限切れ未使用の証明) を読む。
          logger.warn('sales_move.recovery_receipt_reverted', { chainId: retained.intent.chainId });
          setRecoveryStateIfMounted('exhausted');
          throw new RelayResponseUnknownError();
        }
        if (outcome.kind === 'settled') {
          if (retainedRef.current === retained) setRetained(null);
          clearSavedIntent(retained.intent);
          setRecoveryStateIfMounted(null);
          recordReceipt(retained.intent, outcome.txHash, outcome.success ? 'confirmed' : 'failed');
          return { txHash: outcome.txHash, success: outcome.success };
        }
        setRecoveryStateIfMounted('exhausted');
        throw new RelayResponseUnknownError();
      })();

      recoveryPromiseRef.current = { retained, promise: run };
      void run
        .finally(() => {
          if (recoveryPromiseRef.current?.promise === run) recoveryPromiseRef.current = null;
        })
        .catch(() => undefined);
      return run;
    },
    [deployment.chainId, publicClient, recordReceipt, setRecoveryStateIfMounted, setRetained],
  );
  const resolveAmbiguousRef = useRef(resolveAmbiguous);
  resolveAmbiguousRef.current = resolveAmbiguous;

  // 同じ画面での照会 (第 10 回レビュー G-2)。送信済みかもしれない保持の status を読み、終端の結果を画面に出す。読み取りだけで、
  // 署名も POST もしない (保持と枠を外すのは今までどおり resolveAmbiguous の中の、成立の証明と期限切れ未使用の証明だけ)。
  // 照会の部品の読み取りは最大 5 回 (3・6・12・24・45 秒の間をおく)。締め切りの目安は 90 秒だが、間を待ってから締め切りを
  // 見るので、status の応答が遅いと 90 秒を超える (共有の部品の性質・lib/relay/relayIntentRecovery.ts)。
  // unmount では、unmount の cleanup が照会の sleep と status の fetch を取り消し、照会の部品が読むのをやめる (枠は残るので
  // 開き直した画面が続きを読む)。
  const followAmbiguous = useCallback(
    (retained: RetainedMove) => {
      void resolveAmbiguous(retained).then(
        (settled) => {
          setRestoredError(null);
          setFollowedResult(settled);
        },
        (error: unknown) => {
          if (error instanceof Error && error.message === 'relay_unused') {
            // 期限切れ未使用の証明 = この署名ではもう移らない (保持と枠は外れた)。この画面が送った移動は「成立しなかった」と
            // 出す (出さないと 202 の pending の表示が残り続ける)。開き直して読んだ枠は、mount の照会と同じく何も出さない。
            setRestoredError(null);
            if (retained.payload !== null) setFollowedResult({ txHash: null, success: false });
          }
          // 応答不明 (照会の打ち切り): 保持と表示はそのまま。次は「もう一度確かめる」(recheck) か、開き直したときの照会。
        },
      );
    },
    [resolveAmbiguous],
  );

  // 開き直したときの照会: 枠があれば、署名を持たない保持として nonce の status を照会し、結果を出す (終端で枠を消す)。
  // React の開発時の二重 mount では、1 回目に張った保持と照会にそのまま付き直す (同じ nonce を 2 本照会しない)。
  useEffect(() => {
    let active = true;
    let retained = retainedRef.current;
    if (!retained) {
      const slot = readSalesMoveIntentSlot();
      // 枠を読めなかった (読み取りが投げた) ときは、空だとは言えない。印を立て、移す前に読み直す (runMove)。
      slotUnreadableRef.current = slot.kind === 'unreadable';
      if (slot.kind === 'intent') retained = { payload: null, intent: slot.intent, ambiguous: true };
    }
    if (retained) setRetained(retained);
    setStorageReady(true);
    if (retained && retained.payload === null) {
      void resolveAmbiguousRef
        .current(retained)
        .then((result) => {
          if (!active) return;
          setRestoredResult(result);
          setRestoredError(null);
        })
        .catch((error: unknown) => {
          if (!active) return;
          if (error instanceof Error && error.message === 'relay_unused') {
            // 期限切れで使われなかった枠は何も出さない (前の画面の操作の失敗を新しい操作に持ち越さない)。
            setRestoredError(null);
            return;
          }
          setRestoredError(error instanceof Error ? error : new RelayResponseUnknownError());
        });
    }
    return () => {
      active = false;
    };
    // setRetained は依存の無い useCallback (mount の間は同じ関数) なので、この effect は mount ごとに 1 回だけ動く。
  }, [setRetained]);

  // POST の前に公開 metadata を保存し、応答で保持と枠を決める。初回の送信と、IP 制限で保持した payload の再送で共有する。
  const send = useCallback(
    async (payload: Record<string, unknown>, intent: SalesMoveIntentMetadata): Promise<SalesMoveResult> => {
      // 何の波及を断つか: POST が届いた後に応答を失ってページを閉じても、開き直したときに同じ nonce を照会できる
      // (照会できないと新しい署名 = 二重の移動へ進めてしまう)。署名そのものは保存しない。
      saveSalesMoveIntent(intent);
      // saveSalesMoveIntent は書き込みの失敗を投げない (決済と共有の save・進行中の決済を止めないための隔離)。売上の移動は
      // 枠が無いまま送らない: 読み戻して同じ nonce が読めなければ、POST の前に止める (第 10 回レビュー G-1)。まだ何も送って
      // いないので、署名済みの payload は保持せずに捨てる (次は新しい署名から・送らない署名は期限で失効する)。
      const stored = loadSalesMoveIntent();
      if (!stored || !sameIntent(stored, intent)) {
        logger.info('sales_move.intent_not_stored', { chainId: intent.chainId });
        setRetained(null);
        throw new Error('intent_storage_unavailable');
      }
      try {
        const result = await postSalesMove(payload);
        let pendingRetained: RetainedMove | null = null;
        if (result.pending) {
          // broadcast 済み・未確定。保持を ambiguous にし (次は status 照会だけ)、枠も残す。
          pendingRetained = { payload, intent, ambiguous: true };
          setRetained(pendingRetained);
          if (result.txHash) recordReceipt(intent, result.txHash, 'pending');
        } else {
          // txHash 付きの成功 / revert は on-chain の確定結果。保持と枠を外す。
          setRetained(null);
          clearSavedIntent(intent);
          if (result.txHash) recordReceipt(intent, result.txHash, result.success ? 'confirmed' : 'failed');
        }
        setRecoveryState(null);
        // 202 pending は今までどおり throw せずに返す。そのうえで同じ画面でも status の照会を始める (開き直しを待たせない)。
        if (pendingRetained) followAmbiguous(pendingRetained);
        return result;
      } catch (error) {
        if (isRelayResponseUnknownError(error)) {
          // ambiguity は単調 latch。同じ nonce の status を照会して解く (再署名しない)。
          const ambiguous: RetainedMove = { payload, intent, ambiguous: true };
          setRetained(ambiguous);
          return resolveAmbiguous(ambiguous);
        }
        if (isRelayIpRateLimitedError(error)) {
          // IP limiter は relay 処理前の確定的拒否。署名済み payload は同じ mount の再送用に memory へ残し、未 broadcast の
          // 枠が開き直した後の操作を塞ぐ波及は断つ (再送の前に保存し直す)。
          setRetained({ payload, intent, ambiguous: false });
          clearSavedIntent(intent);
        } else {
          setRetained(null);
          clearSavedIntent(intent);
        }
        throw error;
      }
    },
    [followAmbiguous, recordReceipt, resolveAmbiguous, setRetained],
  );

  const runMove = useCallback(
    async ({ destination, amount }: SalesMoveParams, ticket: number, account: string | undefined): Promise<SalesMoveResult> => {
      // この試みがまだ有効か (unmount・新しい試みで無効になる)。入口と await の後ごとに確かめ、無効なら枠も POST も触らずに止める。
      const stillCurrent = () => mountedRef.current && attemptRef.current === ticket;
      // react-query が mutationFn を始めた時点で、もう画面を離れていた (待ち行列・offline で止まっていた) 試みは何もしない。
      // 保持した payload の再送 (IP 制限の後) もここで止まる (送るのはこの確認の直後で、間に await は無い)。
      if (!stillCurrent()) throw new Error('move_cancelled');
      // 未解決の保持がある間は、呼出側が誤って通常の入口を呼んでも新しい署名を出さない (同じ payload の再送か照会だけ)。
      const retained = retainedRef.current;
      if (retained) {
        if (retained.ambiguous || !retained.payload) return resolveAmbiguous(retained);
        return send(retained.payload, retained.intent);
      }
      // 開き直したときに枠を読めなかった端末 (第 10 回レビュー PR-03 Codex SHOULD)。読めないまま残っている未解決の枠を、新しい
      // 移動が上書きして署名・POST しないよう、押した時点で読み直す。まだ読めなければ止める。読めて未解決の枠があれば、上書き
      // せずにその枠の照会へ進む (開き直したときと同じ・新しい署名はしない)。空なら今までどおり進む。
      if (slotUnreadableRef.current) {
        const slot = readSalesMoveIntentSlot();
        if (slot.kind === 'unreadable') {
          logger.info('sales_move.storage_unavailable', { chainId: deployment.chainId });
          throw new Error('intent_storage_unavailable');
        }
        slotUnreadableRef.current = false;
        if (slot.kind === 'intent') {
          const adopted: RetainedMove = { payload: null, intent: slot.intent, ambiguous: true };
          setRetained(adopted);
          return resolveAmbiguous(adopted);
        }
      }

      if (!walletClient || !address || chainId === undefined) {
        throw new Error('wallet_not_connected');
      }
      assertSameWallet(account, address);
      if (chainId !== deployment.chainId || !isSalesMoveChain(chainId)) {
        throw new Error('unsupported_chain');
      }
      const forwarder = jpycForwarderFor(chainId);
      if (!forwarder) throw new Error('relay_not_configured');
      const from = address as Address;
      const fee = relayGasFeeValue(chainId);

      // 署名の前にウォレットにある JPYC を読み直す (画面に出した値は古いことがある)。足りない署名は出させない。
      if (!publicClient) throw new Error('balance_unavailable');
      let balance: bigint;
      try {
        balance = await publicClient.readContract({
          address: deployment.address,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [from],
        });
      } catch {
        // 読めないまま署名させない (足りない署名は server の検証で落ちるだけだが、確かめずに署名を求めない)。
        throw new Error('balance_unavailable');
      }
      if (!stillCurrent()) throw new Error('move_cancelled');
      if (amount + fee > balance) throw new Error('insufficient_balance');

      const validBefore = BigInt(Math.floor(Date.now() / 1000) + AUTHORIZATION_VALIDITY_WINDOW_SEC);
      const params: ForwarderSettleParams = {
        from,
        merchant: destination,
        merchantValue: amount,
        feeReceiver: env.feeReceiver as Address,
        feeValue: fee,
        validAfter: 0n,
        validBefore,
        intentSalt: randomAuthorizationNonce(),
      };
      const typed = buildReceiveWithAuthorizationTypedData(params, chainId, deployment.address, forwarder);
      const intent: SalesMoveIntentMetadata = {
        version: 1,
        chainId,
        from,
        merchant: destination,
        merchantValue: amount.toString(),
        feeValue: fee.toString(),
        nonce: typed.message.nonce,
        validBefore: validBefore.toString(),
        issuedAt: Date.now(),
      };

      // 枠を書けない端末では、署名を求める前に止める (無駄な署名をさせない・lib/paymentIntentStorage の canStoreSalesMoveIntent)。
      // 送ってよいかを決めるのは、署名の後に枠そのものを読み戻す send の確かめ。
      if (!canStoreSalesMoveIntent(intent)) {
        logger.info('sales_move.storage_unavailable', { chainId });
        throw new Error('intent_storage_unavailable');
      }

      // 署名の前後と取り消しを記録する (署名の中身・エラーの本文は記録しない)。catch は分類のためで必ず投げ直す。
      logger.info('sales_move.sign_requested', { chainId });
      let signature: Hex;
      try {
        signature = (await walletClient.signTypedData({
          account: from,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
        })) as Hex;
      } catch (err) {
        if (isUserRejection(err)) logger.info('sales_move.sign_rejected', { chainId });
        else logger.warn('sales_move.sign_failed', { chainId });
        throw err;
      }
      logger.info('sales_move.sign_completed', { chainId });
      if (!stillCurrent()) {
        // 署名を待つ間に画面を離れた (または新しい試みが始まった)。この署名は送らず、保存もしない (送らない署名は期限で失効する)。
        logger.info('sales_move.sign_abandoned', { chainId });
        throw new Error('move_cancelled');
      }

      // gasMode・feeKind・tipMessage は送らない (route は利用料を relay の gas floor に固定し、送られても読まない)。
      // feeReceiver も送らない (server 権威・nonce で一致を強制する)。
      const payload: Record<string, unknown> = {
        chainId,
        from,
        merchant: destination,
        merchantValue: amount.toString(),
        feeValue: fee.toString(),
        validAfter: '0',
        validBefore: validBefore.toString(),
        intentSalt: params.intentSalt,
        signature,
      };
      intent.issuedAt = Date.now();
      return send(payload, intent);
    },
    [address, chainId, deployment.address, deployment.chainId, publicClient, resolveAmbiguous, send, setRetained, walletClient],
  );

  // mutation の変数 = 押された内容と、入口で取った試みの番号、押したときの口座 (lib/paymentWalletChanged.ts)。mutation は入口 (claimEntry を通ったもの) だけが作る
  // (mutate / mutateAsync をそのまま外へ出さない)。
  const mutation = useMutation<SalesMoveResult, Error, { params: SalesMoveParams; ticket: number; account: string | undefined }>({
    mutationFn: async ({ params, ticket, account }) => {
      entryRef.current = 'running';
      try {
        return await runMove(params, ticket, account);
      } finally {
        entryRef.current = 'idle';
      }
    },
  });

  const mutationData = mutation.data;
  const mutationMutate = mutation.mutate;
  const mutationMutateAsync = mutation.mutateAsync;
  const mutationReset = mutation.reset;

  // 画面に返す結果 (同じ画面での照会の終端 → mutation の data → 開き直したときの照会の順)。
  const result = followedResult ?? mutationData ?? restoredResult ?? undefined;
  // resetAfterSuccess が見る値。画面に返す result と同じ式の値を render ごとに写す (labelsRef と同じ形)。別の state や ref から
  // 「成立した」を組み立て直さない (画面の表示と入口の条件を別々の式にしない)。写すのは render の時点なので、React が捨てた
  // render の値が残ることはありうる (commit された DOM と一致する保証ではない)。その場合も、試み中は下の entryRef が、未解決の
  // 保持がある間は runMove の保持の確認が、次の署名を止める。
  const resultRef = useRef(result);
  resultRef.current = result;

  // 入口の同期の部分: 試み中なら null (新しい mutation を作らない)。そうでなければ印を立てて試みの番号を返す。
  const claimEntry = useCallback((): number | null => {
    if (entryRef.current !== 'idle') return null;
    entryRef.current = 'claimed';
    attemptRef.current += 1;
    return attemptRef.current;
  }, []);

  const move = useCallback(
    (variables: SalesMoveParams) => {
      // 開き直した後の照会の前に押されたもの・成立した / 送信済みの後に押されたものは送らない (二重の移動を止める)。
      if (!storageReady) return;
      // 同じ画面での照会が終端に着いた後は、その結果で決める: 成立なら送らない。成立しなかった (保持と枠は外れた) なら、
      // mutation の data に残る pending では止めない (開き直して不成立が分かった後と同じく、次は新しい署名で構わない)。
      // 照会で「成立しなかった」になるのは期限切れ未使用の証明だけ (receipt の revert は応答不明のまま・resolveAmbiguous)。
      if (followedResult) {
        if (followedResult.success) return;
      } else if (
        mutationData?.success ||
        mutationData?.pending ||
        restoredResult?.success ||
        restoredResult?.pending
      ) {
        return;
      }
      // 二度押し: 前の押下の mutationFn が始まる前 (claimed) も、その途中 (running) も、新しい mutation を作らない。
      const ticket = claimEntry();
      if (ticket === null) return;
      setRestoredResult(null);
      setRestoredError(null);
      setFollowedResult(null);
      mutationMutate({ params: variables, ticket, account: address });
    },
    [address, claimEntry, followedResult, mutationData, mutationMutate, restoredResult, storageReady],
  );

  // 結果を待てる入口 (テストと、結果を await したい呼出側)。move と同じ同期の直列化を通す: 試み中なら mutation を作らずに
  // move_in_progress で断る (1 つ目の結果・送信済みの印を画面から消さない)。保持が残っている間 (送信済みかもしれない・
  // IP 制限の再送待ち) に呼んでも、新しい署名は出ない (mutationFn の保持の分岐が同じ payload の再送か照会だけにする)。
  // ただし move にある「成立・送信済みの結果の後は受け付けない」守り (storageReady と mutationData / restoredResult の確認) は
  // ここには無く、成立して保持が外れた後に呼ぶと新しい試み (新しい署名) になる。画面 (SalesMoveForm) は move だけを使う。
  const moveAsync = useCallback(
    (variables: SalesMoveParams): Promise<SalesMoveResult> => {
      const ticket = claimEntry();
      if (ticket === null) return Promise.reject(new Error('move_in_progress'));
      setRestoredResult(null);
      setRestoredError(null);
      setFollowedResult(null);
      return mutationMutateAsync({ params: variables, ticket, account: address });
    },
    [address, claimEntry, mutationMutateAsync],
  );

  // 前の結果 (revert・拒否) を消して入力からやり直す。保持がある間 (送信済みかもしれない・IP 制限の再送待ち) は消さない。
  const reset = useCallback(() => {
    if (retainedRef.current) return;
    mutationReset();
    setRestoredResult(null);
    setRestoredError(null);
    setFollowedResult(null);
  }, [mutationReset]);

  // 「もう一度移す」(第 10 回レビュー D-4): 成立が確定した表示から入力へ戻し、次の移動を始められるようにする。
  // 開けるのは、画面が「移しました」を描いているときだけ = 画面に返している result (resultRef) が success のとき。送信済み・
  // 確定待ち (202)・応答不明・照会中・開き直した枠が未解決の間は result が success にならないので、呼ばれても何もしない
  // (画面がボタンを出さないことだけに頼らない)。
  // 消すのは画面の結果だけ (mutation の data・照会の結果)。復旧の枠・保持・支払う側の控えには触らない: 成立した移動の枠と保持は、
  // 成立が分かった時点で send / resolveAmbiguous が外しているので、ここで消すものは残っていない (未解決の枠を消す道を作らない)。
  // その移動の署名済みの payload も成立の時点で残っていない (保持は外れている・枠は署名を持たない) ので、ここから前の署名が
  // 送られることは無く、次の移動は runMove が新しい intentSalt で新しい署名を求める。ここでは保持 (retainedRef) を見ない:
  // 成立の後に moveAsync で始めた別の試みの保持が残っていても、この関数は保持に触らず、次の署名は runMove の保持の確認が止める。
  const resetAfterSuccess = useCallback(() => {
    if (resultRef.current?.success !== true) return;
    // 試み中 (claimed / running) は何もしない。何の波及を断つか: mutationReset は observer を今の mutation から外すので、
    // 試みの途中に呼ばれると、その試みの結果 (成立・送信済み) が画面に出なくなり、お店が知らずにもう 1 回移す操作へ進める。
    // (成立の表示の後に moveAsync で始めた試みと同じ tick に呼ばれたとき。画面は move しか使わないので、画面からは来ない。)
    if (entryRef.current !== 'idle') return;
    mutationReset();
    setRestoredResult(null);
    setRestoredError(null);
    setFollowedResult(null);
  }, [mutationReset]);

  // 「もう一度確かめる」(第 10 回レビュー G-2): 照会を打ち切った後に、同じ nonce の status をもう一度読む。読み取りだけで、
  // 署名も POST もしない。送信済みかもしれない保持があるときだけ動く (IP 制限の再送待ち・保持なしでは何もしない)。照会が
  // 動いている間に押されても、同じ照会に付くだけで 2 本目は始めない (resolveAmbiguous)。
  const recheck = useCallback(() => {
    const retained = retainedRef.current;
    if (!retained || heldOf(retained) !== 'ambiguous') return;
    followAmbiguous(retained);
  }, [followAmbiguous]);

  return {
    moveAsync,
    move,
    reset,
    resetAfterSuccess,
    recheck,
    result,
    // 同じ画面での照会が終端に着いたら、その前の応答不明の error は出さない (結果が分かった)。
    error: followedResult ? null : visiblePaymentError(mutation.error) ?? restoredError,
    isPending: !storageReady || mutation.isPending || recoveryState === 'auto',
    isRestoring: !storageReady,
    /** 照会中 (送信済みかもしれない移動の status を読んでいる)。 */
    isRecovering: recoveryState === 'auto',
    held,
  };
}
