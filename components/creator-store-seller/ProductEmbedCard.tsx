'use client';

// 販売中の商品を、出品者のサイトに貼るカードの HTML にする折りたたみ (lib/storeEmbedCard.ts)。
// 中身 (合計・HTML・見本・コピー) は開いている間だけ描く子が作る (素の <details> は閉じていても子を作るので、
// そのままだと一覧を開いただけで全商品の画像を読み、合計と HTML を作る)。閉じると子の状態 (価格の切り替え・
// コピーの結果) も消える。見本は、コピーする HTML の文字列そのものを描く (見本と貼ったカードがずれない)。

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, Copy } from 'lucide-react';
import { groupDecimalString } from '@/lib/format';
import { hostedPurchaseTotalJpyc } from '@/lib/store/purchaseTotal';
import { isStoreEmbedCardUrl, storeEmbedCardHtml } from '@/lib/storeEmbedCard';
import { copyText } from './ProductShareButton';

type ProductEmbedCardProps = {
  /** 「シェア用リンクをコピー」と同じ商品ページの URL。 */
  url: string;
  title: string;
  imageUrl?: string;
  emoji?: string;
  priceJpyc: string;
  usdcEnabled: boolean;
};

/** 最後にコピーを試した HTML と結果。表示中の HTML と同じときだけ出す (価格の切り替えで HTML が変われば消える)。 */
type CopyAttempt = { html: string; ok: boolean };

export function ProductEmbedCard(props: ProductEmbedCardProps) {
  const t = useTranslations('CreatorStoreSeller.embedCard');
  const [open, setOpen] = useState(false);

  if (!isStoreEmbedCardUrl(props.url)) return null;

  return (
    <details
      className="group/embed mt-3 rounded-lg border border-slate-200"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between px-3 text-xs font-semibold text-slate-700 [&::-webkit-details-marker]:hidden">
        {t('title')}
        <ChevronDown
          className="h-4 w-4 text-slate-500 transition-transform group-open/embed:rotate-180 motion-reduce:transition-none"
          aria-hidden
        />
      </summary>
      {open ? <ProductEmbedCardBody {...props} /> : null}
    </details>
  );
}

function ProductEmbedCardBody({ url, title, imageUrl, emoji, priceJpyc, usdcEnabled }: ProductEmbedCardProps) {
  const t = useTranslations('CreatorStoreSeller.embedCard');
  const textareaId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [showPrice, setShowPrice] = useState(true);
  const [attempt, setAttempt] = useState<CopyAttempt | null>(null);

  const totalLabel = useMemo(
    // 合計は購入者が払う額 (/store のカード・公開 API の totalJpyc・OG カードと同じ単一の式)。
    () => (showPrice ? t('cardPrice', { total: groupDecimalString(hostedPurchaseTotalJpyc(priceJpyc)) }) : undefined),
    [showPrice, priceJpyc, t],
  );
  const usdcLabel = usdcEnabled ? t('cardUsdc') : undefined;
  const ctaLabel = t('cardCta');
  const html = useMemo(
    () => storeEmbedCardHtml({ url, title, imageUrl, emoji, totalLabel, usdcLabel, ctaLabel }),
    [url, title, imageUrl, emoji, totalLabel, usdcLabel, ctaLabel],
  );
  const shown = attempt !== null && attempt.html === html ? attempt : null;

  // コピーの試行の番号。続けて押したとき、後から届いた前の試行の結果で、最新の試行の結果 (表示・focus) を上書きしない。
  const latestCopy = useRef(0);
  const copy = async (value: string) => {
    latestCopy.current += 1;
    const id = latestCopy.current;
    const ok = await copyText(value);
    if (id !== latestCopy.current) return;
    setAttempt({ html: value, ok });
  };
  useEffect(() => {
    if (attempt === null) return;
    if (!attempt.ok) {
      // コピーできない環境でも手で写せるよう、欄を選んだ状態にする。試すたびに 1 回だけ。結果が届く前に価格を
      // 切り替えていたら、欄の HTML は試したものと違うので動かさない (切り替えた checkbox から focus を奪わない)。
      if (textareaRef.current?.value === attempt.html) textareaRef.current.focus();
      return;
    }
    // 「コピーしました」は少しのあいだだけ出す (試すたびに attempt が新しくなり、時間も数え直す)。
    const timeout = window.setTimeout(() => setAttempt(null), 1500);
    return () => window.clearTimeout(timeout);
  }, [attempt]);

  if (html === null) return null;

  return (
    <div className="space-y-3 border-t border-slate-200 p-3">
      <p className="text-xs leading-relaxed text-slate-600">{t('note')}</p>
      <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-700">
        <input type="checkbox" checked={showPrice} onChange={(event) => setShowPrice(event.target.checked)} />
        <span>{t('showPrice')}</span>
      </label>
      <div>
        <p className="text-xs font-semibold text-slate-600">{t('previewLabel')}</p>
        <div
          data-embed-card-preview
          className="mt-2 rounded-lg bg-slate-50 p-3"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void copy(html)}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:border-brand hover:text-brand"
        >
          <Copy className="h-3.5 w-3.5" aria-hidden />
          {t('copyHtml')}
        </button>
        <p role="status" className="text-xs font-medium text-slate-600">
          {shown === null ? '' : shown.ok ? t('copied') : t('copyFailed')}
        </p>
      </div>
      <div>
        <label htmlFor={textareaId} className="text-xs font-semibold text-slate-600">
          {t('htmlLabel')}
        </label>
        <textarea
          ref={textareaRef}
          id={textareaId}
          readOnly
          rows={4}
          value={html}
          onFocus={(event) => event.currentTarget.select()}
          className="mt-1 block w-full rounded-lg border border-slate-200 bg-white p-2 font-mono text-xs text-slate-700"
        />
      </div>
    </div>
  );
}
