import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithIntl } from '../_helpers/i18n';

const h = vi.hoisted(() => ({
  account: { isConnected: true },
  siwe: {
    isSignedIn: true,
    isSigningIn: false,
    mismatch: false,
    signIn: vi.fn(async () => undefined),
    signInError: null as Error | null,
    refreshSession: vi.fn(async () => undefined),
    sessionAddress: '0x2222222222222222222222222222222222222222' as string | null,
  },
}));

vi.mock('wagmi', () => ({ useAccount: () => h.account }));
vi.mock('@/hooks/useSiweSession', () => ({ useSiweSession: () => h.siwe }));

import { ADMIN_SHOPS_BATCH, AdminShopsDelistView, DELIST_REASONS } from '@/components/AdminShopsDelistView';
import { AGENT_SHOP_ADMIN_BATCH_MAX, AGENT_SHOP_DELIST_REASONS } from '@/lib/handleStore';

const OWNER = '0x1111111111111111111111111111111111111111';
const ADMIN = '0x2222222222222222222222222222222222222222';
const NOTE = 'メモ 0x3333333333333333333333333333333333333333';

type Listed = { handle: string; name: string | null; itemCount?: number; minPrice?: string; maxPrice?: string; updatedAt?: number };
type Delisted = {
  handle: string;
  owner: string;
  at: number | null;
  by: string | null;
  reason: string | null;
  note: string | null;
  currentlyListed: boolean;
};

const shop = (handle: string, name: string | null = `店 ${handle}`): Listed =>
  name === null ? { handle, name } : { handle, name, itemCount: 2, minPrice: '9.5', maxPrice: '500', updatedAt: 1_795_000_000_000 };
const mark = (handle: string, over: Partial<Delisted> = {}): Delisted => ({
  handle,
  owner: OWNER,
  at: 1_795_000_000_000,
  by: ADMIN,
  reason: 'flood',
  note: null,
  currentlyListed: false,
  ...over,
});
const snap = (listed: Listed[], delisted: Delisted[] = [], count = listed.length, max = 500) => ({
  ok: true,
  max,
  count,
  listed,
  delisted,
});

type Call = { url: string; method: string; wallet: string | null; body: { handles: string[]; reason?: string; note?: string } | null };
let calls: Call[];
// GET の応答を順に返す (尽きたら最後のものを繰り返す)。
let snapshots: Array<{ status: number; body: unknown }>;
// POST の応答を順に返す。関数なら送った handle から作る。
let posts: Array<{ status: number; body: unknown } | ((handles: string[]) => { status: number; body: unknown }) | 'throw'>;

