'use client';

// SIWE で束縛された購入済みライブラリ。購入一覧と content の query key には必ず
// sessionAddress を含め、別 wallet の購入情報を React Query cache から再利用しない。
// 1 商品 = 1 行・操作は 1 つ。中身はその行の下に開き、細かい記録は「購入の詳細」に畳む。

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useInfiniteQuery } from '@tanstack/react-query';
import { env } from '@/lib/env';
import { licenseNftState } from '@/lib/licenseUi';
import { CreatorStoreLicenseNftState } from '@/components/CreatorStoreLicenseNftState';
import { useSiweSession } from '@/hooks/useSiweSession';
import { useStoreCacheScope } from '@/hooks/useStoreCacheScope';
import {
  fetchHeldLicenses,
  fetchPurchases,
  isSignedOutError,
  refreshOn401,
  type HeldLicense,
  type LibraryItem,
} from '@/components/creator-store-library/api';
import { quietButton } from '@/components/creator-store-library/styles';
import { LibraryRow } from '@/components/creator-store-library/LibraryRow';
import { keepFocus } from '@/components/creator-store-library/keepFocus';
import { LibraryContent } from '@/components/creator-store-library/LibraryContent';
import { DetailsFold, PurchaseRecord } from '@/components/creator-store-library/PurchaseDetails';

// ログインの欄 (ウォレットの一覧を含む) は、サインイン済みの人には要らないので、出すときだけ読み込む。
const SignInGate = dynamic(() => import('@/components/SignInGate').then((m) => m.SignInGate), { ssr: false, loading: GateLoading });

const RECEIVED_ID = 'creator-store-received-heading';
const surface = 'overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-card';

/** 開いている行。開いたときのウォレット (owner) と一緒に持つ。 */
type Selection = { owner: string; list: 'purchases' | 'holders'; resourceId: string; contentRevision: number; openId: number };

export function CreatorStoreLibrary({ source = 'purchases' }: { source?: 'purchases' | 'holders' }) {
  if (!env.enableCreatorStoreUi) return null;
  return <EnabledCreatorStoreLibrary source={source} />;
}

function EnabledCreatorStoreLibrary({ source }: { source: 'purchases' | 'holders' }) {
  const t = useTranslations('CreatorStoreLibrary');
  const { isSignedIn, mismatch, signInLastKnown, signInCheck, sessionAddress, refreshSession } = useSiweSession();
  useStoreCacheScope(sessionAddress);
  // useStoreCacheScope は、本人が替わった直後の effect で store の cache を捨てる。一覧を同じ描画で mount すると、
  // 始めたばかりの取得まで捨てられて読み込み中のまま止まるので、捨て終わった次の描画で mount する。
  const signedInAddress = isSignedIn ? sessionAddress : null;
  const [readyAddress, setReadyAddress] = useState<string | null>(null);
  useEffect(() => setReadyAddress(signedInAddress), [signedInAddress]);
  // ウォレットを替えてサインインし直したとき、前のウォレットの選択で content を読みに行かない (2026-12 の監査 R2-L-07)。
  // owner が違う選択は、描画で無いものとして扱う (元のウォレットに戻れば、その選択に戻る)。
  const [selection, setSelection] = useState<Selection | null>(null);
  // ログインの欄を一度出したら、サインインするまで出したままにする。欄の中で接続を押すとウォレットの状態が
  // 「接続中」になり、骨組みに替えると、選んでいたウォレットの一覧・接続の失敗の文・focus が消える。
  const [gateShown, setGateShown] = useState(false);
  const showGate = !isSignedIn && (gateShown || signInLastKnown === 'settled');
  useEffect(() => setGateShown(showGate), [showGate]);

  // 確認の失敗も、やり直しの間は出したままにする (押したボタンと focus を消さない)。
  const [failedShown, setFailedShown] = useState(false);
  const showFailed = !isSignedIn && !showGate && (signInLastKnown === 'failed' || (failedShown && signInLastKnown === 'resolving'));
  useEffect(() => setFailedShown(showFailed), [showFailed]);
  const heading = useRef<HTMLHeadingElement>(null);

  let body: ReactNode;
  if (signedInAddress) {
    body = readyAddress === signedInAddress ? (
      <SignedInLibrary
        key={signedInAddress}
        source={source}
        sessionAddress={signedInAddress}
        refreshSession={refreshSession}
        selection={selection?.owner === signedInAddress ? selection : null}
        onSelect={(next) => setSelection(next && { owner: signedInAddress, ...next })}
      />
    ) : <ListSkeleton label={t('loading')} className="mt-6" />;
  } else if (showGate) {
    body = (
      <SignInGate
        // ウォレットの一覧 (ConnectButton) も、枠の中央に揃える。
        className={`mt-6 px-5 py-10 text-center [text-wrap:balance] [&_.flex-wrap]:justify-center ${surface}`}
        prompt={t(mismatch ? 'mismatchPrompt' : 'signInPrompt')}
        statement={t('signInStatement')}
        cta={t(mismatch ? 'reSignIn' : 'signIn')}
        connectHint={null}
        errorText={t('signInError')}
      />
    );
  } else if (showFailed) {
    body = (
      <ErrorNotice
        className="mt-6"
        text={t('sessionError')}
        busy={signInLastKnown === 'resolving' || signInCheck === 'resolving'}
        onRetry={() => keepFocus(Promise.resolve(refreshSession()), () => heading.current)}
      />
    );
  } else {
    // セッションの確認中・ウォレットの復元中。ログインの欄を一瞬だけ見せない。
    body = <ListSkeleton label={t('checkingSession')} className="mt-6" />;
  }

  return (
    <div>
      <h1 ref={heading} tabIndex={-1} className="text-2xl font-bold outline-none text-slate-900">{t('heading')}</h1>
      {isSignedIn ? <p className="mt-1 text-sm leading-relaxed text-slate-600">{t('intro')}</p> : null}
      {body}
    </div>
  );
}

