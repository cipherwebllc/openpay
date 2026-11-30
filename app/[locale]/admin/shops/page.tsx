// 運営 (OpenPay 自社) 専用: AI 向けのお店の検索の掲載の枠を見て、まとめて外す・戻す画面 (外部の監査 M-05)。
// 中身は AdminShopsDelistView (client) に委譲。外す・戻す可否は API 側 (SIWE + ADMIN_WALLETS) が決め、運営でない
// ウォレットには「権限がない」を出す。noindex。ナビからは張らない (/admin/store と同じ)。

import type { Metadata } from 'next';
import { AppShell } from '@/components/AppShell';
import { AdminShopsDelistView } from '@/components/AdminShopsDelistView';

export const metadata: Metadata = {
  title: 'Admin · OpenPay AI shop search listings',
  robots: { index: false, follow: false },
};

export default function AdminShopsPage() {
  return (
    <AppShell>
      <div className="mx-auto w-full max-w-3xl px-4 py-6">
        <AdminShopsDelistView />
      </div>
    </AppShell>
  );
}
