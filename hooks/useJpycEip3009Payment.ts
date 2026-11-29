'use client';

// JPYC ガスレス (EIP-3009) の client hook。顧客が EIP-712 署名 (eth_signTypedData_v4・委任不要・
// 任意の injected wallet で可) → /api/relay/jpyc が relayer 経由で submit + gas 負担 → {txHash}。
// 2 モード (server と同じ forwarderConfig で判定):
//   recover (forwarder 設定あり): receiveWithAuthorization(to=forwarder) に署名 → forwarder が
//     amount→店舗 + gas相当→feeReceiver に分割。gas 相当額を JPYC で回収 (立替+回収)。
//   free (forwarder なし): transferWithAuthorization(to=merchant) に署名 → OpenPay がガス負担。
// flag/relay 未構成時は呼び出し元が resolveJpycGaslessProvider で 7702 経路を選ぶ。詳細は
// memory:jpyc-eip3009 / gasless-legal-jp。
//
// 復旧の枠 (openpay:relay-intent:v1・公開 metadata だけ) を書けない端末では、束縛しない支払い (/pay・/tip・束縛しない
// /checkout) を送らない (第 10 回レビュー H-R): 署名の前に書けるかを確かめ、署名の後に枠そのものを書いて読み戻し、読めなければ
// POST しない (intent_storage_unavailable・送っていないので fallback-safe な error。ただしフォームは通常決済への切り替えを
// 案内しない: 通常決済も同じ保存に頼っていて同じ穴があるため・user 裁定 Q7-1)。枠が無いまま送ると、relay が receipt を待つ間に
// 読み直した・離れて戻った画面が未解決の支払いを知らず、新しい署名 (別の nonce) = 二重払いを許す。束縛した注文は自分の slot を
// 書いて読み戻し (lib/orderDelivery の saveOrderDeliveryVerified)、読めなければ送らない (order_binding_storage_unavailable・
// 初回の POST と IP 制限の後の再送の両方)。呼び出し側が skipIntentStorageCheck を渡したとき (埋め込みの
// チップ・user 裁定 Q7-2) は、枠を書けなくても今までどおり送る。枠は sessionStorage (タブごと) なので、タブを閉じて新しいタブで
// 開き直す経路はこの確かめでは塞がらない (従来からの限界)。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useAccount, usePublicClient, useWalletClient } from 'wagmi';
import type { Address, Hex } from 'viem';
import {
  AUTHORIZATION_VALIDITY_WINDOW_SEC,
  buildTransferWithAuthorizationTypedData,
  randomAuthorizationNonce,
} from '@/lib/jpycEip3009';
import type { ForwarderSettleParams } from '@/lib/relay/forwarderIntent';
import { jpycForwarderFor } from '@/lib/relay/forwarderConfig';
import { recoverFeeValue } from '@/lib/relay/recoverFee';
import {
  mobileOrderFeeValue,
  type MobileOrderFeeKind,
} from '@/lib/mobileOrderFee';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { isUserRejection } from '@/lib/walletErrors';
import type { GasMode } from '@/lib/fee';
import type { TokenDeployment } from '@/lib/tokens';
import {
  isRelayIpRateLimitedError,
  isRelayResponseUnknownError,
  RelayIpRateLimitedError,
  RelayResponseUnknownError,
} from '@/lib/relay/relayResponseError';
import type { CanonicalOrder } from '@/lib/orderBind';
import type { OrderDelivery } from '@/lib/orderDelivery';
import type { OrderDeliveryContext } from '@/lib/orderDeliveryContext';
import type { RelayIntentMetadata } from '@/lib/paymentIntentStorage';

export type JpycEip3009Params = {
  order?: CanonicalOrder; // Own-origin checkout snapshot only; never included in relay payload.
  merchant: Address;
  value: bigint; // 請求額 (bill amount)
  // relay POST にだけ載せる受取人向け非公開メッセージ。署名・復旧 intent・ログには含めない。
  tipMessage?: string;
  // recover モードで gas 相当額を顧客上乗せ(customer) / 店主吸収(merchant) のどちらにするか。
  gasMode?: GasMode;
  // モバイル注文システム利用料の種別 (present のとき feeValue は recoverFeeValue ではなく
  // mobileOrderFeeValue(value, feeKind) で算出する)。CheckoutForm が flag ON + モバイル注文の
  // ときだけ渡す。不在 = 従来の gas-recovery 料金 (/pay・/checkout・チップ)。
  feeKind?: MobileOrderFeeKind;
  // 注文リンクの支払いの指紋 (lib/checkoutIntentContext の orderLinkContextFingerprint)。束縛しない支払いの
  // 復旧 intent にだけ残し、署名・relay POST には載せない (第 9 回レビュー G-1)。
  orderLinkKey?: Hex;
  // 会計ごとの印 (bill key): お店の QR の URL の `bk` の文字列そのまま (/pay・/checkout だけが渡す・lib/url/billKey.ts)。
  // forwarder のある経路 (recover) で、注文の束縛が無く、形が正しいときだけ、乱数の代わりに intentSalt の元にする (下の
  // mutationFn の注記)。この文字列そのものは、署名・復旧 intent・relay POST・ログのどこにも載せない (POST に載るのは hash)。
  billKey?: string;
};
// success=false は「relay は成立したが tx が on-chain で revert」(B2 と同じ表示方針)。
// pending=true は「broadcast 済だが未確定」(receipt timeout / authorizationState 既使用)。
// 重要: pending は throw せず result で返す。throw だと form が standard へ fallback でき
// 二重支払いになる。txHash は pending (既使用) では null になりうる。
export type JpycEip3009Result = {
  txHash: Hex | null;
  success: boolean;
  pending?: boolean;
};

export type JpycRelayRecoveryState = 'auto' | 'exhausted' | null;

type RetainedRelayPayload = {
  // リロード復元時は署名を保持しないため payload=null。status は公開 intent metadata の nonce で照会する。
  payload: Record<string, unknown> | null;
  intent: RelayIntentMetadata;
  // false→true のみ許す単調 latch。on-chain success/revert が証明されたときだけ ref ごと破棄する。
  ambiguous: boolean;
  // A restored order belongs only to the checkout context that started its read-only recovery.
  isCurrent?: () => boolean;
  // 初回の POST の前に通常の復旧 slot (saveRelayIntent) へ保存した payload (束縛した注文は付けない)。
  // IP 制限で slot から外したあとの retry は、POST の前に同じ規則で保存し直す。
  savesRelayIntent?: true;
  // savesRelayIntent の payload に署名したときの請求額 (mutate の value)。intent の merchantValue は recover で利用料を
  // 引いた後の額なので、再送の前に今の引数と比べるために別に持つ (memory だけ・保存も POST もしない)。
  bill?: bigint;
  // 束縛した注文の payload の束縛 (第 10 回レビュー H-R): その注文の記録と、署名したときの checkout の文脈。IP 制限で保持した
  // payload の再送の前に毎回、文脈が今と同じかを見て、この記録を書いて読み戻せたときだけ送る。orderDeliveryRef の今の値には
  // 頼らない (文脈の読み直しの effect がそれを null に戻しても、保持した payload は残るため)。
  order?: OrderDelivery;
  orderContext?: OrderDeliveryContext;
};

// 束縛した注文の payload を保持したときの checkout の文脈と、今の文脈が同じか (再送の前・第 10 回レビュー H-R)。
// 別の注文へ移ったときに前の注文の状態を持ち越さないのは、主に /checkout の page の key (lib/checkoutFormKey.ts・注文が
// 変われば CheckoutForm ごと作り直す = 保持した payload も消える)。ここはこの hook が見える文脈 (お店・chain・token・
// webhook・注文番号・合計) が変わったときの防御で、品目などこの文脈に入らない違い (注文番号の無い 2 つのカートの中身) は
// 見分けられない。
function sameOrderContext(a: OrderDeliveryContext | undefined, b: OrderDeliveryContext | undefined): boolean {
  if (!a || !b) return a === b;
  return a.merchant.toLowerCase() === b.merchant.toLowerCase() && a.chainId === b.chainId &&
    a.tokenAddress.toLowerCase() === b.tokenAddress.toLowerCase() && a.webhook === b.webhook &&
    a.orderId === b.orderId && a.totalValue === b.totalValue;
}

