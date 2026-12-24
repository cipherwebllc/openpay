'use client';

// SIWE で束縛された購入済みライブラリ。購入一覧と content の query key には必ず
// sessionAddress を含め、別 wallet の購入情報を React Query cache から再利用しない。

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  ExternalLink,
  FileText,
  LibraryBig,
  Loader2,
  PackageOpen,
  RefreshCw,
} from 'lucide-react';
import { formatUnits } from 'viem';
import { env } from '@/lib/env';
import type { StoreLicenseProof, StoreLicenseSummary } from '@/lib/licenseUi';
import { CreatorStoreLicenseNftState } from '@/components/CreatorStoreLicenseNftState';
import { useSiweSession } from '@/hooks/useSiweSession';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';
import { useStoreCacheScope } from '@/hooks/useStoreCacheScope';
import { normalizeHostedUsdcPaymentSnapshot } from '@/lib/x402/hostedUsdcPurchaseWire';

type LibraryRevision = {
  title: string;
  desc?: string;
  emoji?: string;
  priceJpyc: string;
  contentKind: 'url' | 'text';
  label: 'download' | 'pdf' | 'zip' | 'prompt' | 'api' | 'external';
  purchasedAt: number;
  contentRevision: number;
  payment?: unknown;
};

type LibraryItem = LibraryRevision & {
  productKind?: 'license';
  tokenChainId?: number;
  nft?: StoreLicenseProof;
  entitled?: boolean | null;
  basis?: 'purchase' | 'holder' | null;
  resourceId: string;
  revisions: LibraryRevision[];
};

type LibraryPage = {
  ok: true;
  items: LibraryItem[];
  nextCursor: string | null;
};

type ReadyContent = {
  ok: true;
  state: 'ready';
  delivery?: { mode: 'ticket'; href: string };
  resourceId: string;
  title: string;
  contentRevision: number;
  intentSalt: string;
  purchasedAt?: number;
  txHash?: string;
  kind: 'url' | 'text';
  value: string;
};

type EndedContent = {
  ok: true;
  state: 'provided-ended';
  resourceId: string;
  title: string;
  contentRevision: number;
  intentSalt: string;
};

// 受取の API は購入日時・購入 intent を持たない。購入の来歴を捏造しない別型にする。
type HeldContent = (Omit<ReadyContent, 'intentSalt' | 'purchasedAt' | 'txHash'> | Omit<EndedContent, 'intentSalt'>) & {
  productKind: 'license';
  basis: 'holder';
};
type StoreContent = ReadyContent | EndedContent | HeldContent;

class StoreLibraryRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = 'StoreLibraryRequestError';
  }
}

async function requestStoreJson<T>(url: string, wallet: string | null): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', headers: screenWalletHeaders(wallet) });
  // Proxy/障害時の非 JSON body が HTTP status を隠す波及だけを断ち、ok:true は必須にする。
  const body = (await response.json().catch(() => null)) as
    | { ok?: boolean; error?: string }
    | null;
  if (!response.ok || body?.ok !== true) {
    throw new StoreLibraryRequestError(
      response.status,
      typeof body?.error === 'string' ? body.error : `http_${response.status}`,
    );
  }
  return body as T;
}

async function fetchLibraryPage(cursor: string | null, wallet: string | null): Promise<LibraryPage> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return requestStoreJson<LibraryPage>(`/api/store/library${query}`, wallet);
}

async function fetchOwnedContent(
  resourceId: string,
  contentRevision: number,
  wallet: string | null,
): Promise<StoreContent> {
  return requestStoreJson<StoreContent>(
    `/api/store/content/${encodeURIComponent(resourceId)}?revision=${contentRevision}`,
    wallet,
  );
}

/** 401 (サインイン中の本人が替わった・切れた) は、やり直さずに画面の本人を取り直す (同じ本人の header では何度送っても通らない)。 */
function refreshOn401<T>(request: Promise<T>, refreshSession: () => unknown): Promise<T> {
  return request.catch((error: unknown) => {
    if (isSignedOutError(error)) void refreshSession();
    throw error;
  });
}
const isSignedOutError = (error: unknown) => error instanceof StoreLibraryRequestError && error.status === 401;

