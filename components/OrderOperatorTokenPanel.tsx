'use client';

// オーナー (受取ウォレットで SIWE 済み) が「受注閲覧トークン」を発行/再発行/取消するパネル。
// 発行したトークンを /orders/{kitchen,hall,pickup}?t=<token> リンクとして店員端末に配る。トークンは
// 閲覧+進捗操作のみで送金不可 (資金鍵なし) → 店員に売上を抜かれない。enableOrderToken 時のみ表示。
// 設計: plans/restaurant-pos-roadmap.md Phase 5。

import { useState } from 'react';
import { useTranslations, useLocale } from 'next-intl';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, RefreshCw, Trash2 } from 'lucide-react';
import { env } from '@/lib/env';
import { forgetLastLoaded } from '@/lib/orderOwnerRequest';
import { isOrderTokenLike } from '@/lib/orderToken';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';

export function OrderOperatorTokenPanel({
  sessionAddress,
  onSessionLost,
}: {
  sessionAddress: string | null | undefined;
  /** サインイン中の本人が替わった・切れた (401)。親が /me を取り直し、画面の表示を実際の本人に合わせる。 */
  onSessionLost: () => void;
}) {
  const t = useTranslations('OrderToken');
  const locale = useLocale();
  const qc = useQueryClient();
  const key = ['order-token', sessionAddress] as const;
  const [copied, setCopied] = useState<string | null>(null);

  // 本人 (wallet) を付けて呼ぶ (server がサインイン中の本人と照合する)。
  const requestToken = async (method: 'GET' | 'POST' | 'DELETE', wallet: string | null | undefined, query = '') => {
    const res = await fetch(`/api/order/token${query}`, { method, headers: screenWalletHeaders(wallet) });
    if (res.status === 401) {
      forgetLastLoaded(qc, wallet);
      onSessionLost();
    }
    if (!res.ok) throw Object.assign(new Error(`http_${res.status}`), { status: res.status });
    return res;
  };
  // 未発行 (null) と、読めない返事を区別する (読めないだけのときに「発行」を出さない)。
  const readToken = async (res: Response) => {
    const { token } = (await res.json()) as { token?: unknown };
    if (token === null || isOrderTokenLike(token)) return token;
    throw new Error('invalid_response');
  };
  const tokenQ = useQuery({
    queryKey: key,
    enabled: Boolean(sessionAddress),
    queryFn: async () => readToken(await requestToken('GET', sessionAddress)),
    // 401 はやり直しても変わらない (やり直すたびに親の /me の取り直しも始めからになる)。ほかは TanStack Query の既定と同じ 3 回。
    retry: (count, error) => (error as { status?: number }).status !== 401 && count < 3,
  });
  type Wallet = string | null | undefined;
  // 操作で前のリンクは使えなくなる。このタブで店員用リンクの画面を開いていたときの一覧を残さない。前のトークンは分からないこともある
  // (取得に失敗している・操作の間に取り直した) ので、店員用リンクで取得した一覧を全部消す (途中の取得が後から届いて戻さないように、先に止める)。
  const dropStaffLists = async () => {
    const byLink = {
      predicate: ({ queryKey: [name, scope] }: { queryKey: readonly unknown[] }) =>
        (name === 'order-feed' || name === 'order-calls') && isOrderTokenLike(scope),
    };
    await qc.cancelQueries(byLink);
    for (const { queryKey } of qc.getQueryCache().findAll(byLink)) forgetLastLoaded(qc, queryKey[1] as string);
  };
  const shownAt = (wallet: Wallet) => qc.getQueryState(['order-token', wallet])?.dataUpdatedAt;
  // next = 返事で分かった今のリンク (null = 無し)。取り直しに失敗しても出せるように、そのまま画面に出す。ただし、操作の間に表示が
  // 変わっていたら (後の操作が先に済んだ・401 で消した) 古い返事なので使わない。分からない (undefined) ときと同じく、前のリンクを
  // 出し続けずに取り直して確かめる。
  const settle = async (wallet: Wallet, next: string | null | undefined, startedAt: number | undefined) => {
    const queryKey = ['order-token', wallet];
    if (next === undefined || shownAt(wallet) !== startedAt) return void qc.resetQueries({ queryKey });
    await qc.cancelQueries({ queryKey }); // 先に送った取得が後から届いて、前のリンクに戻さない
    qc.setQueryData(queryKey, next);
    void qc.invalidateQueries({ queryKey }); // 返事を待つ間に別の端末で替えていることもあるので、確かめ直す
  };
  // 失敗の返事でも、server では済んでいることがある (返事だけが届かなかった)。
  const settleFailed = async (error: unknown, wallet: Wallet) => {
    if ((error as { status?: number }).status === 401) return;
    await dropStaffLists();
    await settle(wallet, undefined, undefined);
  };
  // networkMode 'always': 通信が切れている間の操作を、つながったときに送らない (後から今のリンクを無効にしない)。
  const issue = useMutation({
    networkMode: 'always',
    onMutate: ({ wallet }) => shownAt(wallet),
    // rotate でない「発行」は、既にリンクがあれば server がそれを返す (別の端末で発行済みのリンクを無効にしない)。
    mutationFn: async ({ wallet, rotate }: { wallet: Wallet; rotate: boolean }) => {
      const res = await requestToken('POST', wallet, rotate ? '' : '?ifNone=1');
      await dropStaffLists();
      // 本文を読めなくても操作は済んでいる。失敗と案内すると、押し直して新しいリンクまで無効にする。
      return (await readToken(res).catch(() => undefined)) ?? undefined;
    },
    onSuccess: (next, { wallet }, startedAt) => settle(wallet, next, startedAt),
    onError: (error, { wallet }) => settleFailed(error, wallet),
  });
  const revoke = useMutation({
    networkMode: 'always',
    onMutate: shownAt,
    mutationFn: async (wallet: Wallet) => {
      await requestToken('DELETE', wallet);
      await dropStaffLists();
    },
    onSuccess: (_, wallet, startedAt) => settle(wallet, null, startedAt),
    onError: settleFailed,
  });
  const busy = issue.isPending || revoke.isPending;

  const token = tokenQ.data ?? null;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const pickupEnabled =
    env.enableOrderFulfillment && env.enableOrderRelay && env.enableOrderPickup;
  const linkModes: Array<'kitchen' | 'hall' | 'pickup'> = ['kitchen', 'hall'];
  if (pickupEnabled) linkModes.push('pickup');
  const linkFor = (mode: 'kitchen' | 'hall' | 'pickup') =>
    `${origin}/${locale}/orders/${mode}?t=${token ?? ''}`;
  const copy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500);
    } catch {
      /* clipboard 不可 (権限/非セキュアコンテキスト) は無視 — 入力欄から手動コピー可 */
    }
  };

  return (
    <details className="rounded-2xl border border-slate-200 bg-white px-4 py-3">
      <summary className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-slate-700">
        <KeyRound className="h-4 w-4" aria-hidden /> {t('heading')}
      </summary>
      <div className="mt-2 space-y-2">
        <p className="text-xs text-slate-500">{t('description')}</p>
        {(tokenQ.isError || tokenQ.isPaused) && (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs text-red-600">{t('loadError')}</p>
            <button
              type="button"
              onClick={() => void tokenQ.refetch()}
              disabled={tokenQ.isFetching}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-brand hover:text-brand disabled:opacity-50"
            >
              {t('reload')}
            </button>
          </div>
        )}

        {token ? (
          <>
            <div className="flex flex-col gap-1.5">
              {linkModes.map((m) => (
                <div key={m}>
                  <div className="flex items-center gap-2">
                    <span className="w-24 shrink-0 text-xs text-slate-500">{t(m)}</span>
                    <input
                      readOnly
                      value={linkFor(m)}
                      aria-label={t(m)}
                      onFocus={(e) => e.currentTarget.select()}
                      className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-xs text-slate-700"
                    />
                    <button
                      type="button"
                      onClick={() => copy(m, linkFor(m))}
                      className="flex shrink-0 items-center gap-1 rounded-lg bg-brand px-2 py-1 text-xs font-semibold text-white hover:bg-brand-dark"
                    >
                      {copied === m ? (
                        <Check className="h-3.5 w-3.5" aria-hidden />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden />
                      )}
                      {t('copy')}
                    </button>
                  </div>
                  {m === 'pickup' ? (
                    <p className="ml-24 mt-1 pl-2 text-[11px] text-slate-500">
                      {t('pickupDescription')}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
            <p className="text-[11px] text-amber-700">{t('shareWarning')}</p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => issue.mutate({ wallet: sessionAddress, rotate: true })}
                disabled={busy}
                className="flex items-center gap-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:border-brand hover:text-brand disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden /> {t('rotate')}
              </button>
              <button
                type="button"
                onClick={() => revoke.mutate(sessionAddress)}
                disabled={busy}
                className="flex items-center gap-1 rounded-lg border border-red-300 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden /> {t('revoke')}
              </button>
            </div>
          </>
        ) : tokenQ.isFetching && !busy ? (
          <p className="text-xs text-slate-500">{t('loading')}</p>
        ) : tokenQ.isSuccess && !tokenQ.isPaused ? (
          // 未発行と確かめられたときだけ出す (取得できていないだけのときに押せると、使っているリンクが替わる)。
          <button
            type="button"
            onClick={() => issue.mutate({ wallet: sessionAddress, rotate: false })}
            disabled={busy}
            className="flex items-center gap-1 rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-dark disabled:opacity-50"
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden /> {issue.isPending ? t('issuing') : t('issue')}
          </button>
        ) : null}
        {/* 最後に押した操作の失敗だけを出す。 */}
        {(issue.submittedAt > revoke.submittedAt ? issue : revoke).isError && <p className="text-xs text-red-600">{t('opError')}</p>}
      </div>
    </details>
  );
}
