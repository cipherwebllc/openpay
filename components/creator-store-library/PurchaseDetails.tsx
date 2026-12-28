'use client';

// 「購入の詳細」(折りたたみ)。普段は要らないが、後で確かめたい記録 (価格・支払い・換算・NFT) をここにまとめる。

import type { ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ChevronDown } from 'lucide-react';
import { formatUnits } from 'viem';
import { normalizeHostedUsdcPaymentSnapshot } from '@/lib/x402/hostedUsdcPurchaseWire';
import type { LibraryRevision } from './api';

export function DetailsFold({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group mt-3 border-t border-slate-100 pt-1">
      <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1 text-xs font-medium text-slate-600 [&::-webkit-details-marker]:hidden">
        {label}
        <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden />
      </summary>
      {children}
    </details>
  );
}

export function PurchaseRecord({ revision }: { revision: LibraryRevision }) {
  const t = useTranslations('CreatorStoreLibrary');
  const locale = useLocale();
  const snapshot = normalizeHostedUsdcPaymentSnapshot(revision.payment);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  const rows: [string, string][] = [
    [t('versionLabel'), String(revision.contentRevision)],
    [t('purchasedAt'), date.format(revision.purchasedAt)],
    [t('productPriceLabel'), `${snapshot?.priceJpyc ?? revision.priceJpyc} JPYC`],
    ...(snapshot
      ? ([
          [t('paidAmountLabel'), `${formatUnits(BigInt(snapshot.paidAtomic), 6)} USDC`],
          [t('paymentRailLabel'), 'USDC · Base (8453)'],
          [t('quoteRateLabel'), t('quoteRateValue', { rate: formatUnits(BigInt(snapshot.quote.rateScaled), 6) })],
          [t('quoteFetchedLabel'), date.format(snapshot.quote.rateFetchedAt)],
          [t('quoteExpiryLabel'), date.format(snapshot.quote.fxQuoteExpiresAt)],
          [t('quoteRoundingLabel'), t('quoteRoundingCeil')],
        ] as [string, string][])
      : []),
  ];
  return (
    <>
      {revision.desc ? (
        <p className="mb-3 whitespace-pre-line text-sm leading-relaxed text-slate-600 [overflow-wrap:anywhere]">{revision.desc}</p>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-xs">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-slate-500">{label}</dt>
            <dd className="tabular-nums text-slate-800">{value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
