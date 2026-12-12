// 別のタブの下書きを、編集中の @handle の公開に混ぜない (2026-12-12 の外部レビュー・PR-A2)。
// 下書きは localStorage の 1 つのキーで複数のタブに共有され、前面に戻ったときに別のタブの変更を取り込む。共有の下書きには
// 「どの @handle の下書きか」が無いので、取り込むと別の @handle の受取先のまま「公開を更新」し、サーバの楽観ロック
// (expectedUpdatedAt) も通る (公開中の @handle の着金先が黙って変わる)。編集の間と新しい @handle の公開を待つ間は、共有の下書きに
// 書かず、取り込まない。jsdom の 1 つの window で、別のタブは localStorage を直接書くか、Builder をもう 1 つ描いて見立てる
// (focus は両方に届く)。claim panel は mock しない。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within, type RenderResult } from '@testing-library/react';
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
  useSiweSession: () => ({ isSignedIn: true, sessionAddress: OWNER, signIn: vi.fn(), isSigningIn: false, signInError: null }),
}));
vi.mock('@/hooks/useOrigin', () => ({ useOrigin: () => 'https://test.local' }));
vi.mock('@/hooks/useResolveAddress', () => ({ useResolveAddress: () => ({ data: null }) }));
vi.mock('@/components/ConnectButton', () => ({ ConnectButton: () => <button type="button">Connect wallet</button> }));
vi.mock('@/components/AddressInput', () => ({
  AddressInput: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input data-testid="addr" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

import { HandleProfileBuilder } from '@/components/HandleProfileBuilder';
import { draftFromPublished } from '@/components/handle-profile-builder/draft';

const HC = ja.HandleClaim;

const owned = (handle: string, to: string, name: string, updatedAt = 10): OwnedHandle => ({
  handle,
  config: { to, name, methods: [{ token: 'jpyc', chain: 'polygon' }, { token: 'jpyc', chain: 'kaia' }] },
  updatedAt,
});

let handles: OwnedHandle[];
let posts: Array<Record<string, unknown>>;
let pendingPosts: Array<(response: Response) => void>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  handles = [owned('alice', ALICE_TO, 'Alice'), owned('bob', BOB_TO, 'Bob')];
  posts = [];
  pendingPosts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/handle' && init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Promise<Response>((resolve) => pendingPosts.push(resolve));
      }
      if (url === '/api/handle') return json({ ok: true, handles, max: 5, imageUpload: false });
      if (url.startsWith('/api/handle/')) {
        const name = url.slice('/api/handle/'.length);
        return json({ ok: true, available: !handles.some((h) => h.handle === name) });
      }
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
const publishButtons = () => screen.getAllByRole('button', { name: HC.barPublish });
const nameInput = () => screen.getByRole('textbox', { name: /^表示名/ });
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, unknown>;
/** 別のタブが下書きを保存した (このタブの保存値の上に、項目を書き換える)。 */
const otherTabSaves = (patch: Record<string, unknown>) => localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...stored(), ...patch }));
const focus = () => act(() => { window.dispatchEvent(new Event('focus')); });

async function answer(index: number, body: Record<string, unknown>, status = 200) {
  await act(async () => pendingPosts[index](json(body, status)));
}

async function editAlice() {
  await screen.findByText('@alice', { selector: 'span' });
  fireEvent.click(within(row('alice')).getByRole('button', { name: HC.edit }));
  await waitFor(() => expect(nameInput()).toHaveValue('Alice'));
}

async function renameAndUpdate(name: string, nth: number) {
  fireEvent.change(nameInput(), { target: { value: name } });
  await waitFor(() => expect(updateButtons()[0]).toBeEnabled());
  fireEvent.click(updateButtons()[0]);
  await waitFor(() => expect(posts).toHaveLength(nth));
}

