// 再検証が本番 (mainnet) にしか無いもの (自社商品・directory の掲載元) を見に行くかの配線 (lib/x402/reverifyScope.ts)。
// route のテストはこの値を mock で切り替えるので、本物の値がビルドのネットワーク (NEXT_PUBLIC_NETWORK_ENV) から決まることは
// ここで確かめる (true に固定すると、テストネットのステージングが本番の /api/paid/* と第三者のサイトを見に行く)。
import { afterEach, describe, expect, it, vi } from 'vitest';

async function load(networkEnv: string) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_NETWORK_ENV', networkEnv);
  return import('@/lib/x402/reverifyScope');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('REVERIFY_MAINNET_TARGETS', () => {
  it('mainnet のビルドでは true (本番は今までどおり自社商品と directory も確かめる)', async () => {
    expect((await load('mainnet')).REVERIFY_MAINNET_TARGETS).toBe(true);
  });

  it('testnet のビルドでは false (testnet.open-pay.jp のステージング)', async () => {
    expect((await load('testnet')).REVERIFY_MAINNET_TARGETS).toBe(false);
  });
});
