// 公開の途中に下書きが入れ替わったとき、遅れて届いた公開の結果を入れ替えた後の下書きに当てない (2026-12-12 の外部レビューの A)。
// 当てると、編集対象と基準 (更新時刻) は公開した @handle に戻り、下書きは別のもの (別の受取先) のまま残る。次の「公開を更新」が
// その @handle の受取先を書き換える (サーバは持ち主と更新時刻しか比べないので通る)。
// claim panel は mock しない (本物の HandleClaimPanel の公開・削除と、HandleProfileBuilder の下書きの入れ替えを通す)。
// POST /api/handle は応答を保留して、届く順を決める。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';
import ja from '@/messages/ja.json';
import type { OwnedHandle } from '@/lib/handleMine';

const OWNER = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const ALICE_TO = '0x1111111111111111111111111111111111111111';
const BOB_TO = '0x2222222222222222222222222222222222222222';
const DRAFT_TO = '0x3333333333333333333333333333333333333333';
const STORAGE_KEY = 'openpay:handle-profile-draft:v1';

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return { ...actual, env: { ...actual.env, enableHandles: true } };
});
vi.mock('wagmi', () => ({ useAccount: () => ({ address: OWNER, isConnected: true }) }));
vi.mock('@/hooks/useSiweSession', () => ({
  useSiweSession: () => ({
    isSignedIn: true,
    sessionAddress: OWNER,
    signIn: vi.fn(),
    isSigningIn: false,
    signInError: null,
  }),
}));
vi.mock('@/hooks/useOrigin', () => ({ useOrigin: () => 'https://test.local' }));
vi.mock('@/hooks/useResolveAddress', () => ({ useResolveAddress: () => ({ data: null }) }));
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <button type="button">Connect wallet</button>,
}));
vi.mock('@/components/AddressInput', () => ({
  AddressInput: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input data-testid="addr" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

import { HandleProfileBuilder } from '@/components/HandleProfileBuilder';

const HC = ja.HandleClaim;

const owned = (handle: string, to: string, name: string): OwnedHandle => ({
  handle,
  config: { to, name, methods: [{ token: 'jpyc', chain: 'polygon' }] },
  updatedAt: 10,
});

let posts: Array<Record<string, unknown>>;
let pendingPosts: Array<(response: Response) => void>;
let deletes: string[];
/** POST /api/handle の答え方 (既定は保留)。 */
let postConflict: boolean;
/** true の間の GET /api/handle は保留する (届く順を決める)。 */
let holdMine: boolean;
let pendingMine: Array<() => void>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  // 編集に入る前の書きかけの下書き (受取先は 2 つの @handle のどちらとも違う)。「編集をやめる」でこれに戻る。
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
  posts = [];
  pendingPosts = [];
  deletes = [];
  postConflict = false;
  holdMine = false;
  pendingMine = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/handle' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (postConflict) return json({ ok: false, error: 'conflict' }, 409);
        return new Promise<Response>((resolve) => pendingPosts.push(resolve));
      }
      if (url === '/api/handle') {
        const mine = () => json({
          ok: true,
          handles: [owned('alice', ALICE_TO, 'Alice'), owned('bob', BOB_TO, 'Bob')],
          max: 3,
          imageUpload: false,
        });
        if (holdMine) return new Promise<Response>((resolve) => pendingMine.push(() => resolve(mine())));
        return mine();
      }
      if (url.startsWith('/api/handle/') && init?.method === 'DELETE') {
        deletes.push(url);
        return json({ ok: true });
      }
      if (url.startsWith('/api/handle/')) return json({ ok: true, available: false, reason: 'taken' });
      return json({ ok: false, error: 'unexpected' }, 500);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderBuilder() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithIntl(
    <QueryClientProvider client={qc}>
      <HandleProfileBuilder />
    </QueryClientProvider>,
  );
}

const row = (handle: string) => screen.getByText(`@${handle}`, { selector: 'span' }).closest('li') as HTMLElement;
const updateButtons = () => screen.getAllByRole('button', { name: HC.barUpdate });
const nameInput = () => screen.getByRole('textbox', { name: /^表示名/ });

/** 一覧から alice の編集に入り、表示名を変えて「公開を更新」を押す (応答は保留のまま)。 */
async function editAliceAndPublish() {
  renderBuilder();
  await screen.findByText('@alice', { selector: 'span' });
  fireEvent.click(within(row('alice')).getByRole('button', { name: HC.edit }));
  await waitFor(() => expect(nameInput()).toHaveValue('Alice'));
  fireEvent.change(nameInput(), { target: { value: 'Alice 2' } });
  await waitFor(() => expect(updateButtons()[0]).toBeEnabled());
  fireEvent.click(updateButtons()[0]);
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 10, config: { to: ALICE_TO, name: 'Alice 2' } });
}

async function answerPublish(index: number, updatedAt: number) {
  await act(async () => pendingPosts[index](json({ ok: true, handle: 'alice', status: 'updated', updatedAt })));
}

