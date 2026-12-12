'use client';

// Creator Store hosted 商品専用の buyer hook。recover/relay hook とは署名 wire・retry 契約を共有しない。
//
// flow:
//   prepare()  = 選択 rail と payer を付けて v1 402 を取得し、rail 専用 normalizer で card/intent を検証
//   purchase() = 最終確認 UI の確定操作後に初めて EIP-3009 typed-data を署名し、X-PAYMENT 付き GET
//   retry()    = 保持済みの同一 X-PAYMENT header で同じ GET を再送するだけ（再署名しない）
//   202/通信断 = intentSalt の status を自動 polling。settled 後も own content API の 200 read-back まで
//                「購入完了」にしない
//   409 settled = 再送への「確定済み・本文は返さない」応答。決済の確定として扱い、own content API へ進む
//   90 秒経過   = indeterminate-exhausted。その後も上限つきの低頻度で status を確かめ、確定したら進む

import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { env } from '@/lib/env';
import { isLicensePurchaseError, LICENSE_PURCHASE_ERRORS, type LicensePurchaseErrorCode, type SellerRole } from '@/lib/licenseUi';
import { getAddress, type Address, type Hex } from 'viem';
import { useAccount, useWalletClient } from 'wagmi';
import {
  buildHostedPurchaseTypedData,
  createHostedPurchaseAuthorization,
  encodeHostedPaymentHeader,
  hostedPaymentPayload,
  HostedPurchaseWireError,
  normalizeHostedPaymentRequired,
  type HostedPurchaseQuote,
} from '@/lib/x402/hostedPurchaseWire';
import {
  buildHostedUsdcPurchaseTypedData,
  createHostedUsdcAuthorization,
  encodeHostedUsdcPaymentHeader,
  hostedUsdcPaymentSnapshotMatchesQuote,
  HostedUsdcPurchaseWireError,
  normalizeHostedUsdcPaymentRequired,
  type HostedUsdcPurchaseQuote,
} from '@/lib/x402/hostedUsdcPurchaseWire';
import {
  accessStatusForPhase,
  contentReadBackFrom,
  isRecord,
  paymentStatusForPhase,
  purchaseStatusFrom,
  responseJson,
  type HostedProvidedEnded,
  type HostedPurchasedContent,
  type HostedStorePurchasePhase,
  type PurchaseStatusResponse,
} from '@/lib/x402/hostedPurchasePhases';

export type {
  HostedProvidedEnded,
  HostedPurchasedContent,
  HostedStoreAccessStatus,
  HostedStorePaymentStatus,
  HostedStorePurchasePhase,
} from '@/lib/x402/hostedPurchasePhases';

// status route は 30 req/min/IP。初回即時 fetch を含めても limiter を踏まない余白を持たせる。
const STATUS_POLL_INTERVAL_MS = 3_000;
const CONTENT_POLL_INTERVAL_MS = 2_000;
const OWNERSHIP_READ_BACK_TIMEOUT_MS = 60_000;
/** 60 秒の後の最後の読み直しを待つ上限 (応答が返らないときに「準備中」のまま止めない)。 */
const OWNERSHIP_READ_BACK_FINAL_READ_GRACE_MS = 10_000;
const PAYMENT_STATUS_RECOVERY_TIMEOUT_MS = 90_000;
// 90 秒の確認で決まらなかった後も、確定が遅れた購入 (JPYC の照合は finality を待つので、Polygon の
// milestone が止まると 90 秒を超える) を拾うための低頻度の確認。上限を過ぎたら止め、問い合わせへ案内する。
const EXHAUSTED_STATUS_POLL_INTERVAL_MS = 30_000;
const EXHAUSTED_STATUS_POLL_LIMIT_MS = 15 * 60_000;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export type HostedStorePaymentRail = 'jpyc' | 'usdc';
export type HostedStorePurchaseQuote =
  | HostedPurchaseQuote
  | HostedUsdcPurchaseQuote;

export type HostedStoreNeedsSupportReason =
  | 'provided-ended'
  | 'ownership-readback-timeout'
  | 'payment-status-timeout';

export type HostedStorePurchaseErrorCode =
  | LicensePurchaseErrorCode
  | 'disabled'
  | 'wallet_not_connected'
  | 'siwe_required'
  | 'wrong_chain'
  | 'quote_http_error'
  | 'quote_expected_402'
  | 'quote_invalid_json'
  | 'quote_invalid'
  | 'review_required'
  | 'wallet_unavailable'
  | 'wallet_changed'
  | 'product_changed'
  | 'purchase_in_progress'
  | 'signature_rejected'
  | 'signed_payment_unavailable';

