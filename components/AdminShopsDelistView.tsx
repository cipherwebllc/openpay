'use client';

// 運営 (OpenPay 自社) 専用: AI 向けのお店の検索の掲載の枠 (上限 500) を見て、選んだお店の掲載をまとめて外す・戻す画面
// (外部の監査 M-05)。API は GET /api/admin/shops・POST /api/admin/shops/delist・relist (DEPLOY_CHECKLIST §16.11)。
// 認可は API 側 (SIWE の EOA の署名 + ADMIN_WALLETS) が決め、client は秘密を持たない。外してもお店のページと注文は
// 止まらない (止まるのは検索への表示だけ)。
// 読み込むのは wagmi の useAccount と useSiweSession だけ (react-query・lib/handle・lib/handleStore を読み込まない:
// AdminStoreTakedownView と同じく、この画面の client の bundle を小さく保つ)。
// 持ち主のアドレスとメモは画面にだけ出し、console には出さない (ブラウザの Sentry が console を拾いうるため)。

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useAccount } from 'wagmi';
import { useSiweSession } from '@/hooks/useSiweSession';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';

// 1 回の要求の件数。API の上限 (lib/handleStore.ts の AGENT_SHOP_ADMIN_BATCH_MAX) と同じ数
// (tests/components/AdminShopsDelistView.test.tsx が一致を確かめる)。
export const ADMIN_SHOPS_BATCH = 25;

export const DELIST_REASONS = ['flood', 'content', 'other'] as const;
type Reason = (typeof DELIST_REASONS)[number];

type ListedShop = {
  handle: string;
  name: string | null;
  itemCount?: number;
  minPrice?: string;
  maxPrice?: string;
  updatedAt?: number;
};

type DelistedShop = {
  handle: string;
  owner: string;
  at: number | null;
  by: string | null;
  reason: Reason | null;
  note: string | null;
  currentlyListed: boolean;
};

type Snapshot = { max: number; count: number; listed: ListedShop[]; delisted: DelistedShop[] };

type Kind = 'delist' | 'relist';
const OUTCOMES: Record<Kind, readonly string[]> = {
  delist: ['delisted', 'marked', 'slot_freed', 'not_found'],
  relist: ['relisted', 'index_full', 'unmarked', 'not_marked'],
};
// 結果の欄で handle を並べない (うまくいった) 種類。
const DONE_OUTCOMES = new Set(['delisted', 'marked', 'slot_freed', 'relisted']);

// 途中で止めた理由。unknown = 応答を読めなかった・503・通信の切断 (外れたか・戻ったか分からない)。
type StopReason = 'signIn' | 'forbidden' | 'rateLimited' | 'unknown' | 'failed';
type RowResult = { handle: string; result: string };
// viewer = 送ったときのサインイン中のウォレット (小文字)。別のウォレットでサインインし直したら出さない。
type RunResult = { viewer: string | null; kind: Kind; rows: RowResult[]; stop: StopReason | null };

type LoadError = 'signIn' | 'forbidden' | 'rateLimited' | 'failed';

function isSnapshot(value: unknown): value is Snapshot & { ok: true } {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.ok === true &&
    typeof v.max === 'number' &&
    typeof v.count === 'number' &&
    Array.isArray(v.listed) &&
    Array.isArray(v.delisted)
  );
}

// 応答の results が、送った handle の順と数に合い、種類が分かるものだけを結果として読む。
// 合わなければ「外れたか分からない」(送り直さず、一覧を読み直して選び直してもらう)。
function readResults(kind: Kind, body: unknown, sent: string[]): RowResult[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const { ok, results } = body as { ok?: unknown; results?: unknown };
  if (ok !== true || !Array.isArray(results) || results.length !== sent.length) return null;
  const rows: RowResult[] = [];
  for (let i = 0; i < sent.length; i++) {
    const r = results[i] as { handle?: unknown; result?: unknown } | null;
    if (!r || r.handle !== sent[i] || typeof r.result !== 'string' || !OUTCOMES[kind].includes(r.result)) return null;
    rows.push({ handle: sent[i], result: r.result });
  }
  return rows;
}

// 200 以外の応答で止める理由。401・403・429・400・413・415 は、API が外す・戻す操作の前に断る応答 (その回は処理して
// いない)。それ以外 (503 storage_unavailable・そのほかの 5xx・200 以外の 2xx など) は、操作が行われたか分からない。
function stopForStatus(status: number): StopReason {
  if (status === 401) return 'signIn';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rateLimited';
  if (status === 400 || status === 413 || status === 415) return 'failed';
  return 'unknown';
}

