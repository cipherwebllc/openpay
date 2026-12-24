// 画像を送る関数 (lib/images/uploadClient) が、渡した本人を付けて送ること。fetch だけ差し替える。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { postImage } from '@/lib/images/uploadClient';

const WALLET = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const blob = new Blob(['x'], { type: 'image/jpeg' });

afterEach(() => vi.unstubAllGlobals());

function stub(status: number, body: unknown) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('postImage', () => {
  it('本人を付ける・分からないとき (null) は header ごと省く', async () => {
    const fetchMock = stub(200, { ok: true, url: 'https://images.example/a.jpg' });
    expect(await postImage(blob, 'image/jpeg', 'product', WALLET)).toEqual({ ok: true, url: 'https://images.example/a.jpg' });
    await postImage(blob, 'image/jpeg', 'product', null);
    expect(fetchMock.mock.calls.map(([, init]) => init?.headers)).toEqual([
      { 'content-type': 'image/jpeg', 'x-openpay-wallet': WALLET },
      { 'content-type': 'image/jpeg' },
    ]);
  });

  it('本人の違い (401 session_mismatch) は、サインインが要るときと同じ失敗にする', async () => {
    stub(401, { ok: false, error: 'session_mismatch' });
    expect(await postImage(blob, 'image/jpeg', 'product', WALLET)).toEqual({ ok: false, error: 'unauthenticated' });
  });
});
