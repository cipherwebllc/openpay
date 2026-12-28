'use client';

// 開いた行の中身: 購入 (または保有) した版の内容と、来歴。行を開いたときだけ mount して読む。

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useQuery } from '@tanstack/react-query';
import { Check, Copy, Download, ExternalLink, Loader2 } from 'lucide-react';
import { env } from '@/lib/env';
import { quietButton } from './styles';
import { keepFocus } from './keepFocus';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { fetchOwnedContent, refreshOn401, StoreLibraryRequestError, type StoreContent } from './api';

const primaryLink =
  'inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-brand px-5 text-sm font-semibold text-white transition-colors hover:bg-brand-dark sm:w-auto';
const secondaryLink =
  'inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-50 sm:w-auto';

export function LibraryContent({
  resourceId,
  contentRevision,
  openId,
  kind,
  onRecheck,
  onRightsUnknown,
  listBusy = false,
  sessionAddress,
  refreshSession,
}: {
  resourceId: string;
  contentRevision: number;
  /** 何回目に開いたか。開き直したら別の取得にする (前の確認の結果を使わない)。 */
  openId: number;
  /** received = 受け取ったライセンス。購入の記録は無いので、あるように言わない。 */
  kind: 'product' | 'license' | 'received';
  /** ライセンスの行の状態 (一覧) も取り直す。手放していれば、行の側が理由を出す。内容の取得を渡す (focus は両方の後に見る)。 */
  onRecheck?: (content: Promise<unknown>) => void;
  /** 今、権利を確かめられていないか (true / false) を知らせる。 */
  onRightsUnknown?: (unknown: boolean) => void;
  /** 一覧の取得中。一覧も取り直すやり直しは、終わるまで待つ。 */
  listBusy?: boolean;
  sessionAddress: string;
  refreshSession: () => unknown;
}) {
  const t = useTranslations('CreatorStoreLibrary');
  const content = useQuery({
    queryKey: ['store', 'content', sessionAddress, resourceId, contentRevision, openId],
    // signal を渡し、閉じたら取得をやめる (すぐ開き直したとき、閉じる前の確認の結果を使わない)。
    queryFn: ({ signal }) => refreshOn401(fetchOwnedContent(resourceId, contentRevision, sessionAddress, signal), refreshSession),
    retry: false,
    // 開いている間は読み直さない (読んでいる本文が消えて動かないように)。開き直すと openId が変わるので、
    // 必ず確かめ直す。閉じた後の中身は残さない。
    staleTime: Infinity,
    refetchOnReconnect: false,
    gcTime: 0,
  });
  // 失敗の後のやり直しの間も、読み込み中として見せる (押しても変わらないように見えないため)。
  const loading = content.isPending || content.fetchStatus !== 'idle';

  const failure = content.error instanceof StoreLibraryRequestError ? content.error : null;
  const rightsUnknown = failure?.code === 'license_rights_unknown';
  // やり直しの間は、直前の結果のまま。
  useEffect(() => { if (!loading) onRightsUnknown?.(rightsUnknown); }, [onRightsUnknown, loading, rightsUnknown]);
  const recheckList = !!onRecheck && failure?.status === 404;

  // 開いた中身が画面の外 (下のナビの裏) なら、見える位置まで寄せる。読み終わって高さが変わったときも同じ。
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // jsdom (test) には scrollIntoView が無い。
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [loading]);

  return (
    <div ref={ref} tabIndex={-1} className="outline-none scroll-mb-28 scroll-mt-40">
      {loading ? (
        <p role="status" className="flex min-h-11 items-center gap-2 text-sm text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden />
          {t('contentLoading')}
        </p>
      ) : content.isError ? (
        <div role="alert">
          <p className="text-sm leading-relaxed text-slate-700">
            {/* 404 は、手放した・公開をやめたなど理由を 1 つに決められないので、断定しない。 */}
            {t(kind === 'product' ? 'contentError' : failure?.status === 404 ? 'licenseUnavailable' : rightsUnknown ? 'rightsUnknown' : 'contentError')}
          </p>
          <button
            type="button"
            disabled={recheckList && listBusy}
            onClick={() => {
              const done = content.refetch();
              keepFocus(done, () => ref.current);
              if (recheckList) onRecheck?.(done);
            }}
            className={`mt-3 ${quietButton}`}
          >
            {t('retry')}
          </button>
        </div>
      ) : content.data?.state === 'provided-ended' ? (
        <div>
          <p className="text-sm font-semibold text-slate-900">{t('providedEnded')}</p>
          <p className="mt-1 text-sm leading-relaxed text-slate-600">{t(kind === 'received' ? 'receivedEndedBody' : 'providedEndedBody')}</p>
        </div>
      ) : content.data?.state === 'ready' ? (
        <ReadyBody content={content.data} sessionAddress={sessionAddress} />
      ) : null}
    </div>
  );
}