const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export function AdminShopsDelistView() {
  const t = useTranslations('AdminShops');
  const locale = useLocale();
  const { isConnected } = useAccount();
  const { isSignedIn, isSigningIn, mismatch, signIn, signInError, refreshSession, sessionAddress } = useSiweSession();
  // 一覧と結果は、読んだ・送ったときのサインイン中のウォレットに紐づける。同じタブで別のウォレットにサインインし
  // 直したら、前のウォレットで読んだ一覧 (持ち主・メモ) と結果を出さない。切り替えの前に出した要求の応答も捨てる
  // (viewerRef と比べる)。
  const viewer = isSignedIn && sessionAddress ? sessionAddress.toLowerCase() : null;
  const viewerRef = useRef(viewer);
  viewerRef.current = viewer;
  // 送り始めたときの本人のまま、画面が続いているか。本人が替わる・サインインが切れる・画面を離れると進む: 進んだら送りかけの
  // 操作は続けない (元の本人に戻っても再開しない。cookie が前の本人のままだと、API の照合は通るため)。
  const epochRef = useRef(0);
  useEffect(() => () => {
    epochRef.current += 1;
  }, [viewer]);

  const [loaded, setLoaded] = useState<{ viewer: string | null; data: Snapshot } | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [filter, setFilter] = useState('');
  const [selectedListed, setSelectedListed] = useState<Set<string>>(new Set());
  const [selectedDelisted, setSelectedDelisted] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState<Reason>('flood');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState<Kind | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ kind: Kind; done: number; total: number } | null>(null);
  const [run, setRun] = useState<RunResult | null>(null);
  const runPanelRef = useRef<HTMLDivElement>(null);

  // 別のウォレットでサインインし直したら、前のウォレットで入れた理由・メモ・絞り込み・選択・確かめ・読み込みの誤りを
  // 消す (次の運営がそのまま送らない)。サインインが切れただけ (viewer が null) のときは消さない (同じウォレットで
  // サインインし直して続けられる)。描画中に state を合わせる React の型 (前の viewer を state に持つ)。
  const [inputsViewer, setInputsViewer] = useState(viewer);
  if (viewer !== null && viewer !== inputsViewer) {
    setInputsViewer(viewer);
    setReason('flood');
    setNote('');
    setFilter('');
    setSelectedListed(new Set());
    setSelectedDelisted(new Set());
    setConfirming(null);
    setLoadError(null);
  }

  // 送り終えたら結果の欄 (画面の上) まで送る: 「外す」「戻す」は長い一覧の下で押すので、そのままだと結果が見えない。
  // scrollIntoView?. は jsdom (テスト) に無いため (HandleProfileBuilder と同じ)。
  useEffect(() => {
    if (run) runPanelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [run]);

  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Tokyo' });
  const formatDate = (ms: number | null | undefined) => (typeof ms === 'number' ? dateFormat.format(ms) : '—');

  const heading = (
    <div className="mb-4">
      <h2 className="text-xl font-bold text-slate-900">{t('title')}</h2>
      <p className="mt-1 text-sm text-slate-600">{t('intro')}</p>
    </div>
  );

  const snapshot = loaded && loaded.viewer === viewer ? loaded.data : null;
  // 結果の欄は、サインインが切れて下のサインインの分岐に入っても出す (「サインインし直して」の案内を消さない)。
  // 出すのは、最後にサインインしていた本人の結果だけ。
  const runPanel = run && run.viewer === inputsViewer ? (
    <div ref={runPanelRef} className="scroll-mt-20">
      <RunPanel run={run} t={t} />
    </div>
  ) : null;

  if (!isConnected) {
    return (
      <section>
        {heading}
        <p className="text-sm text-slate-600">{t('connectRequired')}</p>
      </section>
    );
  }

  if (!isSignedIn) {
    return (
      <section>
        {heading}
        {runPanel}
        {mismatch && <p className="mb-2 text-xs text-red-600">{t('mismatch')}</p>}
        <button
          type="button"
          // 署名の失敗 (断った場合を含む) は握りつぶし、エラーの文は signInError で出す (WalletBadge と同じ)。
          onClick={() => void signIn(t('signInStatement')).catch(() => undefined)}
          // 送っている間は押せない (途中で別のウォレットのセッションに替わって、残りの回を送らない)。
          disabled={isSigningIn || running}
          className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {isSigningIn ? t('signingIn') : t('signIn')}
        </button>
        {signInError && <p className="mt-2 text-xs text-red-600">{t('signInError')}</p>}
      </section>
    );
  }

  // 一覧の読み込みは同時に 1 本だけ (読み込み中と送っている間は、読み直す・選ぶ・送るを押せない。送った後の読み直しは
  // 送っている間 (running) の中で待つ)。なので古い応答が、後から画面を戻すことはない。読み始めたら確かめを閉じ、読んだ
  // 一覧に残っている行だけを選んだままにする (読み直しの前に選んだお店を、確かめ直さずに送らない)。
  async function load(): Promise<Snapshot | null> {
    const who = viewer;
    setConfirming(null);
    setLoading(true);
    setLoadError(null);
    let next: Snapshot | null = null;
    let error: LoadError | null = null;
    try {
      const res = await fetch('/api/admin/shops', {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: screenWalletHeaders(who),
      });
      const body: unknown = await res.json().catch(() => null);
      if (res.ok && isSnapshot(body)) {
        next = { max: body.max, count: body.count, listed: body.listed, delisted: body.delisted };
      } else if (res.status === 401) error = 'signIn';
      else if (res.status === 403) error = 'forbidden';
      else if (res.status === 429) error = 'rateLimited';
      else error = 'failed';
    } catch {
      error = 'failed';
    }
    setLoading(false);
    // 読んでいる間に別のウォレットに替わった・切れたら、この応答は捨てる。読み直そうとした前の一覧と選択も捨てる
    // (サインインし直したときに、外し終えたお店を選んだまま出さない)。
    if (viewerRef.current !== who) {
      setLoaded((prev) => (prev?.viewer === who ? null : prev));
      setSelectedListed(new Set());
      setSelectedDelisted(new Set());
      return null;
    }
    setLoaded(next ? { viewer: who, data: next } : null);
    setLoadError(error);
    const keep = (prev: Set<string>, items: { handle: string }[] | undefined) =>
      items ? new Set(items.map((s) => s.handle).filter((h) => prev.has(h))) : new Set<string>();
    setSelectedListed((prev) => keep(prev, next?.listed));
    setSelectedDelisted((prev) => keep(prev, next?.delisted));
    // サインインが切れたら、画面のサインインの状態を読み直して、サインインのボタンを出す。
    if (error === 'signIn') void refreshSession();
    return next;
  }

  const listed = snapshot?.listed ?? [];
  const delisted = snapshot?.delisted ?? [];
  // 行は @handle と出すので、先頭の @ を付けて入れても絞り込めるようにする。
  const needle = filter.trim().replace(/^@+/, '').toLowerCase();
  const shownListed = needle
    ? listed.filter((s) => s.handle.includes(needle) || (s.name ?? '').toLowerCase().includes(needle))
    : listed;
  // 送る対象は、いま読んである一覧の中で選ばれているもの (絞り込みで見えていない行も含む・件数はボタンと確かめに出す)。
  const delistTargets = listed.filter((s) => selectedListed.has(s.handle)).map((s) => s.handle);
  const relistTargets = delisted.filter((s) => selectedDelisted.has(s.handle)).map((s) => s.handle);

  // 選び直したら確かめを閉じる (確かめで見せた件数と、送るお店をずらさない)。
  function toggle(set: Set<string>, setter: (s: Set<string>) => void, handle: string) {
    setConfirming(null);
    const next = new Set(set);
    if (next.has(handle)) next.delete(handle);
    else next.add(handle);
    setter(next);
  }

  async function send(kind: Kind) {
    const handles = kind === 'delist' ? delistTargets : relistTargets;
    if (handles.length === 0) return;
    const who = viewer;
    setConfirming(null);
    setRunning(true);
    setRun(null);
    setProgress({ kind, done: 0, total: handles.length });
    const epoch = epochRef.current;
    const rows: RowResult[] = [];
    let stop: StopReason | null = null;
    const trimmedNote = note.trim();
    for (let i = 0; i < handles.length; i += ADMIN_SHOPS_BATCH) {
      if (epochRef.current !== epoch) {
        stop = 'signIn';
        for (const handle of handles.slice(i)) rows.push({ handle, result: 'notSent' });
        break;
      }
      const chunk = handles.slice(i, i + ADMIN_SHOPS_BATCH);
      let got: RowResult[] | null = null;
      try {
        const res = await fetch(`/api/admin/shops/${kind}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', ...screenWalletHeaders(who) },
          body: JSON.stringify(
            kind === 'delist'
              ? { handles: chunk, reason, ...(trimmedNote ? { note: trimmedNote } : {}) }
              : { handles: chunk },
          ),
        });
        const body: unknown = await res.json().catch(() => null);
        if (res.status === 200) {
          got = readResults(kind, body, chunk);
          if (!got) stop = 'unknown';
        } else {
          stop = stopForStatus(res.status);
        }
      } catch {
        // 送ったあとに通信が切れた場合は、外れたか (戻ったか) 分からない。
        stop = 'unknown';
      }
      if (got) {
        rows.push(...got);
        setProgress({ kind, done: rows.length, total: handles.length });
        continue;
      }
      // 止めた回: 操作が行われたか分からない回のお店は「確かめられず」、断られた回と残りは「処理していない」。
      // サインイン切れ・権限なし・上限・分からない・断られたは、残りを送っても同じ答えか、送り直すと取り違えうるので
      // 止める (503 の後は送り直さず、一覧を読み直して選び直してもらう: その間に handle が別の人に渡っていると、別の人の
      // お店を外しうるため)。
      const unknownChunk = stop === 'unknown' ? chunk : [];
      for (const handle of unknownChunk) rows.push({ handle, result: 'unknown' });
      for (const handle of handles.slice(i + unknownChunk.length)) rows.push({ handle, result: 'notSent' });
      break;
    }
    setRun({ viewer: who, kind, rows, stop });
    setProgress(null);
    if (stop === 'signIn' || stop === 'forbidden') {
      // 読み直せないので、送る前の一覧と選択を捨てる (サインインし直した後に、外し終えたお店を含めて同じ選択を
      // 送り直さない: その間に handle が別の人に渡っていると、別の人のお店を外しうる)。
      setLoaded(null);
      setSelectedListed(new Set());
      setSelectedDelisted(new Set());
      if (stop === 'signIn') void refreshSession();
    } else {
      // 結果の分からない回があったら、送る前の一覧と選択を捨てる (読み直した一覧を見て選び直してもらう: その間に handle が
      // 別の人に渡っていると、前の一覧や選択のまま別の人のお店を外しうる)。
      if (stop === 'unknown') {
        setLoaded(null);
        setSelectedListed(new Set());
        setSelectedDelisted(new Set());
      }
      // 読み直す (load が選択を一覧に残っている行だけに絞る = 外れた・戻ったお店を選んだまま残さない)。
      await load();
    }
    setRunning(false);
  }

  const busy = loading || running;
  const full = snapshot !== null && snapshot.count >= snapshot.max;

  return (
    <section>
      {heading}

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy}
          className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          {loading ? t('loading') : snapshot ? t('reload') : t('load')}
        </button>
        {snapshot && (
          <p className={`text-sm font-semibold ${full ? 'text-red-600' : 'text-slate-900'}`}>
            {t('slots', { count: snapshot.count, max: snapshot.max })}
          </p>
        )}
      </div>
      {full && <p className="mb-4 text-sm text-red-600">{t('full')}</p>}
      {loadError && <p className="mb-4 text-sm text-red-600">{t(`loadError.${loadError}`)}</p>}
      {runPanel}

      {snapshot && (
        <>
          <div className="mb-6 rounded-xl border border-slate-200 bg-white p-4">
            <h3 className="mb-2 text-base font-semibold text-slate-900">{t('listedTitle', { count: listed.length })}</h3>
            {listed.length === 0 ? (
              <p className="text-sm text-slate-600">{t('noListed')}</p>
            ) : (
              <>
                <label className="mb-3 block text-sm text-slate-700">
                  <span className="mb-1 block font-semibold">{t('filterLabel')}</span>
                  <input
                    type="text"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    autoComplete="off"
                  />
                </label>
                <div className="mb-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirming(null);
                      setSelectedListed(new Set([...selectedListed, ...shownListed.map((s) => s.handle)]));
                    }}
                    disabled={busy || shownListed.length === 0}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 disabled:opacity-50"
                  >
                    {t('selectShown', { count: shownListed.length })}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirming(null);
                      setSelectedListed(new Set());
                    }}
                    disabled={busy || delistTargets.length === 0}
                    className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-700 disabled:opacity-50"
                  >
                    {t('clearSelection')}
                  </button>
                </div>
                <ul className="mb-4 divide-y divide-slate-100">
                  {shownListed.map((s) => (
                    <li key={s.handle} className="flex items-start gap-3 py-2">
                      <label className="flex min-w-0 flex-1 items-start gap-3">
                        <input
                          type="checkbox"
                          className="mt-1 h-5 w-5 shrink-0"
                          checked={selectedListed.has(s.handle)}
                          onChange={() => toggle(selectedListed, setSelectedListed, s.handle)}
                          disabled={busy}
                        />
                        <span className="min-w-0 flex-1 text-sm">
                          <span className="block font-mono font-semibold text-slate-900 break-all">@{s.handle}</span>
                          <span className="block text-slate-700 break-all">{s.name ?? t('noSummary')}</span>
                          {s.name !== null && (
                            <span className="block text-xs text-slate-600">
                              {t('menu', { count: s.itemCount ?? 0, min: s.minPrice ?? '', max: s.maxPrice ?? '' })}
                              {' · '}
                              {t('savedAt', { date: formatDate(s.updatedAt) })}
                            </span>
                          )}
                        </span>
                      </label>
                      <a
                        href={`/${locale}/@${s.handle}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 py-1 text-xs text-sky-700 underline"
                      >
                        {t('openShop')}
                      </a>
                    </li>
                  ))}
                </ul>

                <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <label className="block text-sm text-slate-700">
                    <span className="mb-1 block font-semibold">{t('reasonLabel')}</span>
                    <select
                      value={reason}
                      onChange={(e) => setReason(e.target.value as Reason)}
                      disabled={busy}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {DELIST_REASONS.map((r) => (
                        <option key={r} value={r}>
                          {t(`reason.${r}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block text-sm text-slate-700">
                    <span className="mb-1 block font-semibold">{t('noteLabel')}</span>
                    <input
                      type="text"
                      value={note}
                      maxLength={120}
                      onChange={(e) => setNote(e.target.value)}
                      disabled={busy}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                      autoComplete="off"
                      aria-describedby="admin-shops-note-help"
                    />
                  </label>
                  <p id="admin-shops-note-help" className="-mt-2 text-xs text-slate-600">
                    {t('noteHelp')}
                  </p>
                  <button
                    type="button"
                    onClick={() => setConfirming('delist')}
                    disabled={busy || delistTargets.length === 0}
                    className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                  >
                    {t('delistSelected', { count: delistTargets.length })}
                  </button>
                  {progress?.kind === 'delist' && <Progress progress={progress} t={t} />}
                  {confirming === 'delist' && (
                    <Confirm
                      text={t('confirmDelist', { count: delistTargets.length })}
                      hidden={delistTargets.filter((h) => !shownListed.some((s) => s.handle === h)).length}
                      handles={delistTargets}
                      t={t}
                      action={t('confirmDelistButton')}
                      onConfirm={() => void send('delist')}
                      onCancel={() => setConfirming(null)}
                    />
                  )}
                </div>
              </>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <h3 className="mb-2 text-base font-semibold text-slate-900">
              {t('delistedTitle', { count: delisted.length })}
            </h3>
            {delisted.length === 0 ? (
              <p className="text-sm text-slate-600">{t('noDelisted')}</p>
            ) : (
              <>
                <ul className="mb-4 divide-y divide-slate-100">
                  {delisted.map((s) => (
                    <li key={s.handle} className="py-2">
                      <label className="flex items-start gap-3">
                        <input
                          type="checkbox"
                          className="mt-1 h-5 w-5 shrink-0"
                          checked={selectedDelisted.has(s.handle)}
                          onChange={() => toggle(selectedDelisted, setSelectedDelisted, s.handle)}
                          disabled={busy}
                        />
                        <span className="min-w-0 flex-1 text-sm">
                          <span className="block font-mono font-semibold text-slate-900 break-all">@{s.handle}</span>
                          <span className="block text-xs text-slate-600">
                            {t('delistedAt', { date: formatDate(s.at) })}
                            {' · '}
                            {s.reason ? t(`reason.${s.reason}`) : t('reasonUnknown')}
                            {' · '}
                            {t('owner', { owner: shortAddress(s.owner) })}
                            {s.by && (
                              <>
                                {' · '}
                                {t('by', { by: shortAddress(s.by) })}
                              </>
                            )}
                          </span>
                          {s.note && <span className="block text-xs text-slate-700 break-all">{s.note}</span>}
                          {s.currentlyListed && (
                            <span className="block text-xs font-semibold text-amber-800">{t('currentlyListed')}</span>
                          )}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirming('relist')}
                    disabled={busy || relistTargets.length === 0}
                    className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                  >
                    {t('relistSelected', { count: relistTargets.length })}
                  </button>
                </div>
                {progress?.kind === 'relist' && <Progress progress={progress} t={t} />}
                {confirming === 'relist' && (
                  <Confirm
                    text={t('confirmRelist', { count: relistTargets.length })}
                    handles={relistTargets}
                    t={t}
                    action={t('confirmRelistButton')}
                    onConfirm={() => void send('relist')}
                    onCancel={() => setConfirming(null)}
                  />
                )}
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}

type T = ReturnType<typeof useTranslations<'AdminShops'>>;

// 確かめの箱: 件数と、送るお店の先頭 10 件の handle を出す (絞り込みで見えていない行も含めて、何を送るかを見せる)。
function Confirm(props: {
  text: string;
  /** 絞り込みで見えていない選択の件数 (送る対象に含む)。 */
  hidden?: number;
  handles: string[];
  t: T;
  action: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { text, hidden = 0, handles, t, action, onConfirm, onCancel } = props;
  const head = handles.slice(0, 10);
  return (
    <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3">
      <p className="text-sm text-red-800">{text}</p>
      {hidden > 0 && <p className="mt-1 text-sm font-semibold text-red-800">{t('hiddenSelected', { count: hidden })}</p>}
      <p className="mt-1 font-mono text-xs text-red-800 break-all">
        {head.map((h) => `@${h}`).join(' ')}
        {handles.length > head.length && ` ${t('andMore', { count: handles.length - head.length })}`}
      </p>
      <div className="mt-2 flex gap-2">
        <button
          type="button"
          onClick={onConfirm}
          className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white"
        >
          {action}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm text-slate-700"
        >
          {t('cancel')}
        </button>
      </div>
    </div>
  );
}

// 進み具合: 押したボタンのすぐ下に出す (長い一覧の下で押すので、画面の上に出すと見えない)。
function Progress({ progress, t }: { progress: { done: number; total: number }; t: T }) {
  return (
    <p className="mt-2 text-sm text-slate-700" role="status">
      {t('progress', { done: progress.done, total: progress.total })}
    </p>
  );
}

// 結果の欄: 種類ごとの件数・止めた理由・うまくいかなかった (か分からない) お店の handle。
function RunPanel({ run, t }: { run: RunResult; t: T }) {
  const counts = new Map<string, number>();
  for (const row of run.rows) counts.set(row.result, (counts.get(row.result) ?? 0) + 1);
  const order = [...OUTCOMES[run.kind], 'unknown', 'notSent'];
  const problems = run.rows.filter((row) => !DONE_OUTCOMES.has(row.result));
  return (
    <div className="mb-4 rounded-xl border border-slate-200 bg-white p-4" role="status">
      <p className="mb-2 text-sm font-semibold text-slate-900">{t(`resultsTitle.${run.kind}`)}</p>
      <ul className="space-y-1 text-sm">
        {order
          .filter((kind) => counts.has(kind))
          .map((kind) => (
            <li key={kind} className={DONE_OUTCOMES.has(kind) ? 'text-emerald-700' : 'text-slate-800'}>
              {t(`outcome.${kind}`, { count: counts.get(kind) ?? 0 })}
            </li>
          ))}
      </ul>
      {run.stop && <p className="mt-2 text-sm text-red-600">{t(`stop.${run.stop}`)}</p>}
      {/* 実際に掲載を外した結果があるときだけ (全部が処理されなかったときは出さない)。 */}
      {counts.has('delisted') && <p className="mt-2 text-xs text-slate-600">{t('cacheNote')}</p>}
      {problems.length > 0 && (
        <ul className="mt-2 space-y-1 text-xs">
          {problems.map((row) => (
            <li key={`${row.handle}:${row.result}`} className="break-all">
              <span className="font-mono text-slate-800">@{row.handle}</span>{' '}
              <span className="text-slate-600">{t(`outcomeShort.${row.result}`)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