describe('S1: 編集中の @handle に、別のタブの下書きを混ぜない', () => {
  it('編集中に前面に戻っても、別のタブの下書き (別の受取先) を取り込まない', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
    renderBuilder();
    await editAlice();
    otherTabSaves({ name: 'Bob', to: BOB_TO });
    focus();
    expect(nameInput()).toHaveValue('Alice');
    await renameAndUpdate('Alice 2', 1);
    expect(posts[0]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 10, config: { to: ALICE_TO, name: 'Alice 2' } });
    // 編集中の下書きは共有の下書きに書かない (別のタブの下書きはそのまま)。
    expect(stored()).toMatchObject({ name: 'Bob', to: BOB_TO });
  });
});

describe('S2: 新しい @handle の公開を待つ間', () => {
  async function typeCarolAndPublish() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Carol' }));
    renderBuilder();
    await screen.findByText('@alice', { selector: 'span' });
    fireEvent.change(screen.getByPlaceholderText(HC.handlePlaceholder), { target: { value: 'carol' } });
    await waitFor(() => expect(publishButtons()[0]).toBeEnabled(), { timeout: 3000 });
  }

  it('待つ間に前面に戻っても別のタブの受取先を取り込まず、公開の後の更新は公開した受取先のまま', async () => {
    await typeCarolAndPublish();
    fireEvent.click(publishButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ handle: 'carol', config: { to: DRAFT_TO } });
    otherTabSaves({ to: BOB_TO });
    focus();
    handles = [...handles, owned('carol', DRAFT_TO, 'Carol', 11)];
    await answer(0, { ok: true, handle: 'carol', status: 'created', updatedAt: 11 });
    await renameAndUpdate('Carol 2', 2);
    expect(posts[1]).toMatchObject({ handle: 'carol', expectedUpdatedAt: 11, config: { to: DRAFT_TO, name: 'Carol 2' } });
  });

  it('前面に戻った取り込みが画面に出る前に押された「公開する」は送らず、画面に出てから押すと、その受取先で送って結び付ける', async () => {
    await typeCarolAndPublish();
    otherTabSaves({ to: BOB_TO });
    const button = publishButtons()[0];
    act(() => {
      window.dispatchEvent(new Event('focus'));
      button.click();
    });
    // 送る下書き (画面) と結び付く下書き (取り込んだ state) が違うので、受け付けない。
    expect(posts).toHaveLength(0);
    await waitFor(() => expect(publishButtons()[0]).toBeEnabled());
    fireEvent.click(publishButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ handle: 'carol', config: { to: BOB_TO } });
    handles = [...handles, owned('carol', BOB_TO, 'Carol', 11)];
    await answer(0, { ok: true, handle: 'carol', status: 'created', updatedAt: 11 });
    await renameAndUpdate('Carol 2', 2);
    expect(posts[1]).toMatchObject({ handle: 'carol', expectedUpdatedAt: 11, config: { to: BOB_TO, name: 'Carol 2' } });
  });

  it('公開の成功から別の @handle の編集に移ってやめても、編集中の受取先を共有の下書きに書かず、公開した受取先の空の下書きに戻る', async () => {
    await typeCarolAndPublish();
    fireEvent.click(publishButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    handles = [...handles, owned('carol', DRAFT_TO, 'Carol', 11)];
    await answer(0, { ok: true, handle: 'carol', status: 'created', updatedAt: 11 });
    await waitFor(() => expect(within(row('alice')).getByRole('button', { name: HC.edit })).toBeEnabled());
    fireEvent.click(within(row('alice')).getByRole('button', { name: HC.edit }));
    await waitFor(() => expect(nameInput()).toHaveValue('Alice'));
    // 別のタブが、新しい @handle の下書きを保存した。
    otherTabSaves({ name: 'Dave', to: BOB_TO });
    fireEvent.click(screen.getByRole('button', { name: HC.stopEditing }));
    await waitFor(() => expect(nameInput()).toHaveValue(''));
    // 戻した受取先は carol を公開した受取先 (共有の下書きと揃えた値) なので書かない。alice の受取先も書かない。
    expect(stored().to).toBe(BOB_TO);
    focus();
    await waitFor(() => expect(stored().to).toBe(BOB_TO));
  });

  it('新しい @handle の「公開する」を同じ瞬間に 2 回押しても送るのは 1 本だけ (並んだ前の成功が、後の公開の編集対象と基準を戻さない)', async () => {
    await typeCarolAndPublish();
    const button = publishButtons()[0];
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(posts).toHaveLength(1));
    otherTabSaves({ to: BOB_TO });
    focus();
    handles = [...handles, owned('carol', DRAFT_TO, 'Carol', 11)];
    await answer(0, { ok: true, handle: 'carol', status: 'created', updatedAt: 11 });
    await renameAndUpdate('Carol 2', 2);
    expect(posts[1]).toMatchObject({ handle: 'carol', expectedUpdatedAt: 11, config: { to: DRAFT_TO, name: 'Carol 2' } });
  });

  it('公開が失敗したら、新規の下書きの同期に戻る (次に前面に戻ったとき、別のタブの変更を取り込む)', async () => {
    await typeCarolAndPublish();
    fireEvent.click(publishButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    otherTabSaves({ name: 'Carol (other tab)' });
    focus();
    expect(nameInput()).toHaveValue('Carol');
    await answer(0, { ok: false, error: 'boom' }, 500);
    expect(nameInput()).toHaveValue('Carol');
    focus();
    await waitFor(() => expect(nameInput()).toHaveValue('Carol (other tab)'));
  });
});

