// Creator Store の購入済みライブラリ。client flag OFF では page 自体を 404 にし、
// ON のときだけ SIWE client component を描画する。

import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { AppShell } from '@/components/AppShell';
import { CreatorStoreLibrary } from '@/components/CreatorStoreLibrary';
import { env } from '@/lib/env';
import { searchParamsFromNext, type RouteSearch } from '@/lib/url';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'CreatorStoreLibrary' });
  return { title: `${t('heading')} · OpenPay`, robots: { index: false, follow: false } };
}

export default async function CreatorStoreLibraryPage({ searchParams }: { searchParams?: Promise<RouteSearch> }) {
  if (!env.enableCreatorStoreUi) notFound();
  const source = env.enableLicenseNftUi && searchParamsFromNext((await searchParams) ?? {}).get('source') === 'holders'
    ? 'holders' : 'purchases';

  return (
    <AppShell pageHasH1>
      <div className="mx-auto w-full max-w-2xl">
        <CreatorStoreLibrary source={source} />
      </div>
    </AppShell>
  );
}