function json(status: number, body: unknown): Response {
  if (body === 'unreadable') return new Response('{"ok":tr', { status });
  // 204 は本文を持てない (Response に本文を渡すと例外 = 通信の切断の道に入ってしまう)。
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ok = (result: string) => (handles: string[]) => ({
  status: 200,
  body: { ok: true, results: handles.map((handle) => ({ handle, result })) },
});

beforeEach(() => {
  h.account = { isConnected: true };
  h.siwe = {
    isSignedIn: true,
    isSigningIn: false,
    mismatch: false,
    signIn: vi.fn(async () => undefined),
    signInError: null,
    refreshSession: vi.fn(async () => undefined),
    sessionAddress: ADMIN,
  };
  calls = [];
  snapshots = [];
  posts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Call['body']) : null;
      calls.push({ url, method, wallet: new Headers(init?.headers).get('x-openpay-wallet'), body });
      if (method === 'GET') {
        const next = snapshots.length > 1 ? snapshots.shift()! : snapshots[0] ?? { status: 200, body: snap([]) };
        return json(next.status, next.body);
      }
      const next = posts.shift() ?? ok(url.endsWith('/relist') ? 'relisted' : 'delisted');
      if (next === 'throw') throw new TypeError('network');
      const r = typeof next === 'function' ? next(body?.handles ?? []) : next;
      return json(r.status, r.body);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const posted = () => calls.filter((c) => c.method === 'POST');

async function openList() {
  const user = userEvent.setup();
  renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
  await user.click(screen.getByRole('button', { name: '一覧を読む' }));
  return user;
}

describe('AdminShopsDelistView の約束', () => {
  it('1 回に送る件数と理由の種類は API と同じ', () => {
    expect(ADMIN_SHOPS_BATCH).toBe(AGENT_SHOP_ADMIN_BATCH_MAX);
    expect([...DELIST_REASONS]).toEqual([...AGENT_SHOP_DELIST_REASONS]);
  });
});

describe('AdminShopsDelistView', () => {
  it('未接続 → 接続を促す', () => {
    h.account = { isConnected: false };
    renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    expect(screen.getByText('ウォレットを接続してください。')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it('未サインイン → サインインのボタン (一覧は読まない)', async () => {
    h.siwe = { ...h.siwe, isSignedIn: false };
    const user = userEvent.setup();
    renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: 'サインインして始める' }));
    expect(h.siwe.signIn).toHaveBeenCalledWith('OpenPay の AI 向けの検索の掲載を管理するためにサインインします。');
    expect(calls).toHaveLength(0);
  });

  it('一覧: 枠の数・掲載中の行 (店名・品数・価格の幅・お店を開くリンク)・summary の無い行', async () => {
    snapshots = [{ status: 200, body: snap([shop('cafe'), shop('ghost', null)], [], 2) }];
    await openList();
    expect(await screen.findByText('掲載の枠 2 / 500 件')).toBeInTheDocument();
    expect(calls[0]).toMatchObject({ url: '/api/admin/shops', method: 'GET' });
    expect(screen.getByText('掲載中（2 件）')).toBeInTheDocument();
    expect(screen.getByText('店 cafe')).toBeInTheDocument();
    expect(screen.getByText(/2 品・9.5〜500/)).toBeInTheDocument();
    expect(screen.getByText('検索用のデータなし（枠だけを使っています）')).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: 'お店を開く' });
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/ja/@cafe', '/ja/@ghost']);
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(screen.queryByText('枠が満杯です。新しいお店は検索に載りません（枠を空けても、満杯で断られていたお店は、店主が保存し直すまで載りません）。')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '読み直す' })).toBeEnabled();
  });

  it('満杯: 枠の数を赤で・満杯の案内', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')], [], 500) }];
    await openList();
    expect(await screen.findByText('掲載の枠 500 / 500 件')).toHaveClass('text-red-600');
    expect(screen.getByText('枠が満杯です。新しいお店は検索に載りません（枠を空けても、満杯で断られていたお店は、店主が保存し直すまで載りません）。')).toBeInTheDocument();
  });

  it.each([
    [403, 'このウォレットには運営の権限がありません。'],
    [429, '回数の上限です。1 分待ってから読み直してください。'],
    [503, '一覧を読めませんでした。少し待ってから読み直してください。'],
  ])('一覧が %i → 案内を出し、一覧は出さない', async (status, text) => {
    snapshots = [{ status, body: { ok: false } }];
    await openList();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/掲載の枠/)).not.toBeInTheDocument();
    expect(h.siwe.refreshSession).not.toHaveBeenCalled();
  });

  it('一覧が 401 → サインインの状態を読み直す', async () => {
    snapshots = [{ status: 401, body: { ok: false, error: 'unauthenticated' } }];
    await openList();
    expect(await screen.findByText('サインインが切れました。サインインし直してください。')).toBeInTheDocument();
    expect(h.siwe.refreshSession).toHaveBeenCalledTimes(1);
  });

  it('形の合わない 200 は読めなかった扱い', async () => {
    snapshots = [{ status: 200, body: { ok: true, listed: [] } }];
    await openList();
    expect(await screen.findByText('一覧を読めませんでした。少し待ってから読み直してください。')).toBeInTheDocument();
  });

  it('絞り込み → 表示中を選ぶ → 確かめてから外す (理由とメモを送る)・読み直して結果を出す', async () => {
    snapshots = [
      { status: 200, body: snap([shop('spam1'), shop('spam2'), shop('cafe')]) },
      { status: 200, body: snap([shop('cafe')], [mark('spam1'), mark('spam2')], 1) },
    ];
    const user = await openList();
    await screen.findByText('掲載中（3 件）');
    await user.type(screen.getByLabelText('絞り込み（@名前か店名に含む文字）'), 'spam');
    expect(screen.queryByText('@cafe')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '表示中の 2 件を選ぶ' }));
    await user.selectOptions(screen.getByLabelText('理由'), 'content');
    await user.type(screen.getByLabelText('メモ（任意・120 字まで）'), '  11/30 の一斉の作成  ');
    await user.click(screen.getByRole('button', { name: '選んだ 2 件の掲載を外す' }));
    // 押しただけでは送らない。
    expect(posted()).toHaveLength(0);
    expect(screen.getByText(/2 件を AI 向けの検索から外します。/)).toBeInTheDocument();
    expect(screen.getByText('@spam1 @spam2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '外す' }));

    expect(await screen.findByText('外しました: 2 件')).toBeInTheDocument();
    expect(posted()).toEqual([
      {
        url: '/api/admin/shops/delist',
        method: 'POST',
        wallet: ADMIN,
        body: { handles: ['spam1', 'spam2'], reason: 'content', note: '11/30 の一斉の作成' },
      },
    ]);
    // 読み直した一覧が出る (外した 2 件は下の欄へ)。
    expect(await screen.findByText('外した掲載（2 件）')).toBeInTheDocument();
    expect(screen.getByText('掲載の枠 1 / 500 件')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(2);
  });

  it('メモが空なら note を送らない', async () => {
    snapshots = [{ status: 200, body: snap([shop('spam1')]) }];
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@spam1/ }));
    await user.type(screen.getByLabelText('メモ（任意・120 字まで）'), '   ');
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    await screen.findByText('外しました: 1 件');
    expect(posted()[0].body).toEqual({ handles: ['spam1'], reason: 'flood' });
  });

  it('60 件 → 25・25・10 の 3 回に分けて順に送る・確かめには先頭 10 件と「ほか」', async () => {
    const many = Array.from({ length: 60 }, (_, i) => shop(`s${String(i).padStart(2, '0')}`));
    snapshots = [{ status: 200, body: snap(many) }, { status: 200, body: snap([], many.map((s) => mark(s.handle)), 0) }];
    const user = await openList();
    await screen.findByText('掲載中（60 件）');
    await user.click(screen.getByRole('button', { name: '表示中の 60 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 60 件の掲載を外す' }));
    expect(screen.getByText(/ほか 50 件/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('外しました: 60 件')).toBeInTheDocument();
    expect(posted().map((c) => c.body!.handles.length)).toEqual([25, 25, 10]);
    expect(posted().map((c) => c.wallet)).toEqual([ADMIN, ADMIN, ADMIN]);
    expect(posted().flatMap((c) => c.body!.handles)).toEqual(many.map((s) => s.handle));
  });

  it('途中の 429 で止める: 残りは送らず「処理していません」・読み直す・選択は一覧に残る行だけ', async () => {
    const many = Array.from({ length: 60 }, (_, i) => shop(`s${String(i).padStart(2, '0')}`));
    const left = many.slice(25);
    snapshots = [{ status: 200, body: snap(many) }, { status: 200, body: snap(left, many.slice(0, 25).map((s) => mark(s.handle))) }];
    posts = [ok('delisted'), { status: 429, body: { ok: false, error: 'rate_limited' } }];
    const user = await openList();
    await screen.findByText('掲載中（60 件）');
    await user.click(screen.getByRole('button', { name: '表示中の 60 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 60 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('回数の上限なので止めました。1 分待ってから、読み直した一覧で選び直してください。')).toBeInTheDocument();
    expect(screen.getByText('外しました: 25 件')).toBeInTheDocument();
    expect(screen.getByText('処理していません: 35 件')).toBeInTheDocument();
    expect(posted()).toHaveLength(2);
    // 読み直した一覧に残っている 35 件は選んだまま (外れた 25 件は選択から消える)。
    expect(await screen.findByRole('button', { name: '選んだ 35 件の掲載を外す' })).toBeEnabled();
  });

  it.each([
    ['503', { status: 503, body: { ok: false, error: 'storage_unavailable' } } as const],
    ['504', { status: 504, body: 'unreadable' } as const],
    ['本文の無い 204', { status: 204, body: null } as const],
    ['読めない 200', { status: 200, body: 'unreadable' } as const],
    ['数の合わない 200', { status: 200, body: { ok: true, results: [{ handle: 's00', result: 'delisted' }] } } as const],
    ['知らない種類', { status: 200, body: { ok: true, results: [{ handle: 's00', result: 'gone' }, { handle: 's01', result: 'delisted' }] } } as const],
    ['通信の切断', 'throw' as const],
  ])('%s → その回は「確かめられず」・残りは送らない・送り直さない', async (_label, response) => {
    const three = [shop('s00'), shop('s01')];
    snapshots = [{ status: 200, body: snap(three) }];
    posts = [response];
    const user = await openList();
    await user.click(await screen.findByRole('button', { name: '表示中の 2 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 2 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('外れたか（戻ったか）確かめられませんでした: 2 件')).toBeInTheDocument();
    expect(
      screen.getByText('応答を確かめられなかったので止めました。同じ内容を送り直さず、読み直した一覧で選び直してください。'),
    ).toBeInTheDocument();
    expect(posted()).toHaveLength(1);
    expect(posted()[0].wallet?.toLowerCase()).toBe(ADMIN);
    // 読み直した一覧に同じお店が残っていても、選択は残さない (見て選び直してもらう)。
    expect(await screen.findByRole('button', { name: '選んだ 0 件の掲載を外す' })).toBeDisabled();
    expect(screen.getAllByRole('checkbox').filter((box) => (box as HTMLInputElement).checked)).toHaveLength(0);
  });

  it('26 件で 1 回目の応答の handle が合わない → 1 回目の 25 件は確かめられず・2 回目は送らず「処理していません」', async () => {
    const many = Array.from({ length: 26 }, (_, i) => shop(`s${String(i).padStart(2, '0')}`));
    snapshots = [{ status: 200, body: snap(many) }];
    posts = [
      (handles) => ({
        status: 200,
        body: { ok: true, results: handles.map((handle, i) => ({ handle: i === 3 ? 'other' : handle, result: 'delisted' })) },
      }),
    ];
    const user = await openList();
    await user.click(await screen.findByRole('button', { name: '表示中の 26 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 26 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('外れたか（戻ったか）確かめられませんでした: 25 件')).toBeInTheDocument();
    expect(screen.getByText('処理していません: 1 件')).toBeInTheDocument();
    expect(posted()).toHaveLength(1);
  });

  it.each([400, 413, 415])('%i (操作の前に断る応答) → その回と残りは「処理していません」・止める', async (status) => {
    snapshots = [{ status: 200, body: snap([shop('a'), shop('b')]) }];
    posts = [{ status, body: { ok: false, error: 'invalid_note' } }];
    const user = await openList();
    await user.click(await screen.findByRole('button', { name: '表示中の 2 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 2 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('処理していません: 2 件')).toBeInTheDocument();
    expect(screen.getByText('断られたので止めました（送った内容の形など）。読み直した一覧で選び直してください。')).toBeInTheDocument();
    expect(screen.queryByText(/確かめられませんでした/)).not.toBeInTheDocument();
    expect(posted()).toHaveLength(1);
  });

  it('読み直すと確かめを閉じ、選択を読んだ一覧に残る行だけにする', async () => {
    snapshots = [
      { status: 200, body: snap([shop('a'), shop('b')]) },
      { status: 200, body: snap([shop('b'), shop('c')]) },
      { status: 200, body: snap([shop('a'), shop('b'), shop('c')]) },
    ];
    const user = await openList();
    await user.click(await screen.findByRole('button', { name: '表示中の 2 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 2 件の掲載を外す' }));
    expect(screen.getByRole('button', { name: '外す' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '読み直す' }));
    expect(await screen.findByRole('checkbox', { name: /@c/ })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: '外す' })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /@b/ })).toBeChecked();
    expect(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' })).toBeEnabled();
    // 一度消えた a が同じ handle でまた出ても、選ばれていない (選び直してもらう)。
    await user.click(screen.getByRole('button', { name: '読み直す' }));
    expect(await screen.findByRole('checkbox', { name: /@a/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' })).toBeEnabled();
    expect(posted()).toHaveLength(0);
  });

  it('読み込み中は、選ぶ・送るを押せない (古い一覧から送らない)', async () => {
    let release!: () => void;
    let gets = 0;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', wallet: null, body: null });
      gets += 1;
      if (gets === 2) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return json(200, snap([shop('a'), shop('b')]));
    });
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '読み直す' }));
    expect(await screen.findByRole('button', { name: '読み込み中…' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /@b/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '表示中の 2 件を選ぶ' })).toBeDisabled();
    release();
    expect(await screen.findByRole('button', { name: '読み直す' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' })).toBeEnabled();
  });

  it('別のウォレットでサインインし直したら、前に読んだ一覧・結果・入力を出さない・切り替えの前の応答も捨てる', async () => {
    snapshots = [{ status: 200, body: snap([shop('a'), shop('b')], [mark('old', { note: NOTE })]) }];
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    // 送って結果を出し、理由とメモを入れて b を選んだまま、別のウォレットに替わる。
    await user.click(screen.getByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('外しました: 1 件')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /@b/ }));
    await user.selectOptions(screen.getByLabelText('理由'), 'content');
    await user.type(screen.getByLabelText('メモ（任意・120 字まで）'), '前の運営のメモ');
    h.siwe = { ...h.siwe, sessionAddress: '0x4444444444444444444444444444444444444444' };
    view.rerender(<AdminShopsDelistView />);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(/掲載の枠/)).not.toBeInTheDocument();
    expect(screen.queryByText('外しました: 1 件')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '一覧を読む' })).toBeEnabled();
    // 新しいウォレットで読むと、理由とメモと選択は初めの状態。
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    expect(await screen.findByLabelText('理由')).toHaveValue('flood');
    expect(screen.getByLabelText('メモ（任意・120 字まで）')).toHaveValue('');
    expect(screen.getByRole('checkbox', { name: /@b/ })).not.toBeChecked();

    // 切り替えの前に出した読み込みの応答 (前のウォレットのセッションの 401) は、切り替えの後に届いても使わない
    // (新しいウォレットに「サインインが切れました」を出さず、サインインの状態も読み直さない)。
    h.siwe = { ...h.siwe, sessionAddress: ADMIN };
    view.rerender(<AdminShopsDelistView />);
    let release!: () => void;
    vi.mocked(fetch).mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return json(401, { ok: false, error: 'unauthenticated' });
    });
    // 元のウォレットに戻ると、新しいウォレットで読んだ一覧は出ない (ボタンは「一覧を読む」)。
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    h.siwe = { ...h.siwe, sessionAddress: '0x4444444444444444444444444444444444444444' };
    view.rerender(<AdminShopsDelistView />);
    release();
    // 新しいウォレットで読んだ一覧に戻る (ボタンは「読み直す」)。前のウォレットの 401 は使わない。
    await waitFor(() => expect(screen.getByRole('button', { name: '読み直す' })).toBeEnabled());
    expect(screen.queryByText('サインインが切れました。サインインし直してください。')).not.toBeInTheDocument();
    expect(h.siwe.refreshSession).not.toHaveBeenCalled();
  });

  it('401 で止める: サインインの状態を読み直し、一覧は読み直さない', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')]) }];
    posts = [{ status: 401, body: { ok: false, error: 'unauthenticated' } }];
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(
      await screen.findByText('サインインが切れたので止めました。サインインし直し、一覧を読み直してから選び直してください。'),
    ).toBeInTheDocument();
    expect(h.siwe.refreshSession).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('途中の 401 で止めたら、送る前の一覧と選択を捨てる (サインインし直しても、外し終えたお店を含めて送り直せない)', async () => {
    const many = Array.from({ length: 30 }, (_, i) => shop(`s${String(i).padStart(2, '0')}`));
    snapshots = [{ status: 200, body: snap(many) }];
    posts = [ok('delisted'), { status: 401, body: { ok: false, error: 'unauthenticated' } }];
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    await user.click(await screen.findByRole('button', { name: '表示中の 30 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 30 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('外しました: 25 件')).toBeInTheDocument();
    // サインインが切れた画面: 結果の欄 (サインインし直しの案内) は出したまま。
    h.siwe = { ...h.siwe, isSignedIn: false };
    view.rerender(<AdminShopsDelistView />);
    expect(screen.getByText('サインインが切れたので止めました。サインインし直し、一覧を読み直してから選び直してください。')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'サインインして始める' })).toBeEnabled();
    // 同じウォレットでサインインし直すと、一覧は読み直すまで出ない (送る前の選択で送れない)。
    h.siwe = { ...h.siwe, isSignedIn: true };
    view.rerender(<AdminShopsDelistView />);
    expect(screen.getByRole('button', { name: '一覧を読む' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /の掲載を外す/ })).not.toBeInTheDocument();
    // 読み直すと同じ 30 件が出るが、選ばれていない。
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    expect(await screen.findByRole('button', { name: '選んだ 0 件の掲載を外す' })).toBeDisabled();
    expect(posted()).toHaveLength(2);
  });

  it('POST の 403 で止めたら、読み直さず、送る前の一覧と選択を捨てる', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')]) }];
    posts = [{ status: 403, body: { ok: false, error: 'forbidden' } }];
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    expect(await screen.findByText('このウォレットには運営の権限がないので止めました。')).toBeInTheDocument();
    expect(screen.getByText('処理していません: 1 件')).toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '一覧を読む' })).toBeEnabled();
    expect(screen.queryByRole('checkbox', { name: /@a/ })).not.toBeInTheDocument();
    // 何も外していないので、検索から消えるまでの案内は出さない。
    expect(screen.queryByText(/公開の検索から消えるまで/)).not.toBeInTheDocument();
    // 読み直すと同じ handle が出るが、選ばれていない (送る前の選択を捨てている)。
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    expect(await screen.findByRole('checkbox', { name: /@a/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: '選んだ 0 件の掲載を外す' })).toBeDisabled();
  });

  it('送っている間はサインインのボタンを押せない (途中で別のウォレットのセッションに替えない)', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')]) }];
    let release!: () => void;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url: String(input), method, wallet: new Headers(init?.headers).get('x-openpay-wallet'), body: null });
      if (method === 'GET') return json(200, snap([shop('a')]));
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return json(200, { ok: true, results: [{ handle: 'a', result: 'delisted' }] });
    });
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    await screen.findByText('1 件のうち 0 件を送りました…');
    h.siwe = { ...h.siwe, isSignedIn: false };
    view.rerender(<AdminShopsDelistView />);
    expect(screen.getByRole('button', { name: 'サインインして始める' })).toBeDisabled();
    release();
    await waitFor(() => expect(screen.getByRole('button', { name: 'サインインして始める' })).toBeEnabled());
  });

  it.each([
    ['別のウォレットに替わった', { sessionAddress: '0x4444444444444444444444444444444444444444' }],
    ['サインインが切れた', { isSignedIn: false }],
    ['別のウォレットに替わって戻った', 'back'],
    ['画面を離れた', 'unmount'],
  ] as const)('送っている間に画面の本人が変わったら (%s)、残りの回を送らない', async (_name, change) => {
    const many = Array.from({ length: 26 }, (_, i) => shop(`s${String(i).padStart(2, '0')}`));
    snapshots = [{ status: 200, body: snap(many) }];
    const base = vi.mocked(fetch).getMockImplementation()!;
    let release: () => void = () => {};
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const res = await base(input, init);
      if (init?.method === 'POST') await new Promise<void>((resolve) => { release = resolve; });
      return res;
    });
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    await user.click(await screen.findByRole('button', { name: '表示中の 26 件を選ぶ' }));
    await user.click(screen.getByRole('button', { name: '選んだ 26 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    await screen.findByText('26 件のうち 0 件を送りました…');
    if (change === 'unmount') view.unmount();
    else {
      h.siwe = { ...h.siwe, ...(change === 'back' ? { sessionAddress: OWNER } : change) };
      view.rerender(<AdminShopsDelistView />);
      if (change === 'back') {
        h.siwe = { ...h.siwe, sessionAddress: ADMIN };
        view.rerender(<AdminShopsDelistView />);
      }
    }
    await act(async () => release());
    await waitFor(() => expect(h.siwe.refreshSession).toHaveBeenCalled());
    expect(posted().map((c) => [c.wallet, c.body?.handles.length])).toEqual([[ADMIN, 25]]);
    if (typeof change === 'object' && 'isSignedIn' in change) expect(screen.getByText('処理していません: 1 件')).toBeInTheDocument();
  });

  it('外し終えた後の読み直しの間にサインインが切れたら、戻ったときに外したお店を選んだまま出さない', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')]) }, { status: 200, body: snap([]) }];
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    const base = vi.mocked(fetch).getMockImplementation()!;
    let release: () => void = () => {};
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init?.method !== 'POST') await new Promise<void>((resolve) => { release = resolve; });
      return base(input, init);
    });
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    await screen.findByText('外しました: 1 件');
    h.siwe = { ...h.siwe, isSignedIn: false };
    view.rerender(<AdminShopsDelistView />);
    await act(async () => release());
    h.siwe = { ...h.siwe, isSignedIn: true };
    view.rerender(<AdminShopsDelistView />);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('button', { name: '一覧を読む' })).toBeEnabled();
    // すべての要求が、画面の本人を伝えている。
    expect(calls.map((c) => c.wallet)).toEqual([ADMIN, ADMIN, ADMIN]);
  });

  it('別の本人に替わった後にサインインが切れても、前の本人の結果を出さない', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')]) }];
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    await screen.findByText('外しました: 1 件');
    for (const change of [{ sessionAddress: OWNER }, { isSignedIn: false }]) {
      h.siwe = { ...h.siwe, ...change };
      view.rerender(<AdminShopsDelistView />);
      expect(screen.queryByText('外しました: 1 件')).toBeNull();
    }
  });

  it('結果が分からないときは、送る前の一覧も捨て、外す・戻すの両方の選択を外す', async () => {
    const same = { status: 200, body: snap([shop('a')], [mark('old')]) };
    for (const [button, confirm] of [['選んだ 1 件の掲載を外す', '外す'], ['選んだ 1 件を戻す', '戻す']]) {
      snapshots = [same];
      posts = [{ status: 503, body: { ok: false, error: 'storage_unavailable' } }];
      const user = userEvent.setup();
      const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
      await user.click(screen.getByRole('button', { name: '一覧を読む' }));
      for (const box of await screen.findAllByRole('checkbox')) await user.click(box);
      // 送った後の読み直しを止めておき、その間に古い一覧が出ていないことを見る。
      const base = vi.mocked(fetch).getMockImplementation()!;
      let release: () => void = () => {};
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        if (init?.method !== 'POST') await new Promise<void>((resolve) => { release = resolve; });
        return base(input, init);
      });
      await user.click(screen.getByRole('button', { name: button }));
      await user.click(screen.getByRole('button', { name: confirm }));
      await screen.findByText(/確かめられませんでした: 1 件/);
      expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
      await act(async () => release());
      const boxes = await screen.findAllByRole('checkbox');
      expect(boxes).toHaveLength(2);
      for (const box of boxes) expect(box).not.toBeChecked();
      vi.mocked(fetch).mockImplementation(base);
      view.unmount();
    }
  });

  it('サインインが切れただけなら、理由とメモは消さない (同じウォレットで続けられる)', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')]) }];
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    await screen.findByRole('checkbox', { name: /@a/ });
    await user.selectOptions(screen.getByLabelText('理由'), 'other');
    await user.type(screen.getByLabelText('メモ（任意・120 字まで）'), '続きのメモ');
    h.siwe = { ...h.siwe, isSignedIn: false };
    view.rerender(<AdminShopsDelistView />);
    h.siwe = { ...h.siwe, isSignedIn: true };
    view.rerender(<AdminShopsDelistView />);
    expect(screen.getByLabelText('理由')).toHaveValue('other');
    expect(screen.getByLabelText('メモ（任意・120 字まで）')).toHaveValue('続きのメモ');
  });

  it('別のウォレットに替わって、一覧を読まずに戻っても、前の選択は消えている', async () => {
    snapshots = [{ status: 200, body: snap([shop('a'), shop('b')]) }];
    const user = userEvent.setup();
    const view = renderWithIntl(<AdminShopsDelistView />, { locale: 'ja' });
    await user.click(screen.getByRole('button', { name: '一覧を読む' }));
    await user.click(await screen.findByRole('checkbox', { name: /@b/ }));
    h.siwe = { ...h.siwe, sessionAddress: '0x4444444444444444444444444444444444444444' };
    view.rerender(<AdminShopsDelistView />);
    h.siwe = { ...h.siwe, sessionAddress: ADMIN };
    view.rerender(<AdminShopsDelistView />);
    expect(screen.getByRole('checkbox', { name: /@b/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: '選んだ 0 件の掲載を外す' })).toBeDisabled();
  });

  it('絞り込みは先頭の @ を付けても効く・見えていない選択は確かめに件数を出して送る', async () => {
    snapshots = [{ status: 200, body: snap([shop('spam1'), shop('spam2'), shop('cafe')]) }];
    const user = await openList();
    await user.click(await screen.findByRole('button', { name: '表示中の 3 件を選ぶ' }));
    await user.type(screen.getByLabelText('絞り込み（@名前か店名に含む文字）'), '@spam');
    expect(screen.queryByRole('checkbox', { name: /@cafe/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '表示中の 2 件を選ぶ' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '選んだ 3 件の掲載を外す' }));
    expect(screen.getByText('うち 1 件は、絞り込みで見えていないお店です。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '外す' }));
    await screen.findByText('外しました: 3 件');
    expect(posted()[0].body!.handles).toEqual(['spam1', 'spam2', 'cafe']);
    expect(screen.getByText('公開の検索から消えるまで、最大 90 秒ほどかかります（共有のキャッシュ）。')).toBeInTheDocument();
  });

  it('「表示中を選ぶ」「選択を外す」で確かめを閉じる', async () => {
    snapshots = [{ status: 200, body: snap([shop('a'), shop('b')]) }];
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '表示中の 2 件を選ぶ' }));
    expect(screen.queryByRole('button', { name: '外す' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '選んだ 2 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '選択を外す' }));
    expect(screen.queryByRole('button', { name: '外す' })).not.toBeInTheDocument();
  });

  it('選び直すと確かめを閉じる・やめるで閉じる', async () => {
    snapshots = [{ status: 200, body: snap([shop('a'), shop('b')]) }];
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    expect(screen.getByRole('button', { name: '外す' })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /@b/ }));
    expect(screen.queryByRole('button', { name: '外す' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '選んだ 2 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: 'やめる' }));
    expect(screen.queryByRole('button', { name: '外す' })).not.toBeInTheDocument();
    expect(posted()).toHaveLength(0);
  });

  it('外した掲載: 日時・理由・持ち主 (短く)・操作した人・メモ・今も掲載中の印', async () => {
    snapshots = [
      {
        status: 200,
        body: snap(
          [shop('cafe')],
          [mark('spam1', { note: NOTE }), mark('cafe', { currentlyListed: true, reason: null, by: null, at: null })],
        ),
      },
    ];
    await openList();
    const item = (await screen.findByRole('checkbox', { name: /@spam1/ })).closest('li')!;
    expect(within(item).getByText(/大量の作成（枠の埋め立て）/)).toBeInTheDocument();
    expect(within(item).getByText(/持ち主 0x1111…1111/)).toBeInTheDocument();
    expect(within(item).getByText(/操作 0x2222…2222/)).toBeInTheDocument();
    expect(within(item).getByText(NOTE)).toBeInTheDocument();
    // @cafe は掲載中の欄にもあるので、後ろ (外した掲載の欄) の方を見る。
    const cafes = screen.getAllByRole('checkbox', { name: /@cafe/ });
    expect(cafes).toHaveLength(2);
    const old = cafes[1].closest('li')!;
    expect(within(old).getByText(/理由の記録なし/)).toBeInTheDocument();
    expect(within(old).getByText(/外した日時 —/)).toBeInTheDocument();
    expect(within(old).getByText(/今も掲載中の欄にあります/)).toBeInTheDocument();
  });

  it('戻す: 結果の種類ごとの件数と、戻らなかったお店の handle', async () => {
    snapshots = [
      { status: 200, body: snap([], [mark('a'), mark('b'), mark('c'), mark('d')], 0) },
      { status: 200, body: snap([shop('a')], [mark('b')], 1) },
    ];
    posts = [
      () => ({
        status: 200,
        body: {
          ok: true,
          results: [
            { handle: 'a', result: 'relisted' },
            { handle: 'b', result: 'index_full' },
            { handle: 'c', result: 'unmarked' },
            { handle: 'd', result: 'not_marked' },
          ],
        },
      }),
    ];
    const user = await openList();
    for (const h of ['a', 'b', 'c', 'd']) await user.click(await screen.findByRole('checkbox', { name: new RegExp(`@${h}`) }));
    await user.click(screen.getByRole('button', { name: '選んだ 4 件を戻す' }));
    expect(screen.getByText(/4 件の印を外します。/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '戻す' }));
    expect(await screen.findByText('掲載に戻しました: 1 件')).toBeInTheDocument();
    expect(screen.getByText('枠が満杯のため戻せませんでした（印はそのまま）: 1 件')).toBeInTheDocument();
    expect(screen.getByText('印だけを外しました（掲載中の欄に無いお店は、店主が次に掲載を選んで保存したとき、枠に空きがあれば戻ります）: 1 件')).toBeInTheDocument();
    expect(screen.getByText('印がありませんでした: 1 件')).toBeInTheDocument();
    expect(posted()).toEqual([{ url: '/api/admin/shops/relist', method: 'POST', wallet: ADMIN, body: { handles: ['a', 'b', 'c', 'd'] } }]);
    // 戻らなかったお店だけ handle を並べる。
    expect(screen.getByText('満杯で戻せず')).toBeInTheDocument();
    expect(screen.getByText('印だけ外した')).toBeInTheDocument();
    // 読み直した一覧で、まだ印のある b だけが選ばれたまま。
    expect(await screen.findByRole('button', { name: '選んだ 1 件を戻す' })).toBeEnabled();
  });

  it('送っている間は、読み直す・選ぶ・送るを押せない', async () => {
    snapshots = [{ status: 200, body: snap([shop('a')]) }];
    let release!: () => void;
    posts = [
      () => {
        throw new Error('unused');
      },
    ];
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url: String(input), method, wallet: new Headers(init?.headers).get('x-openpay-wallet'), body: null });
      if (method === 'GET') return json(200, snap([shop('a')]));
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return json(200, { ok: true, results: [{ handle: 'a', result: 'delisted' }] });
    });
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('1 件のうち 0 件を送りました…');
    // 押したボタンのすぐ下に出す。
    expect(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }).nextElementSibling).toBe(status);
    expect(screen.getByRole('button', { name: '読み直す' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /@a/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' })).toBeDisabled();
    release();
    expect(await screen.findByText('外しました: 1 件')).toBeInTheDocument();
  });

  it('送り終えたら結果の欄までスクロールする (押すのは長い一覧の下なので)', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      snapshots = [{ status: 200, body: snap([shop('a')]) }];
      const user = await openList();
      await user.click(await screen.findByRole('checkbox', { name: /@a/ }));
      await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
      expect(scroll).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: '外す' }));
      const panel = await screen.findByText('外した結果');
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      expect(panel.closest('div.scroll-mt-20')).toBe(scroll.mock.contexts[0]);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('console に持ち主のアドレスとメモを出さない', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    snapshots = [
      { status: 200, body: snap([shop('spam1')], [mark('old', { note: NOTE })]) },
      { status: 200, body: snap([], [mark('old', { note: NOTE }), mark('spam1', { note: NOTE })], 0) },
    ];
    const user = await openList();
    await user.click(await screen.findByRole('checkbox', { name: /@spam1/ }));
    await user.type(screen.getByLabelText('メモ（任意・120 字まで）'), NOTE);
    await user.click(screen.getByRole('button', { name: '選んだ 1 件の掲載を外す' }));
    await user.click(screen.getByRole('button', { name: '外す' }));
    await screen.findByText('外しました: 1 件');
    await waitFor(() => expect(screen.getByText('外した掲載（2 件）')).toBeInTheDocument());
    // object を console に出しても見逃さないように、文字列以外は JSON にして見る。
    const show = (a: unknown) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a));
    const logged = spies.flatMap((s) => s.mock.calls.map((args) => args.map(show).join(' '))).join('\n').toLowerCase();
    expect(logged).not.toContain(OWNER.toLowerCase());
    expect(logged).not.toContain('0x3333333333333333333333333333333333333333');
    expect(logged).not.toContain('メモ');
    spies.forEach((s) => s.mockRestore());
  });
});
