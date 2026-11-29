// 運営 (OpenPay 自社) 専用: a1 利用料の収益確認 + freee 用 CSV + 期間照合。
// SIWE で識別した wallet が ADMIN_WALLETS に載り、鍵の署名 (EOA) で作ったセッションの場合のみ (二段: requireSession → isAdminSession)。
// GET ?format=freee|csv → 収入の生データ CSV (税理士提出/ freee 取込)。それ以外 → JSON (合計/期間別/入金一覧/照合)。
// 設計: docs/plans/admin-billing-revenue.md。
import { NextResponse } from 'next/server';
import { requireSession } from '../../../auth/siwe/_session';
import { isAdminSession } from '@/lib/adminAuth';
import {
  getFeeRevenueEvents,
  summarizeRevenue,
  loadReconciliation,
} from '@/lib/feeRevenue';
import { toFeeRevenueCsv } from '@/lib/feeRevenueCsv';
import { IMAGE_LIBRARY_WALLET_HEADER } from '@/lib/images/library';
import { previousPeriod } from '@/lib/feeGate';
import { logger } from '@/lib/logger';
import { clientIp, hashIpBucket } from '@/lib/net/ipHash';
import { checkIpRateLimit } from '@/lib/relay/relayGuards';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

export async function GET(req: Request): Promise<NextResponse> {
  // 連打を session/収益 KV 読取へ波及させない。limiter の KV 障害は既存 helper が fail-open。
  if (!(await checkIpRateLimit('admin-billing-revenue', hashIpBucket(clientIp(req)), 30, 60))) {
    return NextResponse.json(
      { error: 'rate_limited' },
      { status: 429, headers: { 'Retry-After': '60' } },
    );
  }
  const session = await requireSession();
  if (!session.ok) return session.response;
  if (!isAdminSession(session)) {
    // 無料 SIWE session の拒否連打を Sentry quota 消費へ波及させない。
    // signer を残すと、許可リストの運営者が EOA でないセッション (古い・スマートウォレット) で断られたのか分かる。
    logger.info('admin.billing.forbidden', { wallet: session.address, signer: session.signer ?? null });
    return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 });
  }

  const events = await getFeeRevenueEvents();
  const format = new URL(req.url).searchParams.get('format');

  // 生データ CSV (収入があった事実 = 税理士へ・freee 取込にも)。
  if (format === 'freee' || format === 'csv') {
    return new NextResponse(toFeeRevenueCsv(events), {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="openpay-fee-revenue.csv"',
        'cache-control': 'no-store',
      },
    });
  }

  // 画面 (AdminBillingView) は、query の key に使ったセッションのアドレスを header で送る (画像の一覧・削除と同じ
  // x-openpay-wallet)。cookie の本人と違えば収益を返さない: 別のタブで運営者がサインインした後、古い画面
  // (/me がまだ前の人を返している) の取得が共有の cookie で通ると、運営者でない前の人の key の cache に収益が入り、
  // その人に戻った後も取り直しの前に描かれる。header の無い要求 (CSV のリンク・直接の呼び出し) は今までどおり。
  const screenWallet = req.headers.get(IMAGE_LIBRARY_WALLET_HEADER);
  if (screenWallet !== null && screenWallet.trim().toLowerCase() !== session.address.toLowerCase()) {
    return NextResponse.json(
      { ok: false, error: 'session_mismatch' },
      { status: 401, headers: { 'cache-control': 'private, no-store' } },
    );
  }

  const summary = summarizeRevenue(events);
  const period = previousPeriod(Date.now());
  const reconciliation = await loadReconciliation(period, events);

  // 運営者だけが見る収益 (店ごとの入金・照合)。CSV の応答と同じく、共有の cache にもブラウザの cache にも残さない。
  return NextResponse.json({
    ok: true,
    totalWei: summary.totalWei.toString(),
    count: summary.count,
    byBilledPeriod: summary.byBilledPeriod.map((b) => ({
      period: b.period,
      count: b.count,
      feeWei: b.feeWei.toString(),
    })),
    byPaymentMonth: summary.byPaymentMonth.map((b) => ({
      month: b.month,
      count: b.count,
      feeWei: b.feeWei.toString(),
    })),
    reconciliation: {
      period,
      rows: reconciliation.map((r) => ({
        merchant: r.merchant,
        billedFeeWei: r.billedFeeWei.toString(),
        paid: r.paid,
        txHash: r.txHash,
        paidAtMs: r.paidAtMs,
      })),
    },
    payments: events, // 新しい順 (LPUSH 先頭)
  }, { headers: { 'cache-control': 'private, no-store' } });
}