type PaymentIntentStorage = typeof import('@/lib/paymentIntentStorage');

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

// tx hash は 0x + 64 桁の hex だけ。形の崩れた txHash の応答は成功・revert・pending の
// どれにもせず、末尾の RelayResponseUnknownError (曖昧 latch → nonce の status 照会) に落とす。
function isTxHash(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function retryAfterSeconds(res: Response, body: RelayResponse): number | null {
  const raw = body.retryAfter ?? res.headers.get('retry-after');
  if (raw === null || raw === undefined || raw === '') return null;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : null;
}

function variablesFromIntent(
  intent: RelayIntentMetadata,
): JpycEip3009Params {
  return {
    merchant: intent.merchant,
    // 復元後は current page の会計/表示へ帰属させず status 照会だけに使うため、
    // 許可リスト外の gasMode/feeKind を保存して bill を再構成しない。
    value: BigInt(intent.merchantValue),
  };
}

async function postRelayPayload(
  payload: Record<string, unknown>,
): Promise<JpycEip3009Result> {
  let res: Response;
  try {
    res = await fetch('/api/relay/jpyc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // POST が server に届いた後で応答だけ失われた可能性がある。通常エラーへ倒すと
    // standard fallback / 新署名が二重送金へ波及するため、専用の曖昧状態にする。
    throw new RelayResponseUnknownError();
  }

  let parsedBody: unknown;
  try {
    parsedBody = await res.json();
  } catch {
    // body 読取失敗も broadcast 前を証明できないため、再送可能な server error にしない。
    throw new RelayResponseUnknownError();
  }
  if (!isRelayResponse(parsedBody)) throw new RelayResponseUnknownError();
  const body = parsedBody;

  if (res.ok && body.ok === true && isTxHash(body.txHash)) {
    return { txHash: body.txHash, success: true };
  }
  // relay は成立したが tx が revert (残高変動等)。success:false で記録/表示 (B2 方針)。
  if (body.reverted === true && isTxHash(body.txHash)) {
    return { txHash: body.txHash, success: false };
  }
  // 202: broadcast 済だが未確定。throw せず pending を返す (form は standard へ fallback
  // してはならない = 二重支払い防止)。txHash は既使用ケースで null になりうる。
  if (
    res.status === 202 &&
    body.pending === true &&
    (body.txHash === undefined || body.txHash === null || isTxHash(body.txHash))
  ) {
    return { txHash: body.txHash ?? null, success: false, pending: true };
  }
  // 早期 IP limiter は冪等チェックより前に返る。同じ authorization の応答喪失後再送も
  // 429 になりうるため、通常の構造化 error より先に専用状態へ分類する。
  if (!res.ok && res.status === 429 && body.error === 'ip_rate_limited') {
    throw new RelayIpRateLimitedError(retryAfterSeconds(res, body));
  }
  // その他の non-2xx + 構造化 {error:string} は server が broadcast 前に確定させた従来の
  // fallback-safe error。2xx 不完全 envelope / 非構造化 non-2xx は未送信を証明できない。
  if (!res.ok && typeof body.error === 'string') throw new Error(body.error);
  throw new RelayResponseUnknownError();
}

export function useJpycEip3009Payment(
  deployment: TokenDeployment,
  {
    restoreOrderDelivery = false,
    orderContext,
    skipIntentStorageCheck = false,
  }: {
    restoreOrderDelivery?: boolean;
    orderContext?: OrderDeliveryContext;
    // 復旧の枠を書けるかの確かめ (第 10 回レビュー H-R・下の 3 か所) をしない。枠は今までどおり書くが、書けなくても止めずに
    // 送る。埋め込み (iframe) の中のチップだけが渡す (user 裁定 Q7-2: third-party の storage を拒むブラウザで埋め込みの
    // チップを使えなくする影響の方が大きい・受容台帳)。埋め込みかどうかは呼び出し側が決め、この hook は window を見ない。
    skipIntentStorageCheck?: boolean;
  } = {},
) {
  const { merchant: contextMerchant, chainId: contextChain, tokenAddress: contextToken, webhook: contextWebhook, orderId: contextOrderId, totalValue: contextTotalValue } = orderContext ?? {};
  const { data: walletClient } = useWalletClient();
  const { address, chainId } = useAccount();
  const publicClient = usePublicClient({ chainId: deployment.chainId });

  // mutation variables は金額等の入力値しか持たないため、署名済 payload と ambiguity latch を
  // 単一 ref で保持する。一度 ambiguous になった payload は on-chain success/revert が証明されるまで
  // 破棄せず、通常 mutate の再呼出でも同じ payload だけを POST して新署名を構造的に封鎖する。
  const retainedPayloadRef = useRef<RetainedRelayPayload | null>(null);
  // この mount の最後の試みで署名を求めた (同じ payload の再送なら、その payload の) authorization の from
  // (第 9 回レビュー A-4)。記録のために読ませるだけで、署名・POST・保存・エラー処理には使わない。呼び出し側は
  // await を挟んで mutate することがあり (CheckoutForm の admission と注文の束縛の読み込み)、その間にウォレットを
  // 切り替えると、クリックしたときの接続先と実際の送金元がずれる。履歴・控え・確認の署名のウォレットを実際の
  // 送金元にそろえるために出す。署名の前に止まった試み (未接続・保留中の注文) では undefined。
  const lastSignedFromRef = useRef<Address | undefined>(undefined);
  // この mount で、bill key の署名に使った有効期限 (lib/relay/billKeySalt の billKeyIntent が書き足す)。bill key の
  // intentSalt は毎回同じなので、同じ有効期限の署名し直しは同じ nonce になる。それを避けるために持つ (memory だけ)。
  const billKeyUsedRef = useRef(new Set<string>());
  const storageRef = useRef<PaymentIntentStorage | null>(null);
  const deliveryStorageRef = useRef<typeof import('@/lib/orderDelivery') | null>(null);
  const orderDeliveryRef = useRef<OrderDelivery | null>(null);
  const [orderDelivery, setOrderDelivery] = useState<OrderDelivery | null>(null);
  const [backgroundOrderDeliveries, setBackgroundOrderDeliveries] = useState<OrderDelivery[]>([]);
  const backgroundOrdersRef = useRef<OrderDelivery[]>([]);
  const backgroundLoadedAtRef = useRef(Date.now());
  const [orderDeliveryLoadError, setOrderDeliveryLoadError] = useState(false);
  const heldOrdersRef = useRef(new Set<OrderDelivery>());
  const [, updateOrderHold] = useState(0);
  const sameMerchantSigned = backgroundOrderDeliveries.filter((r) => r.state === 'signed' &&
    r.order.merchant.toLowerCase() === contextMerchant?.toLowerCase());
  const orderPaymentHold = sameMerchantSigned.some((r) => heldOrdersRef.current.has(r));
  const isOrderPaymentHeld = useCallback((merchant: Address) => backgroundOrdersRef.current.some((r) =>
    r.state === 'signed' && r.order.merchant.toLowerCase() === merchant.toLowerCase() &&
    heldOrdersRef.current.has(r)), []);
  const clearSavedRelayIntent = useCallback((intent: RelayIntentMetadata) => {
    const saved = storageRef.current?.loadRelayIntent();
    // A bound order's completion must not clear an unrelated ordinary payment's public intent.
    if (saved && saved.chainId === intent.chainId && saved.from.toLowerCase() === intent.from.toLowerCase() &&
      saved.nonce.toLowerCase() === intent.nonce.toLowerCase()) storageRef.current?.clearRelayIntent();
  }, []);
  const parkUnbroadcastOrder = useCallback((intent: RelayIntentMetadata) => {
    const record = orderDeliveryRef.current;
    const storage = deliveryStorageRef.current;
    if (record && storage?.sameOrderAuthorization(record, intent)) storage.abandonOrderDelivery(record);
  }, []);
  const finishOrderPayment = useCallback((intent: RelayIntentMetadata, result: JpycEip3009Result) => {
    const storage = deliveryStorageRef.current;
    const record = orderDeliveryRef.current;
    if (!storage || !record || !storage.sameOrderAuthorization(record, intent) || result.pending) return;
    if (result.success && result.txHash) {
      const resolved = storage.resolveOrderDelivery(record, result.txHash);
      orderDeliveryRef.current = resolved;
      setOrderDelivery(resolved);
      // A failed disk update must not hide the in-memory opening from notify; ack removes it.
      storage.saveOrderDelivery(resolved);
    } else if (storage.abandonOrderDelivery(record)) {
      orderDeliveryRef.current = null;
      setOrderDelivery(null);
    }
  }, []);
  const [storageReady, setStorageReady] = useState(false);
  const [restoredResult, setRestoredResult] =
    useState<JpycEip3009Result | null>(null);
  const [restoredError, setRestoredError] = useState<Error | null>(null);
  const [restoredVariables, setRestoredVariables] =
    useState<JpycEip3009Params | null>(null);
  const [restoredIntent, setRestoredIntent] =
    useState<RelayIntentMetadata | null>(null);
  const queuedMutationRef = useRef<JpycEip3009Params | null>(null);
  // 試み中の印 (同期)。包みの mutate と、storageReady の前に積んだ押下を流す効果が、react-query に渡す前に立てる (claimAttempt)。
  // その mutation が終わった (成功・失敗・throw のどれでも) ときに useMutation の onSettled で外す。
  // 何の波及を断つか: 同じ描画のうちの二度押し (main thread が詰まり、isPending を描いた再描画より前に 2 回押された) が 2 つ目の
  // mutation を作り、別の署名 (別の nonce) を求めて両方 POST すること (両方成立する = 二重払い)。呼出側のボタンを止める isPending は
  // react-query が知らせた後の再描画まで変わらないので、ref で同期に見る。
  const attemptInFlightRef = useRef(false);
  const [recoveryState, setRecoveryState] =
    useState<JpycRelayRecoveryState>(null);
  const mountedRef = useRef(true);
  const recoveryPromiseRef = useRef<{ retained: RetainedRelayPayload; promise: Promise<JpycEip3009Result> } | null>(null);
  const recoverySleepRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryWakeRef = useRef<(() => void) | null>(null);
  const recoveryFetchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const recoveryAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (recoverySleepRef.current !== null) {
        clearTimeout(recoverySleepRef.current);
      }
      recoveryWakeRef.current?.();
      recoveryWakeRef.current = null;
      if (recoveryFetchTimeoutRef.current !== null) {
        clearTimeout(recoveryFetchTimeoutRef.current);
      }
      recoveryAbortRef.current?.abort();
    };
  }, []);

  const setRecoveryStateIfMounted = useCallback(
    (state: JpycRelayRecoveryState) => {
      if (mountedRef.current) setRecoveryState(state);
    },
    [],
  );

  const resolveAmbiguousPayload = useCallback(
    (retained: RetainedRelayPayload): Promise<JpycEip3009Result> => {
      const existing = recoveryPromiseRef.current;
      if (existing?.retained === retained) return existing.promise;

      const run = (async (): Promise<JpycEip3009Result> => {
        setRecoveryStateIfMounted('auto');
        const { resolveRelayIntent } = await import(
          '@/lib/relay/relayIntentRecovery'
        );
        const outcome = await resolveRelayIntent({
          intent: retained.intent,
          isMounted: () => mountedRef.current && (retained.isCurrent?.() ?? true),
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
            if (recoveryFetchTimeoutRef.current === timer) {
              recoveryFetchTimeoutRef.current = null;
            }
            if (recoveryAbortRef.current === controller) {
              recoveryAbortRef.current = null;
            }
          },
          waitForReceipt:
            publicClient &&
            retained.intent.chainId === deployment.chainId
            ? async (hash, timeout) => {
                const receipt =
                  await publicClient.waitForTransactionReceipt({
                    hash,
                    confirmations: 1,
                    timeout,
                  });
                return { status: receipt.status };
              }
            : async (hash, timeout) => {
                const { waitForStoredRelayReceipt } = await import(
                  '@/lib/relay/relayStoredReceipt'
                );
                return waitForStoredRelayReceipt(
                  retained.intent.chainId,
                  hash,
                  timeout,
                );
              },
        });
        // A receipt can resolve after navigation; it must not clear or complete the new checkout.
        if (retained.isCurrent && !retained.isCurrent()) throw new RelayResponseUnknownError();
        if (outcome.kind === 'expired') {
          finishOrderPayment(retained.intent, { txHash: null, success: false });
          retainedPayloadRef.current = null;
          clearSavedRelayIntent(retained.intent);
          // 未使用・失効済み intent の復元分類が画面に残り、新規決済の完了処理を
          // 抑止し続ける波及を断つ。呼出側 catch の有無に依存せず latch と同時に解除する。
          setRestoredIntent(null);
          setRestoredVariables(null);
          setRecoveryStateIfMounted(null);
          throw new Error('relay_unused');
        }
        if (outcome.kind === 'settled') {
          finishOrderPayment(retained.intent, { txHash: outcome.txHash, success: outcome.success });
          retainedPayloadRef.current = null;
          clearSavedRelayIntent(retained.intent);
          setRecoveryStateIfMounted(null);
          void Promise.all([
            import('@/lib/history'),
            import('@/lib/payerReceipt'),
          ])
            .then(([history, payerReceipt]) => {
              // 元 pending record 自体の metadata を保ったまま終端状態だけを昇格し、
              // current page の商品文脈が reload 復元へ混入する波及を断つ。
              history.promotePendingHistoryByTxHash(
                outcome.txHash,
                outcome.success ? 'success' : 'reverted',
              );
              payerReceipt.promotePayerReceiptStatus(
                outcome.txHash,
                outcome.success ? 'confirmed' : 'failed',
              );
            })
            .catch(() => {
              // ローカル履歴 chunk/Storage 障害を on-chain 決済結果の復元へ波及させない。
            });
          return {
            txHash: outcome.txHash,
            success: outcome.success,
          };
        }

        setRecoveryStateIfMounted('exhausted');
        throw new RelayResponseUnknownError();
      })();

      recoveryPromiseRef.current = { retained, promise: run };
      void run
        .finally(() => {
          if (recoveryPromiseRef.current?.promise === run) {
            recoveryPromiseRef.current = null;
          }
        })
        .catch(() => undefined);
      return run;
    },
    [deployment.chainId, publicClient, setRecoveryStateIfMounted, finishOrderPayment, clearSavedRelayIntent],
  );

  useEffect(() => {
    let active = true;
    let restoredOrder: RetainedRelayPayload | null = null;
    const cancelBackground: (() => void)[] = [];
    if (restoreOrderDelivery) {
      // Reused CheckoutForm mounts must not carry a previous shop's restored completion forward.
      setStorageReady(false);
      setRestoredIntent(null);
      setRestoredResult(null);
      setRestoredError(null);
      setRestoredVariables(null);
      setRecoveryState(null);
    }
    // /pay・/tip の First Load JS 予算へ storage parser を載せないため mount 後に遅延取得する。
    void import('@/lib/paymentIntentStorage')
      .then(async (storage) => {
        let delivery: OrderDelivery | undefined;
        let previous: OrderDelivery[] = [];
        let saved = storage.loadRelayIntent();
        if (restoreOrderDelivery) try {
          const deliveryStorage = await import('@/lib/orderDelivery');
          if (!active) return;
          deliveryStorageRef.current = deliveryStorage;
          const loaded = deliveryStorage.loadOrderDeliveries();
          setOrderDeliveryLoadError(loaded.unavailable);
          const context = contextMerchant && contextChain && contextToken && contextTotalValue !== undefined
            ? { merchant: contextMerchant, chainId: contextChain, tokenAddress: contextToken, webhook: contextWebhook, orderId: contextOrderId, totalValue: contextTotalValue } : null;
          delivery = loaded.records.find((r) => context && deliveryStorage.matchesOrderDeliveryContext(r.order, context, window.location.origin, r.intent));
          // A legacy bound intent also lived in the global ordinary-payment slot. Its order slot
          // owns recovery now, so that public metadata must not bypass checkout-context matching.
          if (saved && loaded.records.some((r) => deliveryStorage.sameOrderAuthorization(r, saved!))) {
            storage.clearRelayIntent();
            saved = null;
          }
          previous = loaded.records.filter((r) => r !== delivery);
        } catch {
          // An unavailable order chunk must not fabricate a checkout association or opening.
          setOrderDeliveryLoadError(true);
        }
        if (!active) return;
        orderDeliveryRef.current = delivery ?? null;
        setOrderDelivery(delivery ?? null);
        backgroundLoadedAtRef.current = Date.now();
        backgroundOrdersRef.current = previous;
        heldOrdersRef.current = new Set(previous.filter((r) => r.state === 'signed'));
        setBackgroundOrderDeliveries(previous);
        storageRef.current = storage;
        const intent = delivery?.intent ?? saved;
        setStorageReady(true);
        if (previous.some((r) => r.state === 'signed')) {
          void import('@/lib/orderDeliveryRecovery').then(({ recoverOrderDelivery }) => {
            if (!active) return;
            for (const record of previous.filter((r) => r.state === 'signed')) {
              cancelBackground.push(recoverOrderDelivery(record, async (hash, timeout) => {
                if (publicClient && record.intent.chainId === deployment.chainId) {
                  const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout });
                  return { status: receipt.status };
                }
                const { waitForStoredRelayReceipt } = await import('@/lib/relay/relayStoredReceipt');
                return waitForStoredRelayReceipt(record.intent.chainId, hash, timeout);
              }, (outcome) => {
                if (!active) return;
                const deliveryStorage = deliveryStorageRef.current!;
                let resolved: OrderDelivery | null = null;
                if (outcome.kind === 'settled' && outcome.success) {
                  resolved = deliveryStorage.resolveOrderDelivery(record, outcome.txHash);
                  // Retain the in-memory opening for notify even if its disk update fails.
                  deliveryStorage.saveOrderDelivery(resolved);
                } else deliveryStorage.abandonOrderDelivery(record);
                heldOrdersRef.current.delete(record);
                // A background result only advances delivery; it cannot complete the current checkout.
                backgroundOrdersRef.current = backgroundOrdersRef.current.flatMap((r) => r === record ? resolved ? [resolved] : [] : [r]);
                setBackgroundOrderDeliveries(backgroundOrdersRef.current);
              }, { loadedAt: backgroundLoadedAtRef.current }));
            }
          }).catch(() => {
            // A failed chunk cannot read status. Keep the opening and the same-merchant hold (only a
            // chain result lifts it; a device-clock expiry would let a second signature double-pay —
            // #767 Codex re-review P1) and show staff advice. Other merchants are not held.
            if (!active) return;
            setOrderDeliveryLoadError(true);
          });
        }
        if (!intent) return;
        // 保存済み nonce の status 確認より前に届いた submit を、復元終了後の新規署名へ
        // 波及させない。未解決 intent を優先し、storage 読込中に積まれた操作は破棄する。
        queuedMutationRef.current = null;
        const retained: RetainedRelayPayload = {
          payload: null,
          intent,
          ambiguous: true,
          ...(delivery ? { isCurrent: () => active } : {}),
        };
        if (delivery) restoredOrder = retained;
        retainedPayloadRef.current = retained;
        setRestoredIntent(intent);
        setRestoredVariables(variablesFromIntent(intent));
        void resolveAmbiguousPayload(retained)
          .then((result) => {
            if (!active) return;
            setRestoredResult(result);
            setRestoredError(null);
          })
          .catch((error: unknown) => {
            if (!active) return;
            if (error instanceof Error && error.message === 'relay_unused') {
              setRestoredIntent(null);
              setRestoredVariables(null);
              setRestoredError(null);
              return;
            }
            setRestoredError(
              error instanceof Error ? error : new RelayResponseUnknownError(),
            );
          });
      })
      .catch(() => {
        if (!active) return;
        // chunk 読込障害で画面を「復元中」のまま止めない。保存不能時も現行の同一 mount latch は残る。
        // storageRef は null のままなので、束縛しない支払いは mutationFn が署名の前に止める (枠を書けない端末と同じ扱い・
        // intent_storage_unavailable)。束縛した注文は自分の slot (lib/orderDelivery) を書いて読み戻せたかで止めるので、ここでは
        // 止まらない。
        setStorageReady(true);
      });
    return () => {
      active = false;
      for (const cancel of cancelBackground) cancel();
      if (restoredOrder && retainedPayloadRef.current === restoredOrder) {
        // Cancel only this restored order's readers; its persisted opening stays for its own checkout.
        retainedPayloadRef.current = null;
        if (recoveryPromiseRef.current?.retained === restoredOrder) {
          if (recoverySleepRef.current !== null) clearTimeout(recoverySleepRef.current);
          recoveryWakeRef.current?.();
          recoveryAbortRef.current?.abort();
        }
      }
    };
  }, [deployment.chainId, publicClient, resolveAmbiguousPayload, restoreOrderDelivery, contextMerchant, contextChain, contextToken, contextWebhook, contextOrderId, contextTotalValue]);

  const mutation = useMutation<JpycEip3009Result, Error, JpycEip3009Params>({
    mutationFn: async ({
      merchant,
      value,
      gasMode = 'customer',
      feeKind,
      tipMessage,
      order,
      orderLinkKey,
      billKey,
    }) => {
      // 何の波及を断つか: 画面を離れた (unmount した) hook の試みが、離れた後に POST と復旧の枠 (openpay:relay-intent:v1)
      // の保存へ進むこと。react-query の mutation は (アプリで 1 つの) QueryClient の MutationCache に残るので、mutate と
      // 同じ tick に unmount した試みは unmount の後に mutationFn を始め、offline で止まった (networkMode 'online' の paused)
      // 試みは unmount の後でも online に戻ると再開する。開き直した画面 (新しい hook) で払い直して成立した後で、古い hook が保持した payload
      // (IP 制限の後の再送) を POST すると二重払いになり、枠も古い intent で上書きされる。ここで止めれば、下の再送の分岐も
      // 新しい署名の分岐も何もしない (再送の分岐はこの確認から POST の開始まで await を挟まない)。
      // 番号 (useSalesMove の ticket) でなく mountedRef で足りる: unmount した instance の ref は false のまま戻らず、
      // 試みを止めたいのはこの hook が画面から外れたときだけ (同じ mount の中の並行の試みはここでは扱わない)。React の
      // StrictMode の mount→unmount→mount は effect が同期で true に戻すので、その後に押された正当な 1 回目は止めない。
      if (!mountedRef.current) throw new Error('payment_cancelled');
      // 記録用の送金元は試みごとに決め直す (前の試みの from を、署名の前に止まった次の試みの記録へ持ち越さない)。
      lastSignedFromRef.current = undefined;
      // A new orderId must not bypass a still-live payment to the same merchant.
      if (!retainedPayloadRef.current && isOrderPaymentHeld(merchant)) throw new Error('order_payment_pending');
      // 署名待ち中に UI 入力が変わっても wire 値を drift させないため、mutation 開始時の
      // primitive を固定する。復旧 intent には入れず、同一 mount の retained payload だけが保持する。
      const tipMessageSnapshot =
        env.enableTipMessage && tipMessage?.trim()
          ? tipMessage
          : undefined;
      // 専用 retry だけでなく、呼出側が誤って通常 mutate を再度呼んでも、未解決 payload が
      // ある間は必ず同一 payload を再 POST して再署名を構造的に封鎖する。
      const retained = retainedPayloadRef.current;
      if (retained) {
        lastSignedFromRef.current = retained.intent.from;
        if (retained.ambiguous || !retained.payload) {
          return resolveAmbiguousPayload(retained);
        }
        // A retry whose signature never broadcast still needs its original opening persisted first.
        // 束縛した注文の payload の再送 (第 10 回レビュー H-R): 保持した payload と一緒に持つ束縛 (retained.order と署名したときの
        // 文脈) で毎回確かめ、確かめを通らない束縛した再送を 0 にする。今までは orderDeliveryRef に記録があるときだけ確かめて
        // いたので、文脈を読み直す effect がそれを null に戻す (A → B → A) と、記録なしで送れた (応答を待つ間に開き直すと、
        // 別の署名をもう 1 本送れる = 二重払い)。B の画面で押しても A の payload が送られた。/checkout は今は注文が変わると
        // page の key で作り直すので、保持した payload は別の注文の画面に残らない。ここの文脈の照合は、この hook が見える
        // 文脈の違いだけを止める防御 (品目だけの違いは見分けられない・sameOrderContext)。
        // 再送できる payload は IP 制限 (429) の経路だけが保持する (下の新しい署名の分岐)。429 は relay が署名の検証・body の
        // 処理より前に返す拒否 (app/api/relay/jpyc/route.ts の relay-admission) なので、この payload は送られていない。だから
        // 止めるときは保持を外す (次は新しい署名から・送らない署名は期限で失効する)。残すと hasActiveIntent が立ったままで、
        // 次の押下も同じ payload の再送 (= また止まる) になり、別の注文の画面では払えない。
        if (!retained.savesRelayIntent) {
          const bound = retained.order;
          if (!bound || !sameOrderContext(retained.orderContext, orderContext)) {
            retainedPayloadRef.current = null;
            throw new Error('order_binding_mismatch');
          }
          // 書いた slot を読み戻せなければ再送しない (初回の persistOrder と同じ saveOrderDeliveryVerified・読み戻せなかった
          // 記録はその関数が片づける)。
          if (!deliveryStorageRef.current?.saveOrderDeliveryVerified(bound)) {
            retainedPayloadRef.current = null;
            throw new Error('order_binding_storage_unavailable');
          }
          // 完了・失敗の処理 (finishOrderPayment・parkUnbroadcastOrder) がこの注文の記録に結び付くよう、今の値を戻す。
          orderDeliveryRef.current = bound;
          setOrderDelivery(bound);
        }
        // 束縛しない支払いの payload の再送: 署名したときの受取先・請求額・チェーンが、今の呼び出し (引数) とこの画面の
        // チェーン (deployment) と同じときだけ送る。
        // 何の波及を断つか: 保持した payload は署名したときの受取先・額・チェーンのまま送られるので、同じ hook が別の支払いの
        // 画面に使い回される (画面を作り直さずに URL の中身だけが変わる) か、呼び出し側が別の引数で mutate すると、画面に
        // 出している支払いと違う相手・額・チェーンへ送る。今の画面はどれも、保持がある間は再送の専用ボタン (retryRelay =
        // 署名したときと同じ引数) しか出さないので、正しい再送はここで止まらない。
        // 見分けられるのは引数とチェーンの違いだけ: retryRelay は保持した引数をそのまま渡すので、画面の受取先・額が
        // 変わったことはここからは見えない。それを断つのは画面の作り直しで、/checkout は注文が変わると作り直す
        // (lib/checkoutFormKey.ts)。/pay とチップには今は作り直しの key が無い (同じ画面のまま別の支払いへ移る導線が
        // 無い)。導線を足すときは key を付ける。
        // 止めるときは保持を外す (束縛した注文の不一致と同じ扱い・同じ文字列)。この payload は IP 制限 (relay の処理の前の
        // 拒否) しか受けていない = 送られていないので、次は新しい署名から (送らない署名は期限で失効する)。
        if (retained.savesRelayIntent && (retained.intent.merchant.toLowerCase() !== merchant.toLowerCase() ||
          retained.bill !== value || retained.intent.chainId !== deployment.chainId)) {
          retainedPayloadRef.current = null;
          throw new Error('order_binding_mismatch');
        }
        // 何の波及を断つか: IP 制限で intent を外したままの retry が broadcast し、応答が不明・pending の
        // まま reload すると memory の latch が消えて新しい署名 (新 nonce) で二重払いになる。初回の POST と
        // 同じく、POST の前に公開 metadata だけを保存し直す (IP 制限・確定応答でまた消える)。
        // 保存し直した枠が読み戻せなければ再送しない (第 10 回レビュー H-R・初回の POST の前と同じ確かめ)。この payload は
        // IP 制限 (relay の処理の前の拒否) しか受けていない = 送られていないので、保持を外す (次は新しい署名から・送らない署名は
        // 期限で失効する)。保持を残すと hasActiveIntent が立ったままになり、次の押下も同じ payload の再送 (= また止まる) に
        // なって、ほかの払い方 (通常決済など) へも進めない。
        // skipIntentStorageCheck (埋め込みのチップ) は、書き込みは同じで、読み戻せなくても今までどおり再送する。
        if (retained.savesRelayIntent && !storageRef.current?.saveRelayIntentVerified(retained.intent) && !skipIntentStorageCheck) {
          logger.info('payment.intent_storage_unavailable', { path: 'jpyc-relay', chainId: retained.intent.chainId, stage: 'retry' });
          retainedPayloadRef.current = null;
          throw new Error('intent_storage_unavailable');
        }
        try {
          const result = await postRelayPayload(retained.payload);
          finishOrderPayment(retained.intent, result);
          // txHash 付き success / reverted は on-chain の確定結果。非 ambiguous な D1 retry の
          // pending だけは broadcast 済みなので同一 mount でも intent latch を維持する。
          retainedPayloadRef.current = result.pending
            ? { ...retained, ambiguous: true }
            : null;
          if (!result.pending) {
            clearSavedRelayIntent(retained.intent);
          }
          setRecoveryState(null);
          return result;
        } catch (error) {
          if (retained.ambiguous || isRelayResponseUnknownError(error)) {
            // ambiguity は単調 latch。後続 400/429/再 unknown で解除すると、着金済みなのに
            // standard fallback / 新署名へ流れて二重払いになるため、同一 payload を保持し続ける。
            retainedPayloadRef.current = {
              payload: retained.payload,
              intent: retained.intent,
              ambiguous: true,
            };
            setRecoveryState('exhausted');
          } else if (isRelayIpRateLimitedError(error)) {
            parkUnbroadcastOrder(retained.intent);
            clearSavedRelayIntent(retained.intent);
          } else {
            retainedPayloadRef.current = null;
            clearSavedRelayIntent(retained.intent);
            finishOrderPayment(retained.intent, { txHash: null, success: false });
          }
          throw error;
        }
      }

      // 復元済み revert/失効後の新規署名を古い intent の復元結果として扱い続け、
      // 現在ページの完了処理が誤って抑止される波及を断つ。
      setRestoredIntent(null);
      if (!walletClient || !address || chainId === undefined) {
        throw new Error('wallet_not_connected');
      }
      const from = address as Address;
      lastSignedFromRef.current = from;
      const nowSec = Math.floor(Date.now() / 1000);
      // 代入し直すのは、下の bill key の分岐 (同じ bill key の署名し直し) だけ。
      let validBefore = BigInt(nowSec + AUTHORIZATION_VALIDITY_WINDOW_SEC);
      const forwarder = jpycForwarderFor(chainId);

      const bindModule = order ? await import('@/lib/orderBind') : null;
      // Canonical order and secret are frozen before wallet waits. Reject a mismatched caller
      // context instead of signing an authorization that cannot open its saved order.
      const canonical = order && bindModule ? bindModule.canonicalOrder(order) : null;
      if (canonical && (canonical.chainId !== chainId ||
        canonical.tokenAddress.toLowerCase() !== deployment.address.toLowerCase() ||
        canonical.merchant.toLowerCase() !== merchant.toLowerCase())) throw new Error('order_binding_mismatch');
      // ウォレットのチェーンが、この画面の支払いのチェーン (deployment) と違うときは、署名を求める前に止める。
      // 何の波及を断つか: 下の forwarder・typed data・payload は、ウォレットのチェーン (chainId) と deployment の token の
      // address で組む。JPYC は複数のチェーンで同じ address なので、チェーンが違っても署名は通り、relay は payload の
      // chainId (= ウォレットのチェーン) で送る = 画面に出しているチェーンと別のチェーンで払う。今の画面はどれも wrongChain で
      // ボタンを止めているので、ここに届くのは、画面の側のその確かめを通らない呼び出しだけ (hook は画面の確かめに頼らない)。
      // まだ何も署名も送信もしていないので、relay が対応しないチェーンを断るときと同じ文字列で止める (売上の移動の hook の
      // 同じ確かめとも同じ・画面は汎用の文を出す・送っていないので fallback-safe)。
      // 保持した payload の再送・復元した支払いの照会は上で分かれていて、ここを通らない (署名したときのチェーンで続ける)。
      // 束縛した注文の不一致は、今までどおり上の order_binding_mismatch が先。
      if (chainId !== deployment.chainId) throw new Error('unsupported_chain');
      const bind = canonical ? { v: 1 as const, secret: randomAuthorizationNonce(), validAfter: '0', validBefore: validBefore.toString() } : null;
      const boundSalt = bind && canonical && bindModule
        ? bindModule.orderBindSalt(bindModule.orderDigest(canonical), bind.secret) : null;
      // 保存した記録を返す (IP 制限で payload を保持するとき、その束縛として一緒に持つ)。束縛しない支払いは null。
      const persistOrder = async (intent: RelayIntentMetadata): Promise<OrderDelivery | null> => {
        if (!canonical || !bind) return null;
        const storage = deliveryStorageRef.current ?? await import('@/lib/orderDelivery');
        deliveryStorageRef.current = storage;
        const record: OrderDelivery = { version: 1, order: canonical, bind, intent, forwarder,
          ...(forwarder ? { feeReceiver: env.feeReceiver as Address } : {}), state: 'signed' };
        // 書いて読み戻せたときだけ送る (第 10 回レビュー H-R・書き込みを黙って捨てる storage でも slot なしで送らない)。
        if (!storage.saveOrderDeliveryVerified(record)) throw new Error('order_binding_storage_unavailable');
        orderDeliveryRef.current = record;
        setOrderDelivery(record);
        return record;
      };
      // 束縛しない支払いは、復旧の枠を書けない端末では署名を求める前に止める (第 10 回レビュー H-R・無駄な署名をさせない・
      // lib/paymentIntentStorage の canStoreRelayIntent)。storageRef が null (storage の chunk を読めなかった) のときも
      // 枠を書けないので同じく止める。送ってよいかを決めるのは、署名の後に枠そのものを書いて読み戻す下の確かめ。
      // 束縛した注文は枠を使わず、署名の後の persistOrder (自分の slot を書いて読み戻す saveOrderDeliveryVerified・読み戻せ
      // なければ order_binding_storage_unavailable) で止まるので、ここでは見ない (署名の前の確かめは無い)。
      // 画面を離れた (unmount した) 試みは、直後の signWithLogging が payment_cancelled で止める。離れた後に storage へ
      // 触れない・止める理由を変えないよう、ここでは確かめない。skipIntentStorageCheck (埋め込みのチップ) も確かめない。
      const assertRelayIntentStorable = (candidate: RelayIntentMetadata) => {
        if (bind || skipIntentStorageCheck || !mountedRef.current || storageRef.current?.canStoreRelayIntent(candidate)) return;
        logger.info('payment.intent_storage_unavailable', { path: 'jpyc-relay', chainId, stage: 'probe' });
        throw new Error('intent_storage_unavailable');
      };
      // 「署名安心 UX」(plans/sign-reassurance-ux.md §5) の計測: 署名要求の前後と拒否/失敗
      // をログ化し、拒否率ファネル (Sentry) を取れるようにする。free/recover の 2 経路で
      // signTypedData を呼ぶため共通化する (署名内容は各 typed を渡すだけで不変)。catch は
      // 分類のための必要な制御フローで、必ず rethrow する (挙動不変・防御的握り潰しではない)。
      const signWithLogging = async (typed: Parameters<
        NonNullable<typeof walletClient>['signTypedData']
      >[0]): Promise<Hex> => {
        // 何の波及を断つか: 注文の束縛・recover の部品の読み込み (上の await import) を待つ間に画面を離れた試みが、離れた
        // 後でウォレットに署名を求めること (署名しても下の確認で送らないので、求めない)。
        if (!mountedRef.current) throw new Error('payment_cancelled');
        logger.info('payment.sign_requested', {
          path: 'jpyc-relay',
          chainId,
          mode: forwarder ? 'recover' : 'free',
        });
        try {
          const signature = (await walletClient.signTypedData(typed)) as Hex;
          logger.info('payment.sign_completed', { path: 'jpyc-relay', chainId });
          return signature;
        } catch (err) {
          if (isUserRejection(err)) {
            logger.info('payment.sign_rejected', {
              path: 'jpyc-relay',
              chainId,
              mode: forwarder ? 'recover' : 'free',
            });
          } else {
            logger.warn('payment.sign_failed', {
              path: 'jpyc-relay',
              chainId,
              mode: forwarder ? 'recover' : 'free',
              error: err,
            });
          }
          throw err;
        }
      };

      let payload: Record<string, unknown>;
      let intent: RelayIntentMetadata;
      if (forwarder) {
        // recover: per-tx 手数料を JPYC 回収。決済 (merchant) は店舗が受取から吸収、
        // チップ (customer) はチッパーが上乗せ。料金スケジュールは gasMode で選択される:
        // merchant = max(ガスフロア, billAmount × bps/10000)・customer = フロアのみ (bps 無視)。
        // bps=0 (既定) ではいずれもフロア (= 固定 2 JPYC) になり従来挙動と一致。server も同じ
        // payload gasMode で同式再計算し一致を強制する (nonce にコミットされるため client/server
        // がずれると署名検証が失敗する)。
        // モバイル注文システム利用料 (feeKind present) は経路非依存の一律 % (mobileOrderFeeValue)。
        // それ以外 (/pay・/checkout・チップ) は従来の gas-recovery (recoverFeeValue)。server も
        // 同じ feeKind 有無で同式再計算し feeValue 一致を強制する (nonce にコミットされるため
        // client/server が決定論的に一致する必要がある → KV/handle 非依存の純関数で算出)。
        const feeValue = feeKind
          ? mobileOrderFeeValue(value, feeKind)
          : recoverFeeValue(value, gasMode, chainId);
        const merchantValue = gasMode === 'merchant' ? value - feeValue : value;
        if (merchantValue <= 0n) throw new Error('amount_too_small');
        // 会計ごとの印 (bill key): 呼び出し側が URL の `bk` を渡し、注文の束縛が無いときだけ入る分岐。形が正しければ、乱数の
        // 代わりに bill key から作った intentSalt を使う (お店の端末が Settled の nonce を計算し直して「この会計の入金」と
        // 確かめるための印・lib/relay/billKeySalt.ts)。形の検査と hash は遅延 chunk に置く (First Load JS に載せない)。
        // - bill key を渡さない支払い (チップ・古い QR) はこの分岐に入らず、await も import も増えない (下の乱数の式と
        //   lazy import の位置は今までどおり)。形の違う bill key は null が返り、乱数で払う (支払いは止めない)。
        // - 束縛した注文は束縛の salt を使う (bill key を使うと server の束縛の検証が落ちて注文が届かない。束縛の有効期限
        //   (bind.validBefore) もここで動かさない)。
        // - forwarder の無い経路 (下の else) は bill key を見ない (salt が EIP-3009 の nonce そのもので有効期限が混ざらず、
        //   同じ bill key の 2 回目が、払っていないのに 1 回目の結果になる)。
        // - 同じ bill key の署名し直しは、有効期限を重ならない値にずらして別の nonce にする (billKeyIntent の注記)。
        // 何の波及を断つか (catch): bill key はお店の側の照合のための付帯で、支払いが本体。遅延 chunk を読めないとき
        // (回線・deploy の切り替わり) に支払いを止めず、bill key を無いものとして乱数で払う (その入金は、bill key の無い
        // 支払いと同じく、お店の端末の照合に一致しないだけ)。
        let billSalt: Hex | null = null;
        if (billKey && !boundSalt) {
          try {
            const bill = (await import('@/lib/relay/billKeySalt')).billKeyIntent(billKey, validBefore, billKeyUsedRef.current);
            if (bill) {
              billSalt = bill.intentSalt;
              validBefore = bill.validBefore;
            }
          } catch {
            // 上の注記のとおり、乱数で払う。
          }
        }
        const params: ForwarderSettleParams = {
          from,
          merchant,
          merchantValue,
          feeReceiver: env.feeReceiver as Address,
          feeValue,
          validAfter: 0n,
          validBefore,
          intentSalt: boundSalt ?? billSalt ?? randomAuthorizationNonce(),
        };
        // recover 専用の intent 構築は lazy import (initial /pay バンドルに encodeAbiParameters
        // 等を載せない・予算節約)。recover 決済が実行された時のみ chunk を読み込む。
        const {
          buildForwarderNonce,
          buildReceiveWithAuthorizationTypedData,
        } = await import('@/lib/relay/forwarderIntent');
        const typed = buildReceiveWithAuthorizationTypedData(
          params,
          chainId,
          deployment.address,
          forwarder,
        );
        intent = {
          chainId,
          from,
          merchant,
          merchantValue: merchantValue.toString(),
          feeValue: feeValue.toString(),
          nonce: buildForwarderNonce(params, chainId, forwarder),
          validBefore: validBefore.toString(),
          routeKind: 'recover',
          issuedAt: Date.now(),
        };
        assertRelayIntentStorable(intent);
        const signature = await signWithLogging({
          account: address,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
        });
        payload = {
          chainId,
          from,
          merchant,
          merchantValue: merchantValue.toString(),
          feeValue: feeValue.toString(),
          // gasMode は server が billAmount を (merchantValue, feeValue) から再構成し
          // expectedFee を求めるための検証ヒント (署名対象ではない)。(merchantValue, feeValue) と
          // 食い違う gasMode は fee_value_mismatch で弾かれるが、矛盾なく組んだ customer は通る
          // (= チップの料金表で 1% を払わない。2026-06-12 に受容・app/api/relay/jpyc/route.ts 参照)。
          gasMode,
          // feeKind present のとき server は recoverFeeValue ではなく mobileOrderFeeValue で
          // expectedFee を再計算する (定数表から → client 申告の率は信用しない)。署名対象では
          // ないが、誤りは expectedFee 不一致で安全に弾かれる。
          ...(feeKind ? { feeKind } : {}),
          validAfter: '0',
          validBefore: validBefore.toString(),
          intentSalt: params.intentSalt,
          signature,
          ...(tipMessageSnapshot
            ? { tipMessage: tipMessageSnapshot }
            : {}),
        };
      } else {
        // free: 直接 transferWithAuthorization。OpenPay がガス負担 (回収しない)。
        // ⚠️ モバイル注文システム利用料 (feeKind) は free 経路では分割できない (単一 transfer・fee 機構
        // 無し)。ここで素通りさせると「ガスレスなら手数料無料」の穴になる (経路非依存に反する) ため、
        // feeKind があるのに forwarder 未設定の chain では明示的に失敗させ、呼出側 (CheckoutForm) が
        // standard 経路 (2-tx で手数料を分割可能) へ fallback できるようにする。本番のモバイル注文
        // 対象 chain は全て forwarder 設定済なので、これは構成漏れ chain 専用のセーフティネット。
        if (feeKind) throw new Error('mobile_fee_requires_recover');
        const auth = {
          from,
          to: merchant,
          value,
          validAfter: 0n,
          validBefore,
          nonce: boundSalt ?? randomAuthorizationNonce(),
        };
        const typed = buildTransferWithAuthorizationTypedData(
          auth,
          chainId,
          deployment.address,
        );
        intent = {
          chainId,
          from,
          merchant,
          merchantValue: value.toString(),
          feeValue: '0',
          nonce: auth.nonce,
          validBefore: validBefore.toString(),
          routeKind: 'free',
          issuedAt: Date.now(),
        };
        assertRelayIntentStorable(intent);
        const signature = await signWithLogging({
          account: address,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
        });
        payload = {
          chainId,
          from,
          to: merchant,
          value: value.toString(),
          validAfter: '0',
          validBefore: validBefore.toString(),
          nonce: auth.nonce,
          signature,
          ...(tipMessageSnapshot
            ? { tipMessage: tipMessageSnapshot }
            : {}),
        };
      }

      // Only a resolved signature can leave a restorable order. Storage failure discards it
      // before POST, so navigation during a wallet prompt cannot block a subsequent checkout.
      // 通常の支払い (/pay・/tip・束縛しない /checkout) も同じ: 署名を待つ間に画面を離れた試みは、署名が返っても POST も
      // 枠の保存もしない。何の波及を断つか: 離れて開き直した画面 (新しい hook) で払い直して成立した後で、古い署名の画面でも
      // 承認すると、古い hook がその payload を POST して二重払いになる (nonce が別なので両方成立する)。枠も古い intent で
      // 上書きされる。送らない署名は期限 (validBefore) で失効する。通常の支払いはこの確認から saveRelayIntent・
      // postRelayPayload の開始まで await を挟まない (束縛した注文だけは従来どおり persistOrder の保存と読み戻しを挟む)。
      if (!mountedRef.current) {
        logger.info('payment.sign_abandoned', { path: 'jpyc-relay', chainId });
        throw new Error('payment_cancelled');
      }
      const boundRecord = bind ? await persistOrder(intent) : null;

      // Keep the existing post-signing timestamp for ordinary /pay and /tip intents.
      if (!bind) intent.issuedAt = Date.now();
      // 読み直した後の完了を同じ注文リンクにだけ結び付ける指紋 (公開 metadata・payload は組み終えているので POST には載らない)。
      // 束縛した注文は自分の slot と注文の中身で照合するので付けない。
      if (!bind && orderLinkKey) intent.orderLinkKey = orderLinkKey;

      // 署名そのものは保存せず、POST 応答喪失後も read-only status を引ける公開メタデータだけを残す。
      // Bound payments recover from their own authorization slot, never the global /pay intent.
      // 書いた枠が読み戻せなければ POST しない (第 10 回レビュー H-R)。saveRelayIntent は書き込みの失敗を投げないので、
      // 読み戻して同じ authorization (chainId・from・nonce) の枠が残っているときだけ送る。何の波及を断つか: 枠が無いまま
      // 送り、relay が receipt を待つ間に読み直した・離れて戻った画面が、新しい署名 (別の nonce) で二重に払うこと。
      // まだ何も送っていないので、署名済みの payload は保持せずに捨てる (次は新しい署名から・送らない署名は期限で失効する)。
      // storageRef が null (storage の chunk を読めなかった) のときも枠は無いので送らない。
      // skipIntentStorageCheck (埋め込みのチップ) は、書き込みは同じで、読み戻せなくても今までどおり送る。
      if (!bind && !storageRef.current?.saveRelayIntentVerified(intent) && !skipIntentStorageCheck) {
        logger.info('payment.intent_storage_unavailable', { path: 'jpyc-relay', chainId, stage: 'save' });
        throw new Error('intent_storage_unavailable');
      }
      try {
        const result = await postRelayPayload(payload);
        finishOrderPayment(intent, result);
        if (result.pending) {
          retainedPayloadRef.current = { payload, intent, ambiguous: true };
        } else {
          clearSavedRelayIntent(intent);
        }
        return result;
      } catch (error) {
        if (isRelayResponseUnknownError(error)) {
          const retained = { payload, intent, ambiguous: true };
          retainedPayloadRef.current = retained;
          return resolveAmbiguousPayload(retained);
        } else if (isRelayIpRateLimitedError(error)) {
          // 束縛した注文は、保存した記録と署名したときの checkout の文脈 (この mutate の時点の orderContext) を束縛として持つ
          // (再送の前の確かめ・第 10 回レビュー H-R)。
          retainedPayloadRef.current = { payload, intent, ambiguous: false, ...(boundRecord ? { order: boundRecord, orderContext } : { savesRelayIntent: true as const, bill: value }) };
          parkUnbroadcastOrder(intent);
          // IP limiter は relay 処理前の確定的拒否。署名 payload は同一 mount の retry 用に
          // memory へ残すが、未 broadcast intent が reload 後の支払いを塞ぐ波及は断つ。
          clearSavedRelayIntent(intent);
        } else {
          retainedPayloadRef.current = null;
          clearSavedRelayIntent(intent);
          finishOrderPayment(intent, { txHash: null, success: false });
        }
        throw error;
      }
    },
    // 試み中の印を外す。mutationFn の本体を try/finally で包み直さず onSettled にしたのは、差分が小さいうえ、mutationFn が
    // 始まらずに終わった mutation でも外れるため。react-query は成功でも失敗 (mutationFn の throw・入口の payment_cancelled を
    // 含む) でもこれを呼ぶ (@tanstack/query-core 5.100 の Mutation.execute は、失敗の側の callback を 1 つずつ try で包んで呼ぶ)。
    onSettled: () => {
      attemptInFlightRef.current = false;
    },
  });

  const mutationIsPending = mutation.isPending;
  const mutationData = mutation.data;
  const mutationVariables = mutation.variables ?? restoredVariables ?? undefined;
  const mutationMutate = mutation.mutate;

  // 試み中なら false (新しい mutation を作らない)。そうでなければ印を立てて true。true のときは同期のまま mutationMutate を呼ぶ
  // (印を立てて mutation を作らない筋を作らない = 印が外れないまま残らない)。
  const claimAttempt = useCallback((): boolean => {
    if (attemptInFlightRef.current) return false;
    attemptInFlightRef.current = true;
    return true;
  }, []);

  const mutate = useCallback(
    (variables: JpycEip3009Params) => {
      if (!storageReady) {
        queuedMutationRef.current = variables;
        return;
      }
      if (isOrderPaymentHeld(variables.merchant)) return;
      if (
        mutationData?.success ||
        mutationData?.pending ||
        restoredResult?.success ||
        restoredResult?.pending
      ) {
        return;
      }
      // 二度押し: 前の押下の mutation が mutationFn を始める前も、その途中も、新しい mutation を作らない (断った押下は状態も
      // 変えない = react-query の observer が見る 1 つ目の mutation と、その結果を画面から外さない)。
      if (!claimAttempt()) return;
      setRestoredResult(null);
      setRestoredError(null);
      setRestoredVariables(null);
      mutationMutate(variables);
    },
    [claimAttempt, mutationData, mutationMutate, restoredResult, storageReady, isOrderPaymentHeld],
  );

  useEffect(() => {
    if (
      !storageReady ||
      retainedPayloadRef.current ||
      restoredResult ||
      mutationIsPending
    ) {
      return;
    }
    const queued = queuedMutationRef.current;
    if (!queued) return;
    queuedMutationRef.current = null;
    // Discard a queued click blocked by an earlier payment; resolving it must not auto-pay the new cart.
    if (isOrderPaymentHeld(queued.merchant)) return;
    // 流す瞬間に重なった押下 (先に印を立てた試み) があれば、積んだ押下は流さずに捨てる。何の波及を断つか: 同じ瞬間の 2 つの
    // 押下が 2 つの署名・2 本の POST になること。積んだまま残すと、その試みが終わった後で古い押下が自動で払う。
    if (!claimAttempt()) return;
    mutationMutate(queued);
  }, [claimAttempt, mutationIsPending, mutationMutate, restoredResult, storageReady, isOrderPaymentHeld]);

  const retryRelay = useCallback(() => {
    if (
      !retainedPayloadRef.current?.payload ||
      retainedPayloadRef.current.ambiguous ||
      !mutationVariables ||
      mutationIsPending
    ) {
      return;
    }
    mutate(mutationVariables);
  }, [mutate, mutationIsPending, mutationVariables]);

  const retrySamePayload = useCallback(() => {
    const retained = retainedPayloadRef.current;
    if (!retained?.ambiguous || mutationIsPending) return;
    if (retained.payload && mutationVariables) {
      mutate(mutationVariables);
      return;
    }
    void resolveAmbiguousPayload(retained)
      .then((result) => {
        if (!mountedRef.current || (retained.isCurrent && !retained.isCurrent())) return;
        setRestoredResult(result);
        setRestoredError(null);
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || (retained.isCurrent && !retained.isCurrent())) return;
        if (error instanceof Error && error.message === 'relay_unused') {
          // 未使用・失効済み intent の表示分類が残り、新規決済の完了処理を抑止する波及を断つ。
          setRestoredIntent(null);
          setRestoredVariables(null);
          setRestoredError(null);
          return;
        }
        setRestoredError(
          error instanceof Error ? error : new RelayResponseUnknownError(),
        );
      });
  }, [
    mutate,
    mutationIsPending,
    mutationVariables,
    resolveAmbiguousPayload,
  ]);

  const data = mutation.data ?? restoredResult ?? undefined;
  const error = mutation.error ?? restoredError;
  const isPending =
    !storageReady || mutation.isPending || recoveryState === 'auto';
  const isSuccess = mutation.isSuccess || restoredResult !== null;
  const isError = mutation.isError || restoredError !== null;

  return {
    // raw の mutateAsync もここから出ている (呼ぶ所は無い)。試み中の印 (claimAttempt) を通らないので、支払いの入口には使わない
    // (二度押しを止めるのは包みの mutate だけ)。
    ...mutation,
    mutate,
    data,
    error,
    variables: mutationVariables,
    // 記録用 (履歴・控え・確認の署名のウォレット)。署名・送信の判断には使わない (lastSignedFromRef の注記)。
    lastSignedFrom: lastSignedFromRef.current,
    isPending,
    isSuccess,
    isError,
    recoveryState,
    retryRelay,
    retrySamePayload,
    hasStoredIntent: retainedPayloadRef.current?.payload === null,
    isRestoring: !storageReady,
    hasActiveIntent: retainedPayloadRef.current !== null,
    restoredIntent,
    orderDelivery,
    backgroundOrderDeliveries,
    orderPaymentHold,
    previousPaymentPending: backgroundOrderDeliveries.some((r) => r.state === 'signed'),
    previousPaymentSameMerchant: sameMerchantSigned.length > 0,
    orderDeliveryLoadError,
  };
}