function ReadyBody({ content, sessionAddress }: { content: Extract<StoreContent, { state: 'ready' }>; sessionAddress: string }) {
  const t = useTranslations('CreatorStoreLibrary');
  const locale = useLocale();
  const ticketHref = env.enableStoreDeliveryTicketUi ? content.delivery?.href : undefined;
  return (
    <>
      {ticketHref ? (
        <div className="mb-4">
          {/* Ordinary same-origin navigation sends the SIWE cookie; issue only on click. */}
          <a href={ticketHref} target="_blank" rel="noopener noreferrer" className={primaryLink}>
            {t('openProtectedDownload')}
            <Download className="h-4 w-4" aria-hidden />
          </a>
          <p className="mt-2 text-xs text-slate-500">{t('protectedDownloadCaption')}</p>
        </div>
      ) : null}
      {content.kind === 'url' ? (
        <a href={content.value} target="_blank" rel="noreferrer noopener" className={ticketHref ? secondaryLink : primaryLink}>
          {t('openContent')}
          <ExternalLink className="h-4 w-4" aria-hidden />
        </a>
      ) : (
        <TextContent value={content.value} buttonClass={ticketHref ? secondaryLink : primaryLink} />
      )}
      {/* 来歴の明示 (2026-08-01 user 裁定): ファイル埋め込みはせず「誰宛の提供か」を
          表示で示す。スクショ転載にも写り込む抑止 + 出品者の購入記録突き合わせ根拠。折りたたまない。 */}
      <p className="mt-4 whitespace-pre-line text-xs leading-relaxed text-slate-500">
        <span className="font-medium text-slate-600">
          {t('provenanceTitle', { wallet: `${sessionAddress.slice(0, 6)}…${sessionAddress.slice(-4)}` })}
        </span>
        <br />
        {'intentSalt' in content
          ? t('provenanceMeta', {
              date: content.purchasedAt
                ? new Date(content.purchasedAt).toLocaleString(locale === 'en' ? 'en-US' : 'ja-JP')
                : '—',
              id: `${content.intentSalt.slice(0, 10)}…`,
              tx: content.txHash ? `${content.txHash.slice(0, 10)}…` : '—',
            })
          : env.enableLicenseNftUi
            ? t('holderProvenance')
            : null}
      </p>
    </>
  );
}

function TextContent({ value, buttonClass }: { value: string; buttonClass: string }) {
  const t = useTranslations('CreatorStoreLibrary');
  const { copied, available, copy } = useCopyToClipboard(undefined, { resetOnAttempt: true });
  const [failed, setFailed] = useState(false);
  // 重ねて押したとき、古い試行の結果で表示を変えない (「コピーしました」と失敗の文を並べない)。
  const attempt = useRef(0);
  const onCopy = async () => {
    const current = ++attempt.current;
    setFailed(false);
    const ok = await copy(value);
    if (current === attempt.current) setFailed(!ok);
  };
  return (
    <div>
      <pre
        tabIndex={0}
        className="max-h-[28rem] overflow-auto whitespace-pre-wrap rounded-xl bg-slate-50 p-4 font-sans text-sm leading-relaxed text-slate-800 ring-1 ring-inset ring-slate-200 [overflow-wrap:anywhere]"
      >
        {value}
      </pre>
      {available ? (
        <button type="button" onClick={() => void onCopy()} className={`mt-3 ${buttonClass}`}>
          <span aria-live="polite">{t(copied ? 'copied' : 'copy')}</span>
          {copied ? <Check className="h-4 w-4" aria-hidden /> : <Copy className="h-4 w-4" aria-hidden />}
        </button>
      ) : null}
      {/* アプリ内ブラウザなどで写せなかったとき。本文は出ているので、手で写せる。 */}
      {failed ? <p role="alert" className="mt-2 text-xs text-slate-600">{t('copyFailed')}</p> : null}
    </div>
  );
}
