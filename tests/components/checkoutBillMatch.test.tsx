// Circle 以外のガスレスで、別の注文の支払いの結果を、この注文の完了・控え・お店への戻りにしないこと (money-path)。
// 本物で通すもの: CheckoutForm・経路・useBatchPayment・記録 (localStorage)。bundler・見積もり・ウォレットは偽物。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { getAddress, type Hex } from 'viem';
import { baseSepolia } from 'viem/chains';
import messages from '@/messages/ja.json';
import { CheckoutForm } from '@/components/CheckoutForm';
import { PAYER_RECEIPTS_STORAGE_KEY } from '@/lib/payerReceipt';
import { createFakeBundlerWorld, fakePimlicoClients, lostResponse } from '../_helpers/fakePimlicoBundler';
import { mockHook } from '../_helpers/wagmiMock';

vi.mock('@/hooks/useSmartAccount', () => ({ useSmartAccount: vi.fn() }));
vi.mock('wagmi', () => ({
  useAccount: vi.fn(),
  useWalletClient: vi.fn(() => ({ data: undefined })),
  usePublicClient: vi.fn(() => undefined),
  useReadContract: vi.fn(() => ({ data: 1_000_000_000n, isLoading: false, error: null })),
  useSwitchChain: vi.fn(() => ({ switchChain: vi.fn(), isPending: false })),
  useConnect: vi.fn(() => ({ connectors: [], connect: vi.fn(), isPending: false, error: null })),
  useDisconnect: vi.fn(() => ({ disconnect: vi.fn() })),
  useSignMessage: vi.fn(() => ({ signMessageAsync: vi.fn(), isPending: false })),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/env', async (o) => { const a = await o<typeof import('@/lib/env')>(); return { ...a, env: { ...a.env, enableCirclePaymaster: false } }; });
vi.mock('@/lib/pimlico', async (o) => ({ ...(await o<typeof import('@/lib/pimlico')>()), createPimlico: () => ({
  getTokenQuotes: async () => [{ exchangeRate: 3_000_000_000n, postOpGas: 20_000n }],
  getUserOperationGasPrice: async () => ({ standard: { maxFeePerGas: 1_000_000_000n } }),
}) }));
vi.mock('@/hooks/useStandardPayment', () => ({ useStandardPayment: () => ({ mutate: vi.fn(), retryFee: vi.fn(), retryReceipt: vi.fn(), phase: 'idle', isPending: false, isSuccess: false, isError: false, isFeeError: false, isMerchantError: false, isUnknown: false, error: null, isRestoring: false, hasActiveIntent: false, hasAttempt: false, restoredFromStorage: false, restoredAttempt: false }) }));
vi.mock('@/hooks/useJpycEip3009Payment', () => ({ useJpycEip3009Payment: () => ({ data: undefined, error: null, isPending: false, mutate: vi.fn(), variables: undefined, recoveryState: null, isRestoring: false, hasActiveIntent: false }) }));
vi.mock('@/hooks/useRelayHealth', () => ({ useRelayHealth: () => ({ degraded: false }) }));
vi.mock('@/hooks/useGaslessUnsupportedWallet', () => ({ useGaslessUnsupportedWallet: () => false }));
vi.mock('@/components/CrossChainHint', () => ({ CrossChainHint: () => null }));
vi.mock('@/components/ConnectButton', () => ({ ConnectButton: () => null }));
vi.mock('@/lib/paymentLog', async (o) => ({ ...(await o<typeof import('@/lib/paymentLog')>()), logPaymentEvent: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
import { useSmartAccount } from '@/hooks/useSmartAccount';
import { useAccount } from 'wagmi';

const RECHECK = messages.CheckoutForm.responseUnknownRetryButton;
const assign = vi.fn();
const receipts = () => JSON.parse(window.localStorage.getItem(PAYER_RECEIPTS_STORAGE_KEY) ?? '[]') as Array<{ orderId?: string }>;

function open(orderId: string) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
  const { container } = render(
    <NextIntlClientProvider locale="ja" messages={messages as never}>
      <QueryClientProvider client={client}>
        <CheckoutForm params={{ to: getAddress('0x1111111111111111111111111111111111111111'), token: 'usdc', chain: 'base', gas: 'customer', mode: 'gasless', orderId, items: [{ name: orderId, qty: 1, price: '99' }], successUrl: 'https://shop.example/done' }} />
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
  return {
    container,
    pay: () => within(container).getAllByRole('button').find((b) => /支払う/.test(b.textContent ?? '')) as HTMLButtonElement,
    recheck: () => within(container).getByText(RECHECK),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.stubGlobal('location', { assign, origin: 'http://localhost', search: '', pathname: '/', hash: '', host: 'localhost', hostname: 'localhost', protocol: 'http:', href: 'http://localhost/' });
  mockHook(useAccount, { chainId: baseSepolia.id, address: getAddress('0x3333333333333333333333333333333333333333'), isConnected: true, chain: baseSepolia });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('別の注文の支払いを確かめている間は止まり、結果が分かっても、この注文の完了にしない。その注文の画面では完了する', async () => {
  const world = createFakeBundlerWorld({ chainId: baseSepolia.id });
  const fake = fakePimlicoClients({ world });
  mockHook(useSmartAccount, { data: fake.data, isLoading: false, error: null });
  let hash: Hex = '0x';
  fake.bundlerSend.mockImplementationOnce(async ({ params }) => { hash = world.accept(params[0]); throw lostResponse(); });
  const b = open('order-B');
  const a = open('order-A');
  await waitFor(() => { expect(a.pay().disabled).toBe(false); expect(b.pay().disabled).toBe(false); }, { timeout: 8_000 });
  fireEvent.click(a.pay());
  await waitFor(a.recheck, { timeout: 8_000 });
  world.mine(hash);

  fireEvent.click(b.pay());
  await waitFor(b.recheck, { timeout: 8_000 });
  fireEvent.click(b.recheck());
  await waitFor(() => expect(within(b.container).queryByText(RECHECK)).toBeNull(), { timeout: 8_000 });
  // B の画面にも、確かめた取引は出る。
  await waitFor(() => expect(b.container.textContent).toContain('0xbbbb'), { timeout: 8_000 });
  expect(assign).not.toHaveBeenCalled();
  expect(receipts().filter((r) => r.orderId === 'order-B')).toEqual([]);

  fireEvent.click(a.recheck());
  await waitFor(() => expect(assign).toHaveBeenCalled(), { timeout: 12_000 });
  for (const [url] of assign.mock.calls) expect(String(url)).toContain('order_id=order-A');
  expect(fake.signUserOperation).toHaveBeenCalledTimes(1);
}, 40_000);