describe('S3: 編集に入る操作と同じ瞬間の focus', () => {
  it('編集に入る setState が確定する前に前面に戻っても、読み込んだ内容に別のタブの値を入れない', async () => {
    // 下書きの受取先が公開中と同じ (= 読み込んだ下書きと base が同じ単位)。
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: ALICE_TO, name: 'Draft' }));
    renderBuilder();
    await screen.findByText('@alice', { selector: 'span' });
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    otherTabSaves({ to: BOB_TO });
    const edit = within(row('alice')).getByRole('button', { name: HC.edit });
    act(() => {
      edit.click();
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(nameInput()).toHaveValue('Alice'));
    await renameAndUpdate('Alice 2', 1);
    expect(posts[0]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 10, config: { to: ALICE_TO, name: 'Alice 2' } });
  });
});

/** 2 つ目のタブ (Builder をもう 1 つ描く・自分の QueryClient)。問い合わせはそのタブの中だけを見る。 */
function renderTab() {
  const view: RenderResult = renderBuilder();
  const q = within(view.container);
  return {
    q,
    row: (handle: string) => q.getByText(`@${handle}`, { selector: 'span' }).closest('li') as HTMLElement,
    nameInput: () => q.getByRole('textbox', { name: /^表示名/ }),
    publishButtons: () => q.getAllByRole('button', { name: HC.barPublish }),
  };
}

