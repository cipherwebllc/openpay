import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl as render } from '../_helpers/i18n';
import userEvent from '@testing-library/user-event';

// 作る画面の「プロフのアバターを出す (任意)」(NEXT_PUBLIC_ENABLE_HANDLES ON)。実辞書 (ja) で描く。
vi.mock('@/hooks/useResolveAddress', () => ({
  useResolveAddress: vi.fn(() => ({ data: null, isFetching: false, error: null })),
}));
vi.mock('wagmi', () => ({
  useAccount: vi.fn(() => ({ address: undefined, isConnected: false })),
}));
const flags = vi.hoisted(() => ({ enableHandles: true }));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get enableTipMessage() {
        return false;
      },
      get enableHandles() {
        return flags.enableHandles;
      },
    },
  };
});
const previewSpy = vi.hoisted(() => vi.fn());
vi.mock('@/components/TipForm', () => ({
  TipForm: (props: { params: { name?: string }; avatarUrl?: string; preview?: boolean }) => {
    previewSpy(props);
    return <div data-testid="mock-tip-form" data-avatar={props.avatarUrl} />;
  },
}));

import { TipEmbedGenerator } from '@/components/TipEmbedGenerator';

const VALID = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const AVATAR = 'https://example.com/alice.png';

type Reply = { status: number; body: unknown };
let replies: Record<string, Reply>;
const fetchMock = vi.fn(async (input: string) => {
  const url = new URL(input, 'http://x');
  const handle = url.pathname.split('/')[3];
  const reply = replies[handle] ?? { status: 200, body: { ok: true, status: 'not_found' } };
  return new Response(JSON.stringify(reply.body), { status: reply.status });
});