describe('公開の途中の下書きの入れ替え', () => {
  it('公開の途中は一覧のほかの @handle の「編集」を押せない (届いた後は押せる)', async () => {
    await editAliceAndPublish();
    await waitFor(() => expect(within(row('bob')).getByRole('button', { name: HC.edit })).toBeDisabled());
    await answerPublish(0, 11);
    await waitFor(() => expect(within(row('bob')).getByRole('button', { name: HC.edit })).toBeEnabled());
  });

  // 「編集」を押せなくするのは描画の後 (公開の途中の印は次の描画で届く)。同じ瞬間の 2 回のクリックは通るので、
  // 遅れて届いた結果を当てない仕組み (下書きの番号) が、この取り違えを止める本体。
  it('「公開を更新」と同じ瞬間に bob の「編集」を押しても、遅れて届いた alice の結果で alice の編集に戻さない', async () => {
    renderBuilder();
    await screen.findByText('@alice', { selector: 'span' });
    fireEvent.click(within(row('alice')).getByRole('button', { name: HC.edit }));
    await waitFor(() => expect(nameInput()).toHaveValue('Alice'));
    fireEvent.change(nameInput(), { target: { value: 'Alice 2' } });
    await waitFor(() => expect(updateButtons()[0]).toBeEnabled());
    const bobEdit = within(row('bob')).getByRole('button', { name: HC.edit });
    fireEvent.click(updateButtons()[0]);
    expect(bobEdit).toBeEnabled();
    fireEvent.click(bobEdit);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 10, config: { to: ALICE_TO, name: 'Alice 2' } });
    await waitFor(() => expect(nameInput()).toHaveValue('Bob'));

    await answerPublish(0, 11);
    expect(within(row('bob')).getByText(HC.editingBadge)).toBeInTheDocument();
    expect(nameInput()).toHaveValue('Bob');
    fireEvent.change(nameInput(), { target: { value: 'Bob 2' } });
    await waitFor(() => expect(updateButtons()[0]).toBeEnabled());
    fireEvent.click(updateButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toMatchObject({ handle: 'bob', expectedUpdatedAt: 10, config: { to: BOB_TO, name: 'Bob 2' } });
  });

  it('入れ替えていなければ、届いた結果で基準を進める (続けて更新すると新しい更新時刻で送る)', async () => {
    await editAliceAndPublish();
    await answerPublish(0, 11);
    fireEvent.change(nameInput(), { target: { value: 'Alice 3' } });
    await waitFor(() => expect(updateButtons()[0]).toBeEnabled());
    fireEvent.click(updateButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 11, config: { to: ALICE_TO, name: 'Alice 3' } });
  });

  it('公開の途中に編集中の @handle を削除して編集をやめたら、遅れて届いた結果で alice の編集に戻さない', async () => {
    await editAliceAndPublish();
    fireEvent.click(within(row('alice')).getByRole('button', { name: HC.delete }));
    fireEvent.click(await screen.findByRole('button', { name: HC.releaseModalConfirm }));
    await waitFor(() => expect(deletes).toEqual(['/api/handle/alice']));
    // 「編集をやめる」と同じ: 編集に入る前の下書き (別の受取先) に戻る。
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));

    await answerPublish(0, 11);
    // 届いた結果は、戻した下書きのものではない。alice の編集 (編集中の印・「公開を更新」) に戻さない。
    await waitFor(() => expect(screen.getAllByRole('button', { name: HC.barPublish })[0]).toBeInTheDocument());
    expect(screen.queryByText(HC.editingBadge)).not.toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: HC.barUpdate })).toHaveLength(0);
    expect(nameInput()).toHaveValue('Draft');
    // 戻した下書きの受取先で alice を送り直す道は無い (送ったのは最初の 1 回だけ)。
    expect(posts).toHaveLength(1);
  });

  it('競合の案内は送った下書きのときだけ出す (bob の編集に入った後は、alice の「再読込」で bob の下書きを置き換えない)', async () => {
    postConflict = true;
    await editAliceAndPublish();
    expect(await screen.findByRole('button', { name: HC.reload })).toBeInTheDocument();
    fireEvent.click(within(row('bob')).getByRole('button', { name: HC.edit }));
    await waitFor(() => expect(nameInput()).toHaveValue('Bob'));
    expect(screen.queryByRole('button', { name: HC.reload })).not.toBeInTheDocument();
    expect(screen.queryByText(HC.conflictError)).not.toBeInTheDocument();
  });

  it('競合の「再読込」を待つ間に bob の編集に入ったら、遅れて届いた読み直しで bob の下書きを alice に置き換えない', async () => {
    postConflict = true;
    await editAliceAndPublish();
    const reload = await screen.findByRole('button', { name: HC.reload });
    holdMine = true;
    fireEvent.click(reload);
    await waitFor(() => expect(pendingMine).toHaveLength(1));
    // 公開は終わっている (競合) ので bob の編集に入れる。
    fireEvent.click(within(row('bob')).getByRole('button', { name: HC.edit }));
    await waitFor(() => expect(nameInput()).toHaveValue('Bob'));
    fireEvent.change(nameInput(), { target: { value: 'Bob 2' } });

    await act(async () => pendingMine[0]());
    // bob の編集のまま (未保存の入力も残る)。alice の競合の案内 (再読込) は bob の下書きには出さない。
    expect(within(row('bob')).getByText(HC.editingBadge)).toBeInTheDocument();
    expect(nameInput()).toHaveValue('Bob 2');
    expect(screen.queryByRole('button', { name: HC.reload })).not.toBeInTheDocument();
    expect(screen.queryByText(HC.conflictError)).not.toBeInTheDocument();
    holdMine = false;
    postConflict = false;
    fireEvent.click(updateButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts[1]).toMatchObject({ handle: 'bob', expectedUpdatedAt: 10, config: { to: BOB_TO, name: 'Bob 2' } });
  });
});