export function CreatorStoreLibrary({ source = 'purchases' }: { source?: 'purchases' | 'holders' }) {
  if (!env.enableCreatorStoreUi) return null;
  return <EnabledCreatorStoreLibrary source={source} />;
}

function EnabledCreatorStoreLibrary({ source }: { source: 'purchases' | 'holders' }) {
  const t = useTranslations('CreatorStoreLibrary');
  const locale = useLocale();
  const {
    isSignedIn,
    mismatch,
    isLoading: isSessionLoading,
    sessionAddress,
    signIn,
    isSigningIn,
    signInError,
    refreshSession,
  } = useSiweSession();
  useStoreCacheScope(sessionAddress);
  // 選んだ内容は、選んだときのウォレット (owner) と一緒に持つ。ウォレットを替えてサインインし直すと、前の
  // ウォレットの選択が残って、新しいウォレットで content を読みに行き 404 の枠が出る (2026-12 の監査 R2-L-07)。
  // owner が今のウォレットと違う選択は、選んでいないものとして扱う (effect で消さず、描画で決める)。
  const [selection, setSelection] = useState<{
    owner: string | null;
    resourceId: string;
    contentRevision: number;
  } | null>(null);
  const selectedContent = selection !== null && selection.owner === (sessionAddress ?? null) ? selection : null;
  const setSelectedContent = (next: { resourceId: string; contentRevision: number }) =>
    setSelection({ owner: sessionAddress ?? null, ...next });
  const selectedResourceId = selectedContent?.resourceId ?? null;
  const selectedRevision = selectedContent?.contentRevision ?? null;
  const purchaseDate = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    [locale],
  );

  const library = useInfiniteQuery({
    queryKey: ['store', 'library', sessionAddress],
    queryFn: ({ pageParam }) => refreshOn401(fetchLibraryPage(pageParam, sessionAddress), refreshSession),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: isSignedIn && !!sessionAddress,
    retry: (failures, error) => failures < 1 && !isSignedOutError(error),
  });

  const content = useQuery({
    queryKey: [
      'store',
      'content',
      sessionAddress,
      selectedResourceId,
      selectedRevision,
    ],
    queryFn: () =>
      refreshOn401(
        fetchOwnedContent(selectedResourceId as string, selectedRevision as number, sessionAddress),
        refreshSession,
      ),
    enabled:
      isSignedIn &&
      !!sessionAddress &&
      selectedResourceId !== null &&
      selectedRevision !== null,
    retry: false,
  });

  if (isSessionLoading) {
    return (
      <div
        role="status"
        className="flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white p-8 text-sm text-slate-600"
      >
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        {t('checkingSession')}
      </div>
    );
  }

  if (!isSignedIn || !sessionAddress) {
    return (
      <section
        aria-labelledby="creator-store-library-sign-in-heading"
        className="rounded-3xl border border-slate-200 bg-white p-6 text-center shadow-card"
      >
        <LibraryBig className="mx-auto h-9 w-9 text-brand" aria-hidden />
        <h1
          id="creator-store-library-sign-in-heading"
          className="mt-3 text-xl font-bold text-slate-900"
        >
          {t('heading')}
        </h1>
        <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-slate-600">
          {t('signInPrompt')}
        </p>
        <button
          type="button"
          disabled={isSigningIn}
          onClick={() => {
            // rejection は signInError とボタン状態で表示し、unhandled rejection を親画面へ波及させない。
            void signIn(t('signInStatement')).catch(() => undefined);
          }}
          className="mt-5 min-h-11 rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-brand-dark disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isSigningIn
            ? t('signingIn')
            : mismatch
              ? t('reSignIn')
              : t('signIn')}
        </button>
        {signInError ? (
          <p className="mt-2 text-xs text-red-600">{t('signInError')}</p>
        ) : null}
      </section>
    );
  }

  const items = (library.data?.pages.flatMap((page) => page.items) ?? []).filter((item) => env.enableLicenseNftUi || item.productKind !== 'license');
  const receivedLicenses = env.enableLicenseNftUi ? (
    <ReceivedLicenses key={sessionAddress} sessionAddress={sessionAddress} refreshSession={refreshSession} onOpen={(resourceId) => {
      if (selectedResourceId === resourceId && selectedRevision === 1) void content.refetch();
      else setSelectedContent({ resourceId, contentRevision: 1 });
    }} />
  ) : null;

  return (
    <section aria-labelledby="creator-store-library-heading">
      <div className="rounded-3xl border border-slate-200 bg-gradient-to-br from-blue-50 via-white to-amber-50 px-5 py-6 shadow-card sm:px-7">
        <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-[0.16em] text-brand">
          <LibraryBig className="h-4 w-4" aria-hidden />
          {t('eyebrow')}
        </p>
        <h1
          id="creator-store-library-heading"
          className="mt-2 text-2xl font-black text-slate-900"
        >
          {t('heading')}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-600">
          {t('intro')}
        </p>
        {env.enableLicenseNftUi ? <Link href={`/${locale}/store/library?source=holders#creator-store-received-heading`} className="mt-2 inline-flex min-h-11 items-center font-semibold text-indigo-800 underline underline-offset-2">{t('receivedLink')}</Link> : null}
      </div>

      {source === 'holders' ? receivedLicenses : null}
      {library.isPending ? (
        <div
          role="status"
          className="mt-4 flex items-center justify-center gap-2 rounded-2xl border border-slate-200 bg-white p-8 text-sm text-slate-600"
        >
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          {t('loading')}
        </div>
      ) : library.isError ? (
        <div className="mt-4 rounded-2xl border border-red-200 bg-red-50 p-5 text-red-900">
          <p className="text-sm font-semibold">{t('loadError')}</p>
          <button
            type="button"
            onClick={() => void library.refetch()}
            className="mt-3 inline-flex min-h-10 items-center gap-2 rounded-lg border border-red-300 px-3 py-2 text-sm font-bold"
          >
            <RefreshCw className="h-4 w-4" aria-hidden />
            {t('retry')}
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center">
          <PackageOpen className="mx-auto h-8 w-8 text-slate-400" aria-hidden />
          <p className="mt-3 font-semibold text-slate-800">{t('empty')}</p>
          <p className="mt-1 text-sm text-slate-500">{t('emptyHint')}</p>
        </div>
      ) : (
        <>
          <ul className="mt-4 space-y-3">
            {items.map((item) => (
              <li
                key={`${item.resourceId}:${item.contentRevision}`}
                className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
              >
                <div className="flex items-start gap-3">
                  <span
                    aria-hidden
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-xl"
                  >
                    {item.emoji ?? '✦'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <h2 className="min-w-0 flex-1 font-bold text-slate-900">
                        {item.title}
                      </h2>
                      <LibraryPriceBadge
                        priceJpyc={item.priceJpyc}
                        payment={item.payment}
                      />
                    </div>
                    {env.enableLicenseNftUi && item.productKind === 'license' ? <CreatorStoreLicenseNftState nft={item.nft} entitled={item.entitled} basis={item.basis} chainId={item.tokenChainId} /> : null}
                    {item.desc ? (
                      // P4: プロフカード (P2) と同じ 2 行クランプ — 長い説明や生 URL が
                      // 購入済み一覧の見通しを塞がないようにする (全文は商品側で読める)。
                      <p className="mt-1 line-clamp-2 text-sm leading-relaxed text-slate-600">
                        {item.desc}
                      </p>
                    ) : null}
                    <p className="mt-3 text-xs text-slate-500">
                      {t(`labels.${item.label}`)}
                    </p>
                    <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3">
                      <p className="text-xs font-bold uppercase tracking-wide text-slate-600">
                        {t('revisionsHeading')}
                      </p>
                      <ul className="mt-2 space-y-2">
                        {item.revisions.map((revision) => (
                          <li
                            key={revision.contentRevision}
                            className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-white px-3 py-2"
                          >
                            <div className="min-w-0 text-xs text-slate-600">
                              <p className="font-bold text-slate-800">
                                {t('revisionLabel', {
                                  revision: revision.contentRevision,
                                })}
                              </p>
                              {revision.title !== item.title ? (
                                <p className="mt-0.5 truncate">
                                  {revision.title}
                                </p>
                              ) : null}
                              <p className="mt-0.5">
                                {t(`labels.${revision.label}`)}
                              </p>
                              <LibraryPaymentSnapshot
                                priceJpyc={revision.priceJpyc}
                                payment={revision.payment}
                              />
                              <p className="mt-0.5">
                                {t('purchasedAt')}{' '}
                                <time
                                  dateTime={new Date(
                                    revision.purchasedAt,
                                  ).toISOString()}
                                >
                                  {purchaseDate.format(
                                    revision.purchasedAt,
                                  )}
                                </time>
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={env.enableLicenseNftUi && item.productKind === 'license' && item.entitled !== true}
                              onClick={() => {
                                if (
                                  selectedResourceId === item.resourceId &&
                                  selectedRevision ===
                                    revision.contentRevision
                                ) {
                                  void content.refetch();
                                } else {
                                  setSelectedContent({
                                    resourceId: item.resourceId,
                                    contentRevision:
                                      revision.contentRevision,
                                  });
                                }
                              }}
                              className={`${env.enableLicenseNftUi && item.productKind === 'license' ? 'min-h-11 disabled:cursor-not-allowed disabled:opacity-50' : 'min-h-10'} rounded-lg bg-brand px-3 py-2 text-sm font-bold text-white hover:bg-brand-dark`}
                            >
                              {t('showRevision', {
                                revision: revision.contentRevision,
                              })}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {library.hasNextPage ? (
            <div className="mt-4 text-center">
              <button
                type="button"
                disabled={library.isFetchingNextPage}
                onClick={() => void library.fetchNextPage()}
                className="min-h-11 rounded-xl border border-slate-300 bg-white px-5 py-3 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {library.isFetchingNextPage ? t('loadingMore') : t('loadMore')}
              </button>
            </div>
          ) : null}
        </>
      )}

      {source !== 'holders' ? receivedLicenses : null}

      {selectedResourceId ? (
        <section
          aria-labelledby="creator-store-owned-content-heading"
          className="mt-6 rounded-3xl border border-slate-200 bg-white p-5 shadow-card sm:p-7"
        >
          <h2
            id="creator-store-owned-content-heading"
            className="flex items-center gap-2 text-lg font-bold text-slate-900"
          >
            <FileText className="h-5 w-5 text-brand" aria-hidden />
            {t('contentHeading')}
          </h2>
          {content.isPending || content.isFetching ? (
            <p
              role="status"
              className="mt-4 flex items-center gap-2 text-sm text-slate-600"
            >
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              {t('contentLoading')}
            </p>
          ) : content.isError ? (
            <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">
              <p className="font-semibold">{t('contentError')}</p>
              <button
                type="button"
                onClick={() => void content.refetch()}
                className="mt-3 inline-flex min-h-10 items-center gap-2 rounded-lg border border-red-300 px-3 py-2 font-bold"
              >
                <RefreshCw className="h-4 w-4" aria-hidden />
                {t('retry')}
              </button>
            </div>
          ) : content.data?.state === 'provided-ended' ? (
            <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950">
              <p className="font-bold">{t('providedEnded')}</p>
              <p className="mt-1 text-sm leading-relaxed">
                {t('providedEndedBody')}
              </p>
            </div>
          ) : content.data?.state === 'ready' ? (
            <>
              <p className="mt-3 font-bold text-slate-900">
                {content.data.title}
              </p>
              {env.enableStoreDeliveryTicketUi && content.data.delivery?.href ? (
                <div className="mt-4">
                  {/* Ordinary same-origin navigation sends the SIWE cookie; issue only on click. */}
                  <a href={content.data.delivery.href} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-brand-dark">
                    {t('openProtectedDownload')}
                    <ExternalLink className="h-4 w-4" aria-hidden />
                  </a>
                  <p className="mt-2 text-xs leading-relaxed text-slate-500">{t('protectedDownloadCaption')}</p>
                </div>
              ) : null}
              {content.data.kind === 'url' ? (
                <a
                  href={content.data.value}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-xl bg-brand px-5 py-3 text-sm font-bold text-white hover:bg-brand-dark"
                >
                  {t('openContent')}
                  <ExternalLink className="h-4 w-4" aria-hidden />
                </a>
              ) : (
                <pre className="mt-4 max-h-[32rem] overflow-auto whitespace-pre-wrap break-words rounded-xl bg-slate-950 p-4 text-sm leading-relaxed text-slate-100">
                  {content.data.value}
                </pre>
              )}
              {/* 来歴の明示 (2026-08-01 user 裁定): ファイル埋め込みはせず「誰宛の提供か」を
                  表示で示す。スクショ転載にも写り込む抑止 + 出品者の購入記録突き合わせ根拠。 */}
              <div className="mt-4 rounded-xl bg-slate-50 px-4 py-3 text-xs leading-relaxed text-slate-500 ring-1 ring-slate-200/70">
                <p className="font-semibold text-slate-600">
                  {t('provenanceTitle', {
                    wallet: sessionAddress
                      ? `${sessionAddress.slice(0, 6)}…${sessionAddress.slice(-4)}`
                      : '—',
                  })}
                </p>
                <p className="mt-1">
                  {'intentSalt' in content.data ? t('provenanceMeta', {
                    date: content.data.purchasedAt
                      ? new Date(content.data.purchasedAt).toLocaleString(
                          locale === 'en' ? 'en-US' : 'ja-JP',
                        )
                      : '—',
                    id: `${content.data.intentSalt.slice(0, 10)}…`,
                    tx: content.data.txHash
                      ? `${content.data.txHash.slice(0, 10)}…`
                      : '—',
                  }) : env.enableLicenseNftUi ? t('holderProvenance') : null}
                </p>
              </div>
            </>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}

function LibraryPriceBadge({
  priceJpyc,
  payment,
}: {
  priceJpyc: string;
  payment?: unknown;
}) {
  const snapshot = normalizeHostedUsdcPaymentSnapshot(payment);
  return (
    <span className="shrink-0 rounded-full bg-slate-100 px-2 py-1 text-xs font-bold text-slate-700">
      {snapshot
        ? `${formatUnits(BigInt(snapshot.paidAtomic), 6)} USDC · ${snapshot.priceJpyc} JPYC`
        : `${priceJpyc} JPYC`}
    </span>
  );
}

function LibraryPaymentSnapshot({
  priceJpyc,
  payment,
}: {
  priceJpyc: string;
  payment?: unknown;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const locale = useLocale();
  const snapshot = normalizeHostedUsdcPaymentSnapshot(payment);
  if (!snapshot) {
    return <p className="mt-0.5">{priceJpyc} JPYC</p>;
  }
  const quoteDate = new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return (
    <div className="mt-2 rounded-lg bg-blue-50 p-2 text-[11px] text-blue-950 ring-1 ring-blue-100">
      <p className="font-bold">{t('paymentSnapshotHeading')}</p>
      <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
        <dt>{t('paidAmountLabel')}</dt>
        <dd className="text-right font-semibold tabular-nums">
          {formatUnits(BigInt(snapshot.paidAtomic), 6)} USDC
        </dd>
        <dt>{t('productPriceLabel')}</dt>
        <dd className="text-right font-semibold tabular-nums">
          {snapshot.priceJpyc} JPYC
        </dd>
        <dt>{t('paymentRailLabel')}</dt>
        <dd className="text-right font-semibold">USDC · Base (8453)</dd>
        <dt>{t('quoteRateLabel')}</dt>
        <dd className="text-right font-semibold tabular-nums">
          {t('quoteRateValue', {
            rate: formatUnits(BigInt(snapshot.quote.rateScaled), 6),
          })}
        </dd>
        <dt>{t('quoteFetchedLabel')}</dt>
        <dd className="text-right font-semibold">
          {quoteDate.format(snapshot.quote.rateFetchedAt)}
        </dd>
        <dt>{t('quoteExpiryLabel')}</dt>
        <dd className="text-right font-semibold">
          {quoteDate.format(snapshot.quote.fxQuoteExpiresAt)}
        </dd>
        <dt>{t('quoteRoundingLabel')}</dt>
        <dd className="text-right font-semibold">{t('quoteRoundingCeil')}</dd>
      </dl>
    </div>
  );
}


type HeldLicense = {
  resourceId: string;
  title: string;
  license: StoreLicenseSummary;
  nft: StoreLicenseProof;
  entitled: boolean | null;
  basis: 'purchase' | 'holder' | null;
  state: 'ready' | 'provided-ended';
};

// サインイン済みの親からのみ mount する。取得とページングの障害を購入履歴へ波及させない。
function ReceivedLicenses({ sessionAddress, refreshSession, onOpen }: {
  sessionAddress: string;
  refreshSession: () => unknown;
  onOpen: (resourceId: string) => void;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const held = useInfiniteQuery({
    queryKey: ['store', 'library-holders', sessionAddress],
    queryFn: ({ pageParam }) => refreshOn401(
      requestStoreJson<{ ok: true; items: HeldLicense[]; nextCursor: string | null }>(
        `/api/store/library?source=holders${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        sessionAddress,
      ),
      refreshSession,
    ),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
  });
  const items = held.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section aria-labelledby="creator-store-received-heading" className="mt-6 rounded-3xl border border-slate-200 bg-white p-5 sm:p-7">
      <h2 id="creator-store-received-heading" className="text-lg font-bold text-slate-900">{t('receivedHeading')}</h2>
      <p className="mt-2 text-sm text-slate-700">{t('receivedIntro')}</p>
      {held.isPending ? <p role="status" className="mt-3 text-sm text-slate-600">{t('loading')}</p> : null}
      {held.isError ? <div role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-900">
        <p>{t('receivedLoadError')}</p>
        <button type="button" onClick={() => void (held.isFetchNextPageError ? held.fetchNextPage() : held.refetch())} className="mt-2 min-h-11 rounded-lg border border-red-300 px-3 py-2 font-semibold">{t('retry')}</button>
      </div> : null}
      {!held.isPending && !held.isError && items.length === 0 ? <p className="mt-3 text-sm text-slate-600">{t('receivedEmpty')}</p> : null}
      <ul className="mt-3 space-y-3">
        {items.map((item) => <li key={item.resourceId} className="rounded-xl border border-slate-200 p-4">
          <h3 className="font-bold text-slate-900">{item.title}</h3>
          <CreatorStoreLicenseNftState nft={item.nft} entitled={item.entitled} basis={item.basis} chainId={item.license.tokenChainId} received />
          {item.state === 'provided-ended' ? <p className="mt-2 text-sm text-amber-900">{t('providedEnded')}</p> : <button type="button" disabled={item.entitled !== true} onClick={() => onOpen(item.resourceId)} className="mt-3 min-h-11 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{t('openLicense')}</button>}
        </li>)}
      </ul>
      {held.hasNextPage ? <button type="button" disabled={held.isFetchingNextPage} onClick={() => void held.fetchNextPage()} className="mt-4 min-h-11 rounded-xl border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 disabled:opacity-50">{t(held.isFetchingNextPage ? 'loadingMore' : 'loadMore')}</button> : null}
    </section>
  );
}