describe('S4: 編集をやめて戻した下書き', () => {
  it('別のタブが別の @handle を編集・変更しても共有の下書きに書かないので、戻した下書きは編集前のまま', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: ALICE_TO, name: 'Draft' }));
    const a = renderTab();
    const b = renderTab();
    await a.q.findByText('@alice', { selector: 'span' });
    await b.q.findByText('@bob', { selector: 'span' });
    fireEvent.click(within(a.row('alice')).getByRole('button', { name: HC.edit }));
    await waitFor(() => expect(a.nameInput()).toHaveValue('Alice'));
    fireEvent.click(within(b.row('bob')).getByRole('button', { name: HC.edit }));
    await waitFor(() => expect(b.nameInput()).toHaveValue('Bob'));
    fireEvent.change(b.nameInput(), { target: { value: 'Bob 2' } });
    focus();
    expect(stored()).toMatchObject({ name: 'Draft', to: ALICE_TO });
    fireEvent.click(a.q.getByRole('button', { name: HC.stopEditing }));
    await waitFor(() => expect(a.nameInput()).toHaveValue('Draft'));
    focus();
    expect(a.nameInput()).toHaveValue('Draft');
    fireEvent.change(a.q.getByPlaceholderText(HC.handlePlaceholder), { target: { value: 'carol' } });
    await waitFor(() => expect(a.publishButtons()[0]).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(a.publishButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ handle: 'carol', config: { to: ALICE_TO, name: 'Draft' } });
  });

  it('逆向き: 新規作成のタブの下書きを、別のタブが @handle の編集に入っても書き換えない', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Carol' }));
    const a = renderTab();
    const b = renderTab();
    await a.q.findByText('@alice', { selector: 'span' });
    await b.q.findByText('@alice', { selector: 'span' });
    fireEvent.change(a.q.getByPlaceholderText(HC.handlePlaceholder), { target: { value: 'carol' } });
    fireEvent.click(within(b.row('alice')).getByRole('button', { name: HC.edit }));
    await waitFor(() => expect(b.nameInput()).toHaveValue('Alice'));
    fireEvent.change(b.nameInput(), { target: { value: 'Alice 2' } });
    focus();
    expect(stored()).toMatchObject({ name: 'Carol', to: DRAFT_TO });
    expect(a.nameInput()).toHaveValue('Carol');
    await waitFor(() => expect(a.publishButtons()[0]).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(a.publishButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ handle: 'carol', config: { to: DRAFT_TO, name: 'Carol' } });
  });

  it('戻した後は新規の下書きの同期に戻る (その後の別のタブの変更は、前面に戻ったとき取り込む)', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
    renderBuilder();
    await editAlice();
    fireEvent.click(screen.getByRole('button', { name: HC.stopEditing }));
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    expect(stored()).toMatchObject({ name: 'Draft', to: DRAFT_TO });
    otherTabSaves({ name: 'Draft (other tab)' });
    focus();
    await waitFor(() => expect(nameInput()).toHaveValue('Draft (other tab)'));
  });
});

describe('下書きを入れ替えた直後の古い画面のボタン', () => {
  it('編集をやめた描画が確定する前に別の @handle の「編集」を押しても入らず、戻した下書きを保つ', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
    renderBuilder();
    await editAlice();
    const stop = screen.getByRole('button', { name: HC.stopEditing });
    const editBob = within(row('bob')).getByRole('button', { name: HC.edit });
    act(() => {
      stop.click();
      editBob.click();
    });
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    expect(within(row('bob')).getByRole('button', { name: HC.edit })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: HC.stopEditing })).not.toBeInTheDocument();
    expect(stored()).toMatchObject({ name: 'Draft', to: DRAFT_TO });
  });

  it('編集をやめた描画が確定する前に「公開を更新」を押しても送らず、戻した下書きを保つ', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
    renderBuilder();
    await editAlice();
    fireEvent.change(nameInput(), { target: { value: 'Alice 2' } });
    await waitFor(() => expect(updateButtons()[0]).toBeEnabled());
    const stop = screen.getByRole('button', { name: HC.stopEditing });
    const update = updateButtons()[0];
    act(() => {
      stop.click();
      update.click();
    });
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    await waitFor(() => expect(stored()).toMatchObject({ name: 'Draft', to: DRAFT_TO }));
    expect(posts).toHaveLength(0);
    // 戻した下書きは新規作成の同期に戻っている (このタブだけの下書きのまま残らない)。
    otherTabSaves({ name: 'Draft (other tab)' });
    focus();
    await waitFor(() => expect(nameInput()).toHaveValue('Draft (other tab)'));
  });
});