export class HostedStorePurchaseError extends Error {
  readonly code: HostedStorePurchaseErrorCode;

  constructor(
    code: HostedStorePurchaseErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HostedStorePurchaseError';
    this.code = code;
  }
}

type ContentReadBack =
  | { state: 'pending' }
  | HostedPurchasedContent
  | HostedProvidedEnded;

type SignedHostedRequest = {
  url: string;
  header: string;
  intentSalt: Hex;
  payer: Address;
  quote: HostedStorePurchaseQuote;
};

type PreparedHostedSigning =
  | {
      rail: 'jpyc';
      quote: HostedPurchaseQuote;
      authorization: ReturnType<typeof createHostedPurchaseAuthorization>;
      typedData: ReturnType<typeof buildHostedPurchaseTypedData>;
    }
  | {
      rail: 'usdc';
      quote: HostedUsdcPurchaseQuote;
      authorization: ReturnType<typeof createHostedUsdcAuthorization>;
      typedData: ReturnType<typeof buildHostedUsdcPurchaseTypedData>;
    };

type UseHostedStorePurchaseInput = {
  resourceId: string;
  /** card に表示した商品名。USDC 402 description と照合する。 */
  title: string;
  /** profile の hosted product metadata にある seller payTo。402 merchant と照合する。 */
  merchant: Address;
  /** profile card に表示した human JPYC 整数。402 merchantValue と署名前に一致確認する。 */
  priceJpyc: string;
  /** 現在の SIWE session。connected wallet と一致しない限り quote を取得しない。 */
  sessionAddress: Address | null;
  /** modal 内で明示選択した rail。未指定時は既存 JPYC 経路。 */
  rail?: HostedStorePaymentRail;
  enabled?: boolean;
};

function sameAddress(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  return (
    typeof left === 'string' &&
    typeof right === 'string' &&
    left.toLowerCase() === right.toLowerCase()
  );
}