function SignedInLibrary({ source, sessionAddress, refreshSession, selection, onSelect }: {
  source: 'purchases' | 'holders';
  sessionAddress: string;
  refreshSession: () => unknown;
  selection: Selection | null;
  onSelect: (next: Omit<Selection, 'owner'> | null) => void;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const locale = useLocale();
  // 利用者が開く・版を替えるたびに新しい番号を付け、内容を読み直す (開くたびに所有権を確かめ、前の中身を出さない)。
  // 開いたまま受け取りの欄から購入の行へ移るときは、同じ番号のまま (読んでいる本文を消さない)。
  const openCount = useRef(selection?.openId ?? 0);
  const select = (next: Omit<Selection, 'owner' | 'openId'> | null) => {
    if (next) openCount.current += 1;
    onSelect(next && { ...next, openId: openCount.current });
  };
  const purchases = useInfiniteQuery({
    queryKey: ['store', 'library', sessionAddress],
    queryFn: ({ pageParam }) => refreshOn401(fetchPurchases(pageParam, sessionAddress), refreshSession),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: (failures, error) => failures < 1 && !isSignedOutError(error),
  });
  // 受け取ったライセンス。取得とページングの障害を購入履歴へ波及させない (別の query・別の欄)。
  const held = useInfiniteQuery({
    queryKey: ['store', 'library-holders', sessionAddress],
    queryFn: ({ pageParam }) => refreshOn401(fetchHeldLicenses(pageParam, sessionAddress), refreshSession),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    enabled: env.enableLicenseNftUi,
  });

  const items = (purchases.data?.pages.flatMap((page) => page.items) ?? []).filter((item) => env.enableLicenseNftUi || item.productKind !== 'license');
  // 受け取りの一覧は、自分で買ったライセンスも返す (server は今の保有だけを見る)。購入の行で使えると分かったものは二重に
  // 出さない。手放したと分かったものも出さない (取り直していない受け取りの一覧から「開く」で戻って来ないように)。
  const settledAsPurchase = new Set(items.filter((item) => item.entitled === true || isNotHeld(item)).map((item) => item.resourceId));
  const heldItems = (held.data?.pages.flatMap((page) => page.items) ?? []).filter((item) => !settledAsPurchase.has(item.resourceId));
  // 受け取りの欄で開いた後に、続きの購入の一覧から同じ商品が見つかったら、開いたまま購入の行へ移す。
  const movedToPurchase = selection?.list === 'holders' && settledAsPurchase.has(selection.resourceId);
  const isOpen = (list: Selection['list'], resourceId: string) => selection?.resourceId === resourceId
    && (movedToPurchase ? 'purchases' : selection.list) === list;
  useEffect(() => {
    if (movedToPurchase && selection) onSelect({ ...selection, list: 'purchases' });
  });
  const holdersFirst = source === 'holders';
  // 受け取りの一覧は、持っていなくても「続き」を返す (server が登録済みの商品を少しずつ調べる)。その間は欄を出さず
  // 「探す」の 1 行だけ。受け取りを見に来た人 (source=holders) には、欄の中に出す。
  const enabled = env.enableLicenseNftUi;
  // 取得中 (通信が切れて待っている間も含む)。同じ query の取得を重ねると、先の取得が捨てられる。
  const purchasesBusy = purchases.fetchStatus !== 'idle';
  const heldBusy = held.fetchStatus !== 'idle';
  // 購入の一覧が届くまでは、上の重複が分からないので、受け取りの行を出さない (出した行が後から消えないように)。
  // 一度失敗した後のやり直しは待たない (購入の一覧の障害で、読めている受け取りの行を消さない)。
  const purchasesWaiting = purchases.isPending && purchases.errorUpdateCount === 0;
  const heldWaiting = purchasesWaiting || (held.isPending && held.errorUpdateCount === 0);
  // 初回の失敗をやり直すと query は pending に戻る。その間も欄と「確認中」を残す。
  const heldFailed = held.isError || (held.isPending && held.errorUpdateCount > 0);
  const showReceived = enabled && (holdersFirst || (!purchasesWaiting && (heldItems.length > 0 || heldFailed)));
  const purchasesSection = useRef<HTMLElement>(null);
  const receivedHeading = useRef<HTMLHeadingElement>(null);
  const purchasesList = useRef<HTMLUListElement>(null);
  const heldList = useRef<HTMLUListElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchResult = useRef<HTMLParagraphElement>(null);
  // 押したボタンが消えたとき: 続きを読み込んだなら増えた最初の行へ、最初の取得のやり直しなら「探す」か欄の頭へ。
  const afterHeld = (done: Promise<unknown>) => keepFocus(done, () => (heldItems.length > 0 ? rowButton(heldList.current, heldItems.length) : null) ?? searchButton.current ?? searchResult.current ?? receivedHeading.current ?? purchasesSection.current);
  const afterPurchases = (done: Promise<unknown>) => keepFocus(done, () => (items.length > 0 ? rowButton(purchasesList.current, items.length) : null) ?? purchasesSection.current ?? receivedHeading.current);
  const searchedMore = (held.data?.pages.length ?? 0) > 1;
  const receivedSearch = enabled && !heldWaiting && held.isSuccess && heldItems.length === 0
    ? held.hasNextPage
      ? (
        <button
          ref={searchButton}
          type="button"
          disabled={heldBusy}
          onClick={() => afterHeld(held.fetchNextPage())}
          className="mt-3 min-h-11 text-xs font-medium text-slate-600 underline underline-offset-2 hover:text-slate-900 disabled:opacity-50"
        >
          {t(held.isFetchingNextPage ? 'checking' : searchedMore ? 'receivedSearchMore' : 'receivedSearch')}
        </button>
      )
      : searchedMore || holdersFirst ? <p ref={searchResult} tabIndex={-1} role="status" className="mt-3 text-sm text-slate-600 outline-none">{t('receivedEmpty')}</p> : null
    : null;
  // 購入が 0 件でも、受け取りがあるか分かるまで「まだありません」と言わない (後から入れ替わらないように)。
  const waiting = purchasesWaiting || (items.length === 0 && !purchases.isError && enabled && held.isPending && held.errorUpdateCount === 0);
  // 受け取りだけの人に「購入はありません」を先に見せない。
  const hidePurchases = purchases.isSuccess && items.length === 0 && !purchases.hasNextPage && heldItems.length > 0;

  const received = showReceived ? (
    <section aria-labelledby={RECEIVED_ID} className={holdersFirst || hidePurchases ? 'mt-6' : 'mt-8'}>
      <h2 ref={receivedHeading} tabIndex={-1} id={RECEIVED_ID} className="scroll-mt-24 text-base outline-none font-bold text-slate-900">{t('receivedHeading')}</h2>
      <p className="mt-1 text-xs text-slate-500">{t('receivedIntro')}</p>
      {heldWaiting ? (
        <ListSkeleton label={t('loading')} rows={1} />
      ) : heldItems.length > 0 ? (
        <ul ref={heldList} className={`mt-3 divide-y divide-slate-100 ${surface}`}>
          {heldItems.map((item) => (
            <HeldRow
              key={item.resourceId}
              item={item}
              open={isOpen('holders', item.resourceId)}
              openId={selection?.openId ?? 0}
              onRecheck={(content) => afterHeld(Promise.all([held.refetch(), content]))}
              listBusy={heldBusy}
              onToggle={() => select(isOpen('holders', item.resourceId) ? null : { list: 'holders', resourceId: item.resourceId, contentRevision: 1 })}
              sessionAddress={sessionAddress}
              refreshSession={refreshSession}
            />
          ))}
        </ul>
      ) : receivedSearch}
      {heldFailed || heldItems.length > 0 ? <ListFooter query={held} headingId={RECEIVED_ID} error={t('receivedLoadError')} onAction={afterHeld} /> : null}
    </section>
  ) : null;

  return (
    <>
      {holdersFirst ? received : null}
      {hidePurchases ? null : (
        <section ref={purchasesSection} tabIndex={-1} aria-labelledby="creator-store-purchases-heading" className={`outline-none ${showReceived && holdersFirst ? 'mt-8' : 'mt-6'}`}>
          <div className={showReceived ? 'flex items-center justify-between gap-3' : 'sr-only'}>
            <h2 id="creator-store-purchases-heading" className="text-base font-bold text-slate-900">{t('purchasesHeading')}</h2>
            {!holdersFirst && items.length > 0 && heldItems.length > 0 ? (
              <Link href={`/${locale}/store/library?source=holders#${RECEIVED_ID}`} className="inline-flex min-h-11 items-center text-xs font-medium text-brand underline-offset-2 hover:underline">
                {t('receivedLink')}
              </Link>
            ) : null}
          </div>
          {waiting ? (
            <ListSkeleton label={t('loading')} />
          ) : items.length > 0 ? (
            <ul ref={purchasesList} className={`mt-3 divide-y divide-slate-100 ${surface}`}>
              {items.map((item, index) => (
                <PurchaseRow
                  key={item.resourceId}
                  item={item}
                  revision={isOpen('purchases', item.resourceId) && selection ? selection.contentRevision : null}
                  openId={selection?.openId ?? 0}
                  onSelect={(contentRevision) => select(contentRevision === null ? null : { list: 'purchases', resourceId: item.resourceId, contentRevision })}
                  onRecheck={(content) => keepFocus(Promise.all([purchases.refetch(), content]), () => rowButton(purchasesList.current, index))}
                  listBusy={purchasesBusy}
                  rechecking={purchasesBusy && !purchases.isFetchingNextPage}
                  sessionAddress={sessionAddress}
                  refreshSession={refreshSession}
                />
              ))}
            </ul>
          ) : purchases.isSuccess && !purchases.hasNextPage ? (
            <div className={`mt-3 px-5 py-10 text-center ${surface}`}>
              <p className="text-sm font-semibold text-slate-800">{t('empty')}</p>
              <p className="mx-auto mt-1 max-w-sm text-sm leading-relaxed text-slate-500 [text-wrap:balance]">{t('emptyHint')}</p>
              <Link href={`/${locale}/store`} prefetch={false} className={`mt-4 ${quietButton}`}>{t('browseStore')}</Link>
            </div>
          ) : null}
          <ListFooter query={purchases} error={t('loadError')} onAction={afterPurchases} />
        </section>
      )}
      {holdersFirst ? null : received}
      {showReceived ? null : receivedSearch}
    </>
  );
}

function PurchaseRow({ item, revision, openId, onSelect, onRecheck, listBusy, rechecking, sessionAddress, refreshSession }: {
  item: LibraryItem;
  /** 開いている版。閉じていれば null。 */
  revision: number | null;
  openId: number;
  onSelect: (contentRevision: number | null) => void;
  onRecheck: (content?: Promise<unknown>) => void;
  /** 一覧の取得中 (再確認・続きの読み込み)。同じ query なので、重ねると先の取得が捨てられる。 */
  listBusy: boolean;
  rechecking: boolean;
  sessionAddress: string;
  refreshSession: () => unknown;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const locale = useLocale();
  const isLicense = env.enableLicenseNftUi && item.productKind === 'license';
  const openable = !isLicense || item.entitled === true;
  // 一覧の後に、内容の側で権利を確かめられなかった。詳細で「有効です」と言わない。
  const [rightsUnknown, setRightsUnknown] = useState(false);
  const shown = item.revisions.find((entry) => entry.contentRevision === revision) ?? item;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(shown.purchasedAt);
  return (
    <LibraryRow
      emoji={item.emoji}
      title={item.title}
      meta={`${isLicense ? t('license') : t(`labels.${shown.label}`)} · ${date}`}
      status={isLicense ? licenseStatus(item, t) : null}
      openable={openable}
      open={revision !== null}
      onToggle={() => onSelect(revision === null ? item.contentRevision : null)}
    >
      {item.revisions.length > 1 ? (
        <div role="group" aria-label={t('versions')} className="mb-4 flex flex-wrap items-center gap-2">
          {item.revisions.map((entry) => {
            const current = entry.contentRevision === revision;
            return (
              <button
                key={entry.contentRevision}
                type="button"
                aria-pressed={current}
                onClick={() => { if (!current) onSelect(entry.contentRevision); }}
                className={`min-h-11 rounded-full px-4 text-xs font-semibold transition-colors ${
                  current ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {t('version', { revision: entry.contentRevision })}
              </button>
            );
          })}
        </div>
      ) : null}
      {shown.title !== item.title ? <p className="mb-3 text-sm font-semibold text-slate-900">{shown.title}</p> : null}
      {openable && revision !== null ? (
        <LibraryContent
          key={openId}
          openId={openId}
          resourceId={item.resourceId}
          contentRevision={revision}
          kind={isLicense ? 'license' : 'product'}
          onRecheck={isLicense ? onRecheck : undefined}
          onRightsUnknown={setRightsUnknown}
          listBusy={listBusy}
          sessionAddress={sessionAddress}
          refreshSession={refreshSession}
        />
      ) : isNotHeld(item) ? (
        <p className="text-sm leading-relaxed text-slate-700">{t('notHeld')}</p>
      ) : (
        <div role="status">
          <p className="text-sm leading-relaxed text-slate-700">{t('rightsUnknown')}</p>
          <button type="button" disabled={listBusy} onClick={() => onRecheck()} className={`mt-3 ${quietButton}`}>
            {t(rechecking ? 'checking' : 'recheck')}
          </button>
        </div>
      )}
      <DetailsFold label={t('details')}>
        <PurchaseRecord revision={shown} />
        {isLicense ? <CreatorStoreLicenseNftState nft={item.nft} entitled={openable && rightsUnknown ? null : item.entitled} basis={item.basis} chainId={item.tokenChainId} /> : null}
      </DetailsFold>
    </LibraryRow>
  );
}

function HeldRow({ item, open, openId, onToggle, onRecheck, listBusy, sessionAddress, refreshSession }: {
  item: HeldLicense;
  open: boolean;
  openId: number;
  onToggle: () => void;
  onRecheck: (content?: Promise<unknown>) => void;
  listBusy: boolean;
  sessionAddress: string;
  refreshSession: () => unknown;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const openable = item.state === 'ready' && item.entitled === true;
  return (
    <LibraryRow
      emoji="🔑"
      title={item.title}
      meta={t('license')}
      status={item.state === 'provided-ended' ? t('providedEnded') : null}
      openable={openable}
      open={open}
      onToggle={onToggle}
    >
      {openable ? (
        <LibraryContent key={openId} openId={openId} resourceId={item.resourceId} contentRevision={1} kind="received" onRecheck={onRecheck} listBusy={listBusy} sessionAddress={sessionAddress} refreshSession={refreshSession} />
      ) : (
        <p className="text-sm leading-relaxed text-slate-700">{t(item.state === 'provided-ended' ? 'receivedEndedBody' : 'rightsUnknown')}</p>
      )}
      <DetailsFold label={t('licenseDetails')}>
        <CreatorStoreLicenseNftState nft={item.nft} entitled={item.entitled} basis={item.basis} chainId={item.license.tokenChainId} received />
      </DetailsFold>
    </LibraryRow>
  );
}

/** 手放した (譲渡・焼却) と確かめられたライセンス。 */
const isNotHeld = (item: LibraryItem) => item.entitled === false && item.basis === 'holder';

const rowButton = (list: HTMLElement | null, index: number) => list?.children[index]?.querySelector('button');

/** 行に出す短い状態。普段どおり (発行済みで使える) なら出さない。 */
function licenseStatus(item: LibraryItem, t: ReturnType<typeof useTranslations<'CreatorStoreLibrary'>>): string | null {
  if (isNotHeld(item)) return t('statusNotHeld');
  // 権利を確かめられていないときだけ「確認できません」。譲渡不可は、NFT の状態が不明でも購入記録で使える。
  if (item.entitled !== true) return t('statusUnknown');
  const state = licenseNftState(item.nft, item.entitled, item.basis);
  return state === 'pending' ? t('statusPending') : state === 'repair' ? t('statusRepair') : null;
}

/** 一覧の下: 続きを読むボタン、または失敗の 1 行と再試行。失敗しても、読めている行は消さない。 */
function ListFooter({ query, error, headingId, onAction }: {
  query: {
    isError: boolean;
    isPending: boolean;
    errorUpdateCount: number;
    fetchStatus: 'fetching' | 'paused' | 'idle';
    isFetchNextPageError: boolean;
    isFetchingNextPage: boolean;
    hasNextPage: boolean;
    refetch: () => Promise<unknown>;
    fetchNextPage: () => Promise<unknown>;
  };
  error: string;
  /** 同じ名前のボタンが 2 つ並ぶとき、欄の見出しを名前に足す。 */
  headingId?: string;
  /** 始めた取得を渡す (押したボタンが消えるとき、focus の行き先を用意する)。 */
  onAction: (done: Promise<unknown>) => void;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const id = useId();
  const busy = query.fetchStatus !== 'idle';
  // 初回の失敗をやり直している間 (pending に戻る) も、同じ欄に「確認中」を出す。
  if (query.isError || (query.isPending && query.errorUpdateCount > 0)) {
    return (
      <ErrorNotice
        text={error}
        busy={busy}
        onRetry={() => onAction(query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
      />
    );
  }
  if (!query.hasNextPage) return null;
  return (
    <div className="mt-4 text-center">
      <button type="button" id={id} aria-labelledby={headingId ? `${id} ${headingId}` : undefined} disabled={busy} onClick={() => onAction(query.fetchNextPage())} className={quietButton}>
        {t(query.isFetchingNextPage ? 'loadingMore' : 'loadMore')}
      </button>
    </div>
  );
}

function ErrorNotice({ text, busy, onRetry, className = 'mt-3' }: { text: string; busy: boolean; onRetry: () => void; className?: string }) {
  const t = useTranslations('CreatorStoreLibrary');
  return (
    <div role="alert" className={`flex items-center justify-between gap-3 rounded-2xl bg-red-50 px-4 py-3 ${className}`}>
      <p className="min-w-0 text-sm text-red-900">{text}</p>
      <button type="button" disabled={busy} onClick={onRetry} className={`shrink-0 ${quietButton}`}>
        {t(busy ? 'checking' : 'retry')}
      </button>
    </div>
  );
}

function GateLoading() {
  const t = useTranslations('CreatorStoreLibrary');
  return <ListSkeleton label={t('checkingSession')} className="mt-6" />;
}

/** 読み込み中の骨組み。行と同じ高さにして、届いたときに画面を動かさない。 */
function ListSkeleton({ label, rows = 3, className = 'mt-3' }: { label: string; rows?: number; className?: string }) {
  return (
    <div role="status" className={`divide-y divide-slate-100 ${className} ${surface}`}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} aria-hidden className="flex animate-pulse items-center gap-3 px-4 py-4 motion-reduce:animate-none sm:gap-4 sm:px-5">
          <div className="h-11 w-11 shrink-0 rounded-xl bg-slate-100" />
          <div className="flex-1 space-y-2">
            <div className="h-3.5 w-3/5 rounded bg-slate-100" />
            <div className="h-3 w-2/5 rounded bg-slate-100" />
          </div>
          <div className="h-11 w-16 rounded-xl bg-slate-100" />
        </div>
      ))}
    </div>
  );
}