describe('編集中の @handle が別のタブで削除されていたとき', () => {
  it('公開が競合 (409) になり、再読込で編集を抜けて編集前の下書きに戻る (印も外れる)', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
    renderBuilder();
    await editAlice();
    await renameAndUpdate('Alice 2', 1);
    handles = [owned('alice', ALICE_TO, 'Alice 2', 11), owned('bob', BOB_TO, 'Bob')];
    await answer(0, { ok: true, handle: 'alice', status: 'updated', updatedAt: 11 });
    expect(localStorage.getItem('openpay:handle-profile-editing:v1')).toContain('alice');
    // 別のタブで alice を削除した (サーバは作り直さず、競合を返す)。
    handles = [owned('bob', BOB_TO, 'Bob')];
    await renameAndUpdate('Alice 3', 2);
    expect(posts[1]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 11 });
    await answer(1, { ok: false, error: 'conflict' }, 409);
    fireEvent.click(await screen.findByRole('button', { name: HC.reload }));
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    expect(screen.queryByRole('button', { name: HC.reload })).toBeNull();
    expect(screen.queryByRole('button', { name: HC.barUpdate })).toBeNull();
    expect(localStorage.getItem('openpay:handle-profile-editing:v1')).toBeNull();
    expect(stored()).toMatchObject({ name: 'Draft', to: DRAFT_TO });
  });
});

describe('この画面で組めない記録 (表せない受け取る方法だけ) の編集', () => {
  it('読み込んだ記録の更新時刻を捨てず、受け取る方法を選んで更新すると時刻つきで送る', async () => {
    handles = [
      { handle: 'alice', config: { to: ALICE_TO, name: 'Alice', methods: [{ token: 'usdc', chain: 'polygon' }] }, updatedAt: 10 },
      owned('bob', BOB_TO, 'Bob'),
    ];
    renderBuilder();
    await editAlice();
    // 公開の時刻 (記録の更新時刻) が出る = 更新時刻を持っている。
    await waitFor(() => expect(screen.getByTestId('published-status').querySelector('time[datetime]')).not.toBeNull());
    // 受け取る方法が 0 件 (受取先はある) なので、帯の理由は受け取る方法。
    expect(screen.getAllByText('受取方法を 1 つ以上選んでください。').length).toBeGreaterThan(0);
    expect(screen.queryByText('受取先を設定すると公開できます')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: /^(設定|Settings)$/ })[0]);
    fireEvent.click(screen.getByRole('checkbox', { name: 'JPYC (Polygon)' }));
    await waitFor(() => expect(updateButtons()[0]).toBeEnabled());
    fireEvent.click(updateButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 10, config: { to: ALICE_TO, name: 'Alice' } });
    // この画面が送るのは、画面で選んだ受け取る方法だけ (表せない USDC の Polygon は外れる・混ざった記録と同じ)。
    const sent = (posts[0].config as { methods: Array<{ token: string; chain: string }> }).methods;
    expect(sent.map((m) => `${m.token}:${m.chain}`)).toEqual(['jpyc:polygon']);
  });
});