beforeEach(() => {
  window.localStorage.clear();
  flags.enableHandles = true;
  previewSpy.mockClear();
  replies = {
    alice: { status: 200, body: { ok: true, status: 'match', name: 'Alice Studio', avatar: AVATAR } },
    noavatar: { status: 200, body: { ok: true, status: 'match' } },
    other: { status: 200, body: { ok: true, status: 'mismatch' } },
    down: { status: 503, body: { ok: false, error: 'unavailable' } },
  };
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** share タブに出ている Tip の URL。 */
function shownUrl(): string {
  const el = screen.getAllByText(/\/tip\/0x/)[0];
  return el.textContent ?? '';
}
const handleInput = () => screen.getByLabelText('プロフのアバターを出す (任意)');
const lastPreviewAvatar = () => previewSpy.mock.lastCall?.[0].avatarUrl as string | undefined;

async function setupWithReceiver() {
  const user = userEvent.setup();
  render(<TipEmbedGenerator />);
  await waitFor(() => screen.getByPlaceholderText(/0x\.\.\./));
  await user.type(screen.getByPlaceholderText(/0x\.\.\./), VALID);
  await waitFor(() => expect(shownUrl()).toContain(`/tip/${VALID}`));
  return user;
}

describe('TipEmbedGenerator — プロフのアバターを出す (handle=)', () => {
  it('一致 → URL は handle 無しの URL の末尾に &handle=alice だけを足したもの・プレビューの丸にアバター', async () => {
    await setupWithReceiver();
    const base = shownUrl();
    expect(base).not.toContain('handle=');
    fireEvent.change(handleInput(), { target: { value: '@Alice' } });
    await waitFor(() => expect(screen.getByText('@alice のアバターが出ます。')).toBeInTheDocument());
    expect(shownUrl()).toBe(`${base}&handle=alice`);
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/handle/alice/tip-card?to=${VALID.toLowerCase()}`);
    await waitFor(() => expect(lastPreviewAvatar()).toBe(AVATAR));
  });

  it('一致の後に打ち直した瞬間、URL とプレビューから前の handle が消える', async () => {
    await setupWithReceiver();
    const base = shownUrl();
    fireEvent.change(handleInput(), { target: { value: 'alice' } });
    await waitFor(() => expect(shownUrl()).toBe(`${base}&handle=alice`));
    act(() => {
      fireEvent.change(handleInput(), { target: { value: 'other' } });
    });
    expect(shownUrl()).toBe(base);
    expect(lastPreviewAvatar()).toBeUndefined();
    await waitFor(() =>
      expect(
        screen.getByText('@other のチップの受取先が、このリンクの受取先と違うので、アバターは出ません。リンクはそのまま使えます。'),
      ).toBeInTheDocument(),
    );
    expect(shownUrl()).toBe(base);

    fireEvent.change(handleInput(), { target: { value: '' } });
    expect(shownUrl()).toBe(base);
  });

  it('アバターの無いプロフは一致なので handle= を付け、プロフに設定すれば出ると伝える', async () => {
    await setupWithReceiver();
    const base = shownUrl();
    fireEvent.change(handleInput(), { target: { value: 'noavatar' } });
    await waitFor(() =>
      expect(
        screen.getByText('@noavatar のプロフにアバターがありません。プロフにアバターを設定すると、このリンクにも出ます。'),
      ).toBeInTheDocument(),
    );
    expect(shownUrl()).toBe(`${base}&handle=noavatar`);
    expect(lastPreviewAvatar()).toBeUndefined();
  });

  it('見つからない・確かめられない → handle= を付けない・確かめ直しのボタン', async () => {
    await setupWithReceiver();
    const base = shownUrl();
    fireEvent.change(handleInput(), { target: { value: 'ghost' } });
    await waitFor(() => expect(screen.getByText('@ghost のプロフが見つかりません。')).toBeInTheDocument());
    expect(shownUrl()).toBe(base);
    expect(screen.getByRole('button', { name: 'もう一度確かめる' })).toBeInTheDocument();
    // 読み上げる状態は文だけ (ボタンを含めない)・確かめ直しのボタンは disabled にしない (フォーカスを外さない)
    const status = document.getElementById('tip-handle-status')!;
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('@ghost のプロフが見つかりません。');
    expect(status.querySelector('button')).toBeNull();
    expect(screen.getByRole('button', { name: 'もう一度確かめる' })).not.toBeDisabled();

    fireEvent.change(handleInput(), { target: { value: 'down' } });
    await waitFor(() =>
      expect(screen.getByText('今は確かめられません。少しおいてから、もう一度お試しください。')).toBeInTheDocument(),
    );
    expect(shownUrl()).toBe(base);
    replies.down = { status: 200, body: { ok: true, status: 'match' } };
    fireEvent.click(screen.getByRole('button', { name: 'もう一度確かめる' }));
    await waitFor(() => expect(shownUrl()).toBe(`${base}&handle=down`));
  });

  it('形式の違う値は止まってから赤い案内・確かめない・ボタンも出さない', async () => {
    await setupWithReceiver();
    fireEvent.change(handleInput(), { target: { value: 'a-b' } });
    await waitFor(() =>
      expect(screen.getByText('@handle は、英小文字・数字・_ の 3〜30 文字です。')).toBeInTheDocument(),
    );
    expect(handleInput()).toHaveAttribute('aria-invalid', 'true');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'もう一度確かめる' })).toBeNull();
  });

  it('受取先が決まる前は確かめない (ボタンも出さない)', async () => {
    render(<TipEmbedGenerator />);
    await waitFor(() => screen.getByPlaceholderText(/0x\.\.\./));
    fireEvent.change(handleInput(), { target: { value: 'alice' } });
    await waitFor(() => expect(screen.getByText('受取先が決まると、確かめられます。')).toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'もう一度確かめる' })).toBeNull();
  });

  it('「プロフの名前を表示名に使う」で表示名の欄と URL の name= に入る (同じなら出さない)', async () => {
    await setupWithReceiver();
    fireEvent.change(handleInput(), { target: { value: 'alice' } });
    const useName = await screen.findByRole('button', { name: 'プロフの名前「Alice Studio」を表示名に使う' });
    fireEvent.click(useName);
    expect(screen.getByPlaceholderText('例: 山田太郎')).toHaveValue('Alice Studio');
    await waitFor(() => expect(shownUrl()).toContain('name=Alice+Studio'));
    expect(shownUrl()).toMatch(/&handle=alice$/);
    expect(screen.queryByRole('button', { name: /プロフの名前/ })).toBeNull();
  });

  it('保存から戻した handle は 500 ms 待たずに確かめ、URL に付く', async () => {
    window.localStorage.setItem(
      'openpay:tip-settings:v2',
      JSON.stringify({ receiver: VALID, handle: 'alice' }),
    );
    render(<TipEmbedGenerator />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1), { timeout: 300 });
    await waitFor(() => expect(shownUrl()).toMatch(/&handle=alice$/));
    expect(handleInput()).toHaveValue('alice');
  });

  it('flag OFF → 欄を出さず、確かめない', async () => {
    flags.enableHandles = false;
    await setupWithReceiver();
    expect(screen.queryByLabelText('プロフのアバターを出す (任意)')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