export function useHostedStorePurchase({
  resourceId,
  title,
  merchant,
  priceJpyc,
  sessionAddress,
  rail = 'jpyc',
  enabled = true,
}: UseHostedStorePurchaseInput) {
  const queryClient = useQueryClient();
  const { address, chainId } = useAccount();
  const { data: walletClient } = useWalletClient();
  const [phase, setPhase] =
    useState<HostedStorePurchasePhase>('idle');
  const [quote, setQuote] =
    useState<HostedStorePurchaseQuote | null>(null);
  // 表示専用の server 応答。署名・決済検証用 quote へは混ぜない。
  const [sellerRole, setSellerRole] = useState<SellerRole | undefined>();
  const [error, setError] = useState<Error | null>(null);
  const [txHash, setTxHash] = useState<Hex | null>(null);
  const [content, setContent] =
    useState<HostedPurchasedContent | null>(null);
  const [needsSupportReason, setNeedsSupportReason] =
    useState<HostedStoreNeedsSupportReason | null>(null);
  // indeterminate-exhausted の低頻度の確認が上限に達したら true。exhausted に入るたびに false へ戻す。
  const [exhaustedStatusPollEnded, setExhaustedStatusPollEnded] =
    useState(false);

  const signedRequestRef = useRef<SignedHostedRequest | null>(null);
  const currentAddressRef = useRef<Address | undefined>(address);
  const currentSessionRef = useRef<Address | null>(sessionAddress);
  const confirmedAtRef = useRef<number | null>(null);
  const indeterminateAtRef = useRef<number | null>(null);
  const exhaustedAtRef = useRef<number | null>(null);
  const scopeRef = useRef<string | null>(null);
  const productScopeRef = useRef<string | null>(null);
  // merchant は大文字小文字の差だけでは別商品にしない (checksum/lowercase の揺れで review を捨てない)。
  const productScope = `${resourceId}:${title}:${merchant.toLowerCase()}:${priceJpyc}:${rail}`;
  const currentProductScopeRef = useRef<string>(productScope);
  currentAddressRef.current = address;
  currentSessionRef.current = sessionAddress;
  currentProductScopeRef.current = productScope;

  const clearPurchaseState = useCallback(() => {
    signedRequestRef.current = null;
    confirmedAtRef.current = null;
    indeterminateAtRef.current = null;
    exhaustedAtRef.current = null;
    setPhase('idle');
    setQuote(null);
    setSellerRole(undefined);
    setError(null);
    setTxHash(null);
    setContent(null);
    setNeedsSupportReason(null);
    setExhaustedStatusPollEnded(false);
  }, []);

  // connected wallet または SIWE session が変わったら、旧 wallet の private store data を
  // cache/UI に残さない。初回 mount は current scope の query を消さない。
  useEffect(() => {
    const scope = `${address?.toLowerCase() ?? ''}:${
      sessionAddress?.toLowerCase() ?? ''
    }`;
    if (scopeRef.current === null) {
      scopeRef.current = scope;
      return;
    }
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    queryClient.removeQueries({ queryKey: ['store'] });
    clearPurchaseState();
  }, [address, sessionAddress, queryClient, clearPurchaseState]);

  useEffect(() => {
    if (productScopeRef.current === null) {
      productScopeRef.current = productScope;
      return;
    }
    if (productScopeRef.current === productScope) return;
    productScopeRef.current = productScope;
    clearPurchaseState();
  }, [productScope, clearPurchaseState]);

  const prepare = useCallback(async (): Promise<HostedStorePurchaseQuote> => {
    if (!enabled) {
      throw new HostedStorePurchaseError(
        'disabled',
        'Creator Store purchase is disabled',
      );
    }
    // 1 件目の購入が未解決 (署名中・送信中・確認中) の間は新しい quote へ進ませない。prepare は
    // 署名済み request を捨てるので、進めると 1 件目の retry/status 解決を失い、2 回目の署名が
    // できてしまう (二重課金の防止)。条件は reset のガードと同じで、署名中も加える。state は触らない。
    if (
      phase === 'signing' ||
      (signedRequestRef.current &&
        (phase === 'submitting' ||
          phase === 'indeterminate' ||
          phase === 'indeterminate-exhausted'))
    ) {
      throw new HostedStorePurchaseError(
        'purchase_in_progress',
        'A hosted purchase is still in progress',
      );
    }
    if (!address) {
      throw new HostedStorePurchaseError(
        'wallet_not_connected',
        'A connected wallet is required',
      );
    }
    if (!sameAddress(address, sessionAddress)) {
      throw new HostedStorePurchaseError(
        'siwe_required',
        'A matching SIWE session is required',
      );
    }

    signedRequestRef.current = null;
    confirmedAtRef.current = null;
    indeterminateAtRef.current = null;
    exhaustedAtRef.current = null;
    setPhase('loading-quote');
    setQuote(null);
    setSellerRole(undefined);
    setError(null);
    setTxHash(null);
    setContent(null);
    setNeedsSupportReason(null);
    setExhaustedStatusPollEnded(false);

    const url = `/api/paid/hosted/${encodeURIComponent(
      resourceId,
    )}?payer=${encodeURIComponent(address)}${
      rail === 'usdc' ? '&rail=usdc' : ''
    }`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
      });
    } catch (cause) {
      const next = new HostedStorePurchaseError(
        'quote_http_error',
        'Failed to fetch the hosted purchase quote',
        { cause },
      );
      setError(next);
      setPhase('error');
      throw next;
    }
    if (response.status !== 402) {
      // ライセンスの確定した購入前エラーだけを可視化し、既存 quote の検証は維持する。
      const body = env.enableLicenseNftUi ? await responseJson(response) : null;
      const licenseError = isRecord(body) && isLicensePurchaseError(body.error) && LICENSE_PURCHASE_ERRORS[body.error] === response.status ? body.error : null;
      const next = new HostedStorePurchaseError(
        licenseError ?? 'quote_expected_402',
        licenseError ?? `Expected HTTP 402, received ${response.status}`,
      );
      setError(next);
      setPhase('error');
      throw next;
    }

    const raw = await responseJson(response);
    if (raw === null) {
      const next = new HostedStorePurchaseError(
        'quote_invalid_json',
        'Hosted purchase quote is not valid JSON',
      );
      setError(next);
      setPhase('error');
      throw next;
    }

    let validated: HostedStorePurchaseQuote;
    try {
      validated =
        rail === 'usdc'
          ? normalizeHostedUsdcPaymentRequired(raw, {
              selectedRail: 'usdc',
              resourceId,
              title,
              priceJpyc,
              merchant,
              payer: getAddress(address),
            })
          : normalizeHostedPaymentRequired(raw, priceJpyc, merchant);
    } catch (cause) {
      const next =
        cause instanceof HostedPurchaseWireError ||
        cause instanceof HostedUsdcPurchaseWireError
          ? cause
          : new HostedStorePurchaseError(
              'quote_invalid',
              'Hosted purchase quote is invalid',
              { cause },
            );
      setError(next);
      setPhase('error');
      throw next;
    }

    // wallet/session が quote fetch 中に切り替わった場合、旧 payer の quote を review に出さない。
    if (
      !sameAddress(currentAddressRef.current, address) ||
      !sameAddress(currentSessionRef.current, address)
    ) {
      const next = new HostedStorePurchaseError(
        'wallet_changed',
        'Wallet changed while loading the purchase quote',
      );
      setError(next);
      setPhase('error');
      throw next;
    }
    // 商品 (product scope) が quote fetch 中に切り替わった場合も、旧商品の quote を
    // 切替後の review に出さない (wallet 切替と同じ扱い)。
    if (currentProductScopeRef.current !== productScope) {
      const next = new HostedStorePurchaseError(
        'product_changed',
        'Product changed while loading the purchase quote',
      );
      setError(next);
      setPhase('error');
      throw next;
    }

    setSellerRole(env.enableLicenseNftUi && isRecord(raw) &&
      (raw.sellerRole === 'operator' || raw.sellerRole === 'third_party') ? raw.sellerRole : undefined);
    setQuote(validated);
    setPhase('review');
    return validated;
  }, [
    phase,
    enabled,
    address,
    sessionAddress,
    resourceId,
    title,
    merchant,
    priceJpyc,
    rail,
    productScope,
  ]);

  const markConfirmed = useCallback((settledTxHash?: Hex) => {
    // 最初の確定の時刻を保つ (同じ購入の 2 回目の確定で 60 秒を延ばさない。確認中に上書きすると、下の打ち切りの時計が
    // 自分の始めた確認ではないと見て何もせず、「準備中」のまま止まる)。読めた・提供終了・打ち切り・取り消し・未確定で null に戻る。
    confirmedAtRef.current ??= Date.now();
    indeterminateAtRef.current = null;
    if (settledTxHash) setTxHash(settledTxHash);
    setError(null);
    setPhase('provisioning');
  }, []);

  const markIndeterminate = useCallback((cause?: unknown) => {
    // 確認中の確定を手放す (後で status が settled を返したら、そこから 60 秒を取り直す。古い時刻のままだと、戻ったとたんに
    // 打ち切り、途中の最後の読み直しの結果が未確定の画面を「問い合わせ」で上書きする)。
    confirmedAtRef.current = null;
    if (indeterminateAtRef.current === null) {
      indeterminateAtRef.current = Date.now();
    }
    if (cause !== undefined) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
    }
    setPhase('indeterminate');
  }, []);

  // wallet/session・商品の切替 (clearPurchaseState) で破棄した旧 flow の完了が、切替後の画面を
  // 旧 flow の成功・確認中・失敗で上書きしないための判定 (quote=null の provisioning で止まる等を防ぐ)。
  // 商品の切替と、wallet が A→B→A と戻った場合は、hook が保持する signed request が別 object
  // (または null) になることで検出する。retry は保持中の同じ object を送るので捨てない。
  // address/session の 2 条件は、切替を render した後・scope effect が clear する前の窓で先に止めるため
  // に残す (最終状態は identity だけでも idle で同じ・既存の wallet 判定を変えない)。
  const isStaleSignedCompletion = useCallback(
    (signed: SignedHostedRequest): boolean =>
      !sameAddress(currentAddressRef.current, signed.payer) ||
      !sameAddress(currentSessionRef.current, signed.payer) ||
      signedRequestRef.current !== signed,
    [],
  );

  const submitSignedRequest = useCallback(
    async (signed: SignedHostedRequest): Promise<void> => {
      setError(null);
      setPhase('submitting');
      let response: Response;
      try {
        response = await fetch(signed.url, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'X-PAYMENT': signed.header,
          },
          cache: 'no-store',
          credentials: 'same-origin',
        });
      } catch (cause) {
        if (isStaleSignedCompletion(signed)) {
          return;
        }
        // header が server に届いた可能性を client だけでは否定できない。新しい署名へ倒さず、
        // 同じ intent の public status polling に収束させる。
        markIndeterminate(cause);
        return;
      }

      const body = await responseJson(response);
      if (isStaleSignedCompletion(signed)) {
        return;
      }
      if (response.status === 200) {
        if (
          isRecord(body) &&
          body.ok === true &&
          body.state === 'settled' &&
          body.resourceId === resourceId &&
          Number.isSafeInteger(body.contentRevision) &&
          (body.contentRevision as number) > 0 &&
          typeof body.title === 'string' &&
          (body.kind === 'url' || body.kind === 'text') &&
          typeof body.value === 'string' &&
          typeof body.txHash === 'string' &&
          TX_HASH_RE.test(body.txHash) &&
          (signed.quote.rail === 'jpyc' ||
            hostedUsdcPaymentSnapshotMatchesQuote(
              body.payment,
              signed.quote,
            ))
        ) {
          markConfirmed(body.txHash as Hex);
          return;
        }
        // 署名送信後の壊れた/proxy 200 を payment success と偽表示しない。
        // coarse status が on-chain/KV の権威ある settled/failed へ収束させる。
        markIndeterminate(new Error('hosted_purchase_invalid_success'));
        return;
      }
      if (
        response.status === 503 &&
        isRecord(body) &&
        body.error === 'purchase_provisioning'
      ) {
        // hosted route のこの code は settle success 後の entitlement finalize/read-back 障害だけ。
        // payment truth は confirmed とし、content API の own read-back に自動収束させる。
        markConfirmed();
        return;
      }
      if (response.status === 202) {
        markIndeterminate();
        return;
      }
      if (
        response.status === 409 &&
        isRecord(body) &&
        body.state === 'settled' &&
        typeof body.txHash === 'string' &&
        TX_HASH_RE.test(body.txHash) &&
        body.resourceId === resourceId
      ) {
        // 確定済みの購入への再送に、server が本文を返さずに返す 409 (purchase_already_settled・lib/x402/hostedRedelivery.ts)。
        // error code の名前では判定しない (server が code を改名しても揺れないため)。決済は確定として扱い、
        // 本文は SIWE の own content API から読む (200 の value を表示に使わないのと同じ)。
        markConfirmed(body.txHash as Hex);
        return;
      }
      if (
        response.status === 409 &&
        isRecord(body) &&
        body.error === 'purchase_intent_failed'
      ) {
        setError(
          new Error('purchase_intent_failed'),
        );
        setPhase('failed-prebroadcast');
        return;
      }
      if (
        // これらは license の simulate / reservation CAS が settle 前に返す応答。
        (env.enableLicenseNftUi && isRecord(body) && isLicensePurchaseError(body.error) && LICENSE_PURCHASE_ERRORS[body.error] === response.status) ||
        response.status === 402 ||
        (response.status === 404 &&
          isRecord(body) &&
          body.error === 'purchase_intent_not_found') ||
        (response.status === 409 &&
          isRecord(body) &&
          (body.error === 'purchase_intent_expired' ||
            body.error === 'authorization_expired' ||
            body.error === 'authorization_too_late' ||
            body.error === 'content_unavailable'))
      ) {
        // hosted route が verify/CAS/broadcast より前にだけ返す code。期限切れ quote を
        // public status の pending へ送ると永久確認中になるため、未実行へ明示収束させる。
        setError(
          new Error(
            isRecord(body) && typeof body.error === 'string'
              ? body.error
              : 'payment_invalid',
          ),
        );
        setPhase('failed-prebroadcast');
        return;
      }

      // 署名 header の送信後は、予期しない HTTP error だけから broadcast 有無を推測しない。
      // status endpoint が settled / failed_prebroadcast の権威ある coarse state へ収束させる。
      setError(
        new Error(
          isRecord(body) && typeof body.error === 'string'
            ? body.error
            : `hosted_purchase_http_${response.status}`,
        ),
      );
      markIndeterminate();
    },
    [isStaleSignedCompletion, markConfirmed, markIndeterminate, resourceId],
  );

  const purchase = useCallback(async (): Promise<void> => {
    if (phase !== 'review' || quote === null) {
      throw new HostedStorePurchaseError(
        'review_required',
        'A validated purchase review is required before signing',
      );
    }
    if (
      !address ||
      !sameAddress(address, sessionAddress) ||
      !sameAddress(currentAddressRef.current, address) ||
      !sameAddress(currentSessionRef.current, address)
    ) {
      throw new HostedStorePurchaseError(
        'wallet_changed',
        'The connected wallet no longer matches the purchase review',
      );
    }
    if (chainId !== quote.chainId) {
      const next = new HostedStorePurchaseError(
        'wrong_chain',
        `Switch wallet network to chain ${quote.chainId}`,
      );
      setError(next);
      throw next;
    }
    if (!walletClient) {
      const next = new HostedStorePurchaseError(
        'wallet_unavailable',
        'Wallet signer is unavailable',
      );
      setError(next);
      throw next;
    }

    let prepared: PreparedHostedSigning;
    try {
      if (quote.rail === 'usdc') {
        const authorization = createHostedUsdcAuthorization(
          quote,
          getAddress(address),
        );
        prepared = {
          rail: 'usdc',
          quote,
          authorization,
          typedData: buildHostedUsdcPurchaseTypedData(quote, authorization),
        };
      } else {
        const authorization = createHostedPurchaseAuthorization(
          quote,
          getAddress(address),
        );
        prepared = {
          rail: 'jpyc',
          quote,
          authorization,
          typedData: buildHostedPurchaseTypedData(quote, authorization),
        };
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
      setPhase('error');
      throw cause;
    }
    setError(null);
    setPhase('signing');

    let signature: Hex;
    try {
      if (prepared.rail === 'usdc') {
        signature = (await walletClient.signTypedData({
          account: prepared.authorization.from,
          domain: prepared.typedData.domain,
          types: prepared.typedData.types,
          primaryType: prepared.typedData.primaryType,
          message: prepared.typedData.message,
        })) as Hex;
      } else {
        signature = (await walletClient.signTypedData({
          account: prepared.authorization.from,
          domain: prepared.typedData.domain,
          types: prepared.typedData.types,
          primaryType: prepared.typedData.primaryType,
          message: prepared.typedData.message,
        })) as Hex;
      }
    } catch (cause) {
      const next = new HostedStorePurchaseError(
        'signature_rejected',
        'Hosted purchase signature was not completed',
        { cause },
      );
      setError(next);
      setPhase('review');
      throw next;
    }

    // 署名 modal 中の wallet/session 切替を検出し、旧 wallet の署名を送信しない。
    if (
      !sameAddress(currentAddressRef.current, address) ||
      !sameAddress(currentSessionRef.current, address)
    ) {
      const next = new HostedStorePurchaseError(
        'wallet_changed',
        'Wallet changed before the signed payment was submitted',
      );
      setError(next);
      setPhase('error');
      throw next;
    }
    // 署名 modal 中に商品が切り替わった場合も、旧商品の署名を送信しない (wallet 切替と同じ扱い)。
    if (currentProductScopeRef.current !== productScope) {
      const next = new HostedStorePurchaseError(
        'product_changed',
        'Product changed before the signed payment was submitted',
      );
      setError(next);
      setPhase('error');
      throw next;
    }

    const header =
      prepared.rail === 'usdc'
        ? encodeHostedUsdcPaymentHeader(
            prepared.quote,
            prepared.authorization,
            signature,
          )
        : encodeHostedPaymentHeader(
            hostedPaymentPayload(
              prepared.quote,
              prepared.authorization,
              signature,
            ),
          );
    const signed: SignedHostedRequest = {
      url: `/api/paid/hosted/${encodeURIComponent(
        resourceId,
      )}?payer=${encodeURIComponent(address)}${
        quote.rail === 'usdc' ? '&rail=usdc' : ''
      }`,
      header,
      intentSalt: quote.intentSalt,
      payer: getAddress(address),
      quote,
    };
    signedRequestRef.current = signed;
    await submitSignedRequest(signed);
  }, [
    phase,
    quote,
    address,
    sessionAddress,
    chainId,
    walletClient,
    resourceId,
    productScope,
    submitSignedRequest,
  ]);

  const retry = useCallback(async (): Promise<void> => {
    const signed = signedRequestRef.current;
    if (!signed) {
      throw new HostedStorePurchaseError(
        'signed_payment_unavailable',
        'There is no signed hosted payment to retry',
      );
    }
    // 再送で決まらなかった (202・想定外の応答) ときは、90 秒の確認をこの時点から取り直す。
    // 古い時刻のままだと、exhausted の後の retry が即座に exhausted へ戻り、status の settled を拾えない。
    indeterminateAtRef.current = null;
    // 新しい authorization/signature は組まず、保持した header をそのまま再送する。
    await submitSignedRequest(signed);
  }, [submitSignedRequest]);

  const exhaustedStatusPollActive =
    phase === 'indeterminate-exhausted' && !exhaustedStatusPollEnded;
  const shouldPollStatus =
    phase === 'indeterminate' ||
    phase === 'provisioning' ||
    exhaustedStatusPollActive;
  const statusQuery = useQuery({
    queryKey: [
      'store',
      'purchase-status',
      sessionAddress,
      quote?.rail ?? null,
      quote?.intentSalt ?? null,
    ],
    queryFn: async (): Promise<PurchaseStatusResponse> => {
      if (!quote) throw new Error('purchase_status_missing_intent');
      const response = await fetch(
        `/api/store/purchase/status?intentSalt=${encodeURIComponent(
          quote.intentSalt,
        )}${quote.rail === 'usdc' ? '&rail=usdc' : ''}`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
        },
      );
      const body = await responseJson(response);
      if (!response.ok) {
        throw new Error(
          isRecord(body) && typeof body.error === 'string'
            ? body.error
            : `purchase_status_http_${response.status}`,
        );
      }
      return purchaseStatusFrom(body);
    },
    enabled: enabled && shouldPollStatus && quote !== null,
    refetchInterval: !shouldPollStatus
      ? false
      : exhaustedStatusPollActive
        ? EXHAUSTED_STATUS_POLL_INTERVAL_MS
        : STATUS_POLL_INTERVAL_MS,
    retry: false,
  });

  useEffect(() => {
    if (phase !== 'indeterminate') return;
    const startedAt = indeterminateAtRef.current;
    if (startedAt === null) return;
    const remaining = Math.max(
      0,
      PAYMENT_STATUS_RECOVERY_TIMEOUT_MS - (Date.now() - startedAt),
    );
    const timeout = window.setTimeout(() => {
      exhaustedAtRef.current = Date.now();
      setExhaustedStatusPollEnded(false);
      setNeedsSupportReason('payment-status-timeout');
      setPhase('indeterminate-exhausted');
    }, remaining);
    return () => window.clearTimeout(timeout);
  }, [phase]);

  useEffect(() => {
    if (!exhaustedStatusPollActive) return;
    const startedAt = exhaustedAtRef.current;
    if (startedAt === null) return;
    const remaining = Math.max(
      0,
      EXHAUSTED_STATUS_POLL_LIMIT_MS - (Date.now() - startedAt),
    );
    const timeout = window.setTimeout(() => {
      setExhaustedStatusPollEnded(true);
    }, remaining);
    return () => window.clearTimeout(timeout);
  }, [exhaustedStatusPollActive]);

  useEffect(() => {
    if (!statusQuery.data) return;
    if (statusQuery.data.state === 'settled') {
      if (
        phase === 'indeterminate' ||
        phase === 'indeterminate-exhausted'
      ) {
        markConfirmed(statusQuery.data.txHash);
      } else if (phase === 'provisioning') {
        // purchase_provisioning 後も status が finalizer を駆動する。既に始めた
        // own read-back timeout は延長せず、確定した hash だけを補完する。
        setTxHash(statusQuery.data.txHash);
      }
      return;
    }
    if (
      (phase === 'indeterminate' ||
        phase === 'indeterminate-exhausted') &&
      statusQuery.data.state === 'failed'
    ) {
      setError(new Error('purchase_intent_failed'));
      setPhase('failed-prebroadcast');
    }
  }, [phase, statusQuery.data, markConfirmed]);

  const contentReadEnabled =
    enabled && quote !== null && sameAddress(address, sessionAddress);
  // 下の打ち切りの effect が、最後の読み直しの時点の値を見る (effect を張り直さずに)。
  const contentReadEnabledRef = useRef(contentReadEnabled);
  contentReadEnabledRef.current = contentReadEnabled;
  const contentQuery = useQuery({
    queryKey: [
      'store',
      'content',
      sessionAddress,
      resourceId,
      'purchase-readback',
      quote?.intentSalt ?? null,
    ],
    queryFn: async (): Promise<ContentReadBack> => {
      if (!quote) throw new Error('store_content_missing_intent');
      const response = await fetch(
        `/api/store/content/${encodeURIComponent(
          resourceId,
        )}?intentSalt=${encodeURIComponent(quote.intentSalt)}`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
        },
      );
      // 打ち切りは下の時計だけで決める (応答の種類で分けない)。
      if (response.status === 404) return { state: 'pending' };
      const body = await responseJson(response);
      if (!response.ok) {
        throw new Error(
          isRecord(body) && typeof body.error === 'string'
            ? body.error
            : `store_content_http_${response.status}`,
        );
      }
      return contentReadBackFrom(body, resourceId, quote.intentSalt);
    },
    enabled: contentReadEnabled && phase === 'provisioning',
    refetchInterval:
      phase === 'provisioning' ? CONTENT_POLL_INTERVAL_MS : false,
    retry: false,
  });
  const refetchContent = contentQuery.refetch;

  useEffect(() => {
    if (phase !== 'provisioning' || !contentQuery.data) return;
    if (contentQuery.data.state === 'ready') {
      // この確認は終わった (下の打ち切りの時計を無効にする)。
      confirmedAtRef.current = null;
      setContent(contentQuery.data);
      setNeedsSupportReason(null);
      setError(null);
      setPhase('ready');
      void queryClient.invalidateQueries({
        queryKey: ['store', 'library', sessionAddress],
      });
      return;
    }
    if (contentQuery.data.state === 'provided-ended') {
      confirmedAtRef.current = null;
      setContent(null);
      setNeedsSupportReason('provided-ended');
      setError(null);
      setPhase('needs-support');
    }
  }, [
    phase,
    contentQuery.data,
    queryClient,
    sessionAddress,
  ]);

  // 確定から 60 秒で商品が読めなければ、決済済みと問い合わせ先を出して自動の確認を止める。時計で決める: 商品の取得の結果
  // (404・503・通信の失敗) で打ち切りを決めると、404 以外が続く間と、応答が返らない間は「準備中」のまま 2 秒ごとに取り続ける。
  // 確定の後に status が settled を返しても延ばさない (markConfirmed は最初の確定の時刻を保つ)。
  // 打ち切る前に最後にもう 1 回読む (読んでから決める): タブが隠れている間とオフラインの間は定期の取得が止まる
  // (TanStack Query は背景のタブで refetchInterval を飛ばし、オフラインでは取得を止める) ので、時計だけで決めると、
  // その間に用意できた商品を「問い合わせ」にしてしまう。見えていてオンラインになってから読み、まだ用意中 (404) なら
  // 打ち切る。取得の失敗と、応答が返らないときは猶予 (FINAL_READ_GRACE) の間も定期の取得を続け、読めなければ打ち切る
  // (戻った直後のスマホは通信がまだつながらないことがある)。
  useEffect(() => {
    if (phase !== 'provisioning') return;
    const confirmedAt = confirmedAtRef.current;
    if (confirmedAt === null) return;
    // 時計や最後の読み直しの結果が届くのが、ほかの遷移 (読めた・提供終了・購入の取り消し・やり直し) の確定の後で、この
    // effect の後片づけの前になることがある。confirmedAtRef はその遷移の中で同期に null に戻るので、始めた確認がまだ
    // 続いているときだけ打ち切る (読めた商品や取り消した購入を「問い合わせ」で上書きしない)。
    const waiting = () => confirmedAtRef.current === confirmedAt;
    const cutOff = () => {
      if (!waiting()) return;
      confirmedAtRef.current = null;
      setContent(null);
      setNeedsSupportReason('ownership-readback-timeout');
      setError(new Error('ownership_readback_timeout'));
      setPhase('needs-support');
    };
    let grace: number | undefined;
    const finalRead = () => {
      if (!waiting() || grace !== undefined) return;
      // 隠れている間とオフラインの間は読まない (visibilitychange・online で呼び直す)。
      if (document.visibilityState === 'hidden' || !navigator.onLine) return;
      // refetch は query の enabled を見ないので、定期の取得と同じ条件をここで見る (接続中のウォレットとサインインが
      // 食い違う間に、サインインの側の商品を読まない)。食い違いは、上の切り替えの effect が購入を取り消すまでの間だけ。
      if (!contentReadEnabledRef.current) return;
      grace = window.setTimeout(cutOff, OWNERSHIP_READ_BACK_FINAL_READ_GRACE_MS);
      // 取得の途中ならその結果を待つ (取り消して読み直さない)。読めた・提供終了は上の effect が扱う。
      void refetchContent({ cancelRefetch: false }).then((result) => {
        if (result.isSuccess && result.data.state === 'pending') cutOff();
      });
    };
    const remaining = Math.max(
      0,
      OWNERSHIP_READ_BACK_TIMEOUT_MS - (Date.now() - confirmedAt),
    );
    const deadline = window.setTimeout(() => {
      if (!waiting()) return;
      document.addEventListener('visibilitychange', finalRead);
      window.addEventListener('online', finalRead);
      finalRead();
    }, remaining);
    return () => {
      window.clearTimeout(deadline);
      window.clearTimeout(grace);
      document.removeEventListener('visibilitychange', finalRead);
      window.removeEventListener('online', finalRead);
    };
  }, [phase, refetchContent]);

  const reset = useCallback(() => {
    // broadcast 有無が不明な間に新 quote/signature へ進ませない。解決経路は status と同一header retry。
    if (
      signedRequestRef.current &&
      (phase === 'submitting' ||
        phase === 'indeterminate' ||
        phase === 'indeterminate-exhausted')
    ) {
      return;
    }
    clearPurchaseState();
  }, [phase, clearPurchaseState]);

  const paymentStatus = paymentStatusForPhase(phase);
  const accessStatus = accessStatusForPhase(phase);

  return {
    phase,
    paymentStatus,
    accessStatus,
    quote,
    sellerRole,
    content,
    txHash,
    needsSupportReason,
    // 決済の結果を status で自動確認し続けているか (indeterminate と、上限内の indeterminate-exhausted)。
    // exhausted の案内を「確定すると自動で表示」と「販売者へ問い合わせ」に分けるために使う。
    isAutoCheckingPayment:
      phase === 'indeterminate' || exhaustedStatusPollActive,
    error,
    requiredChainId: quote?.chainId ?? null,
    isWrongChain: quote !== null && chainId !== quote.chainId,
    isBusy:
      phase === 'loading-quote' ||
      phase === 'signing' ||
      phase === 'submitting',
    canRetrySignedPayment:
      signedRequestRef.current !== null &&
      (phase === 'indeterminate' || phase === 'indeterminate-exhausted'),
    prepare,
    purchase,
    retry,
    reset,
  };
}