describe('開き直したとき (再読み込み・タブの切り替え) と共有の下書き', () => {
  it('自動で編集に入って更新したら、共有の下書きは書き換えず、開き直すと編集していた @handle の編集に戻る', async () => {
    handles = [owned('alice', ALICE_TO, 'Alice')];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(draftFromPublished(handles[0].config)));
    const first = renderBuilder();
    expect(await screen.findByTestId('published-status')).toBeInTheDocument();
    expect(nameInput()).toHaveValue('Alice');
    await renameAndUpdate('Alice 2', 1);
    expect(posts[0]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 10, config: { to: ALICE_TO, name: 'Alice 2' } });
    handles = [owned('alice', ALICE_TO, 'Alice 2', 11)];
    await answer(0, { ok: true, handle: 'alice', status: 'updated', updatedAt: 11 });
    expect(stored()).toMatchObject({ name: 'Alice', to: ALICE_TO });
    first.unmount();
    renderBuilder();
    expect(await screen.findByTestId('published-status')).toBeInTheDocument();
    await waitFor(() => expect(nameInput()).toHaveValue('Alice 2'));
    await renameAndUpdate('Alice 3', 2);
    expect(posts[1]).toMatchObject({ handle: 'alice', expectedUpdatedAt: 11, config: { to: ALICE_TO, name: 'Alice 3' } });
  });

  it('新しい @handle を公開して更新した後に開き直しても、その @handle の編集に戻る', async () => {
    handles = [];
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Carol' }));
    const first = renderBuilder();
    await waitFor(() => expect(nameInput()).toHaveValue('Carol'));
    fireEvent.change(screen.getByPlaceholderText(HC.handlePlaceholder), { target: { value: 'carol' } });
    await waitFor(() => expect(publishButtons()[0]).toBeEnabled(), { timeout: 3000 });
    fireEvent.click(publishButtons()[0]);
    await waitFor(() => expect(posts).toHaveLength(1));
    handles = [owned('carol', DRAFT_TO, 'Carol', 11)];
    await answer(0, { ok: true, handle: 'carol', status: 'created', updatedAt: 11 });
    await renameAndUpdate('Carol 2', 2);
    handles = [owned('carol', DRAFT_TO, 'Carol 2', 12)];
    await answer(1, { ok: true, handle: 'carol', status: 'updated', updatedAt: 12 });
    first.unmount();
    renderBuilder();
    expect(await screen.findByTestId('published-status')).toBeInTheDocument();
    await waitFor(() => expect(nameInput()).toHaveValue('Carol 2'));
    await renameAndUpdate('Carol 3', 3);
    expect(posts[2]).toMatchObject({ handle: 'carol', expectedUpdatedAt: 12, config: { to: DRAFT_TO, name: 'Carol 3' } });
  });

  it('編集をやめたら印を外す (開き直しても、戻した下書きのまま新規作成で開く)', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
    handles = [owned('alice', ALICE_TO, 'Alice')];
    const first = renderBuilder();
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    fireEvent.click(await screen.findByRole('button', { name: HC.edit }));
    await waitFor(() => expect(nameInput()).toHaveValue('Alice'));
    fireEvent.click(screen.getByRole('button', { name: HC.stopEditing }));
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    first.unmount();
    renderBuilder();
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('published-status')).toBeNull();
  });

  it('編集中の @handle の更新が成功しても、別のタブの新規作成の下書きを書き換えない', async () => {
    handles = [owned('alice', ALICE_TO, 'Alice')];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(draftFromPublished(handles[0].config)));
    renderBuilder();
    expect(await screen.findByTestId('published-status')).toBeInTheDocument();
    // 別のタブが、新しい @handle の下書きを保存した。
    otherTabSaves({ name: 'Carol', to: BOB_TO });
    await renameAndUpdate('Alice 2', 1);
    await answer(0, { ok: true, handle: 'alice', status: 'updated', updatedAt: 11 });
    expect(stored()).toMatchObject({ name: 'Carol', to: BOB_TO });
  });

  it('共有の下書きが未公開の新規入力なら、更新が成功しても書き換えず、編集をやめたらそれに戻る', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ to: DRAFT_TO, name: 'Draft' }));
    renderBuilder();
    await editAlice();
    await renameAndUpdate('Alice 2', 1);
    handles = [owned('alice', ALICE_TO, 'Alice 2', 11), owned('bob', BOB_TO, 'Bob')];
    await answer(0, { ok: true, handle: 'alice', status: 'updated', updatedAt: 11 });
    await waitFor(() => expect(screen.getByRole('button', { name: HC.stopEditing })).toBeEnabled());
    expect(stored()).toMatchObject({ name: 'Draft', to: DRAFT_TO });
    fireEvent.click(screen.getByRole('button', { name: HC.stopEditing }));
    await waitFor(() => expect(nameInput()).toHaveValue('Draft'));
    expect(stored()).toMatchObject({ name: 'Draft', to: DRAFT_TO });
  });
});
