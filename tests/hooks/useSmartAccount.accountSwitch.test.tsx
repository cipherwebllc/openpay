// 準備の途中で口座が替わったときに、別の口座の Smart Account を使わないこと。
// permissionless と viem は実物 (SDK がウォレットに「今の口座」を聞く動きを含める)。ウォレットの応答だけを差し替える。
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createPublicClient, createWalletClient, custom, type Address } from 'viem';
import { polygonAmoy } from 'viem/chains';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const wallet = vi.hoisted(() => ({
  address: '',
  client: { data: undefined as unknown, isError: false },
  clientArgs: undefined as unknown,
  publicClient: undefined as unknown,
  detections: [] as Array<() => void>,
}));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: wallet.address, chainId: 80002 }),
  useWalletClient: (args: unknown) => {
    wallet.clientArgs = args;
    return wallet.client;
  },
  usePublicClient: () => wallet.publicClient,
}));
vi.mock('@/lib/accountDetection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/accountDetection')>()),
  detectAccountKind: () =>
    new Promise((resolve) => {
      wallet.detections.push(() =>
        resolve({ kind: 'pimlico-simple-7702', delegateAddress: null }),
      );
    }),
}));

import { useSmartAccount } from '@/hooks/useSmartAccount';
import { defaultDeploymentForSymbol } from '@/lib/tokens';

const A: Address = '0x9999999999999999999999999999999999999999';
const B: Address = '0x8888888888888888888888888888888888888888';
const deployment = defaultDeploymentForSymbol('jpyc');

// ウォレットが「今の口座」として答える口座。
let selected: Address = A;
const provider = {
  request: async ({ method }: { method: string }) => {
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [selected];
    throw new Error(`unexpected ${method}`);
  },
};

function setWallet(address: Address) {
  selected = address;
  wallet.address = address;
  wallet.client = {
    isError: false,
    data: createWalletClient({ account: address, chain: polygonAmoy, transport: custom(provider) }),
  };
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } });
  return renderHook(() => useSmartAccount(deployment), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

type View = ReturnType<typeof mount>;

function switchTo(view: View, address: Address) {
  setWallet(address);
  view.rerender();
}

// 検出が count 件始まるのを待ち、すべて終わらせる。
async function finishDetections(count: number) {
  await waitFor(() => expect(wallet.detections).toHaveLength(count));
  await act(async () => {
    for (const finish of wallet.detections.splice(0)) finish();
  });
}

function builtAddress(view: View): Address | undefined {
  const bundle = view.result.current.data;
  if (!bundle) return undefined;
  if (bundle.provider !== 'pimlico') throw new Error('expected pimlico');
  return bundle.smartAccountClient.account?.address;
}

beforeEach(() => {
  wallet.detections.length = 0;
  setWallet(A);
  wallet.publicClient = createPublicClient({ chain: polygonAmoy, transport: custom(provider) });
});

it('口座が替わらなければ、1 回で組み立てる。walletClient は支払う口座のものを求める', async () => {
  const view = mount();
  expect(wallet.clientArgs).toEqual({ account: A });
  await finishDetections(1);
  await waitFor(() => expect(builtAddress(view)).toBe(A));
  expect(wallet.detections).toHaveLength(0);
});

it('A の準備中に B へ替え、組み立ての後で A に戻しても、A のものだけを使う', async () => {
  const view = mount();
  switchTo(view, B);
  expect(wallet.clientArgs).toEqual({ account: B });
  await finishDetections(2);
  await waitFor(() => expect(builtAddress(view)).toBe(B));

  // A に戻った直後は、wagmi が A の walletClient を取り直している間がある。
  setWallet(A);
  const { client } = wallet;
  wallet.client = { data: undefined, isError: false };
  view.rerender();
  expect(view.result.current).toMatchObject({ data: undefined, error: null });
  wallet.client = client;
  view.rerender();
  // 先に組み立てた B の account を、A のものとして出さない。使わなかった準備の error も出さない。
  expect(view.result.current.data).toBeUndefined();
  expect(view.result.current.isPending).toBe(true);
  expect(view.result.current.error).toBeNull();
  await finishDetections(1);
  await waitFor(() => expect(builtAddress(view)).toBe(A));
});

it('画面の口座のまま、ウォレットだけが別の口座を答えた間は error を出さずに作り直し、戻れば使える', async () => {
  const view = mount();
  selected = B;
  await finishDetections(1);
  // 2 回目が始まった = 1 回目の組み立ては使わなかった。
  await waitFor(() => expect(wallet.detections).toHaveLength(1));
  expect(view.result.current.data).toBeUndefined();
  expect(view.result.current.error).toBeNull();

  selected = A;
  await finishDetections(1);
  await waitFor(() => expect(builtAddress(view)).toBe(A));
});

it('ウォレットが別の口座を答え続けるときは、4 回で止めて、組み立てた client を渡さずに error にする', async () => {
  const view = mount();
  selected = B;
  for (let i = 0; i < 4; i++) await finishDetections(1);
  await waitFor(() => expect(view.result.current.isError).toBe(true));
  expect(wallet.detections).toHaveLength(0);
  expect(view.result.current.data).toBeUndefined();
  expect(view.result.current.error?.message).toContain('Smart Account がまだ初期化されていません');
});

it('walletClient を取得できずに終わったら、準備中のまま止めずに error にし、取得できれば組み立てる', async () => {
  const { client } = wallet;
  wallet.client = { data: undefined, isError: false };
  const view = mount();
  expect(view.result.current).toMatchObject({ fetchStatus: 'idle', error: null });

  wallet.client = { data: undefined, isError: true };
  view.rerender();
  await waitFor(() => expect(view.result.current.isError).toBe(true));
  expect(view.result.current.error?.message).toContain('Smart Account がまだ初期化されていません');
  expect(wallet.detections).toHaveLength(0);

  // wagmi の取り直し: 取得中は isError が false に戻る。
  wallet.client = { data: undefined, isError: false };
  view.rerender();
  wallet.client = client;
  view.rerender();
  await finishDetections(1);
  await waitFor(() => expect(builtAddress(view)).toBe(A));
});

it('準備を終えた口座に戻ったとき、walletClient の取り直しの間は使える状態にせず、取れたら前の準備をそのまま使う', async () => {
  const view = mount();
  await finishDetections(1);
  await waitFor(() => expect(builtAddress(view)).toBe(A));
  const built = view.result.current.data;
  switchTo(view, B);
  await finishDetections(1);
  await waitFor(() => expect(builtAddress(view)).toBe(B));

  setWallet(A);
  const { client } = wallet;
  wallet.client = { data: undefined, isError: false };
  view.rerender();
  expect(view.result.current).toMatchObject({ data: undefined, error: null });
  wallet.client = client;
  view.rerender();
  expect(view.result.current.data).toBe(built);
  expect(wallet.detections).toHaveLength(0);

  // 取り直しに失敗して終わったときは、前の準備を出さずに error にする。
  wallet.client = { data: undefined, isError: true };
  view.rerender();
  expect(view.result.current.data).toBeUndefined();
  await waitFor(() => expect(view.result.current.isError).toBe(true));
});
