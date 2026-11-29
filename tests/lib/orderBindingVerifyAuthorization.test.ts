// verifyOrderBinding の成功の結果に足した 2 つ (authorization・authorizationCount) が入る条件と、
// 支払いごとの冪等鍵 (orderUsedAuthKey) の形。判定そのもの (どの入力を通し、どれを断るか) は
// orderBindingVerify.test.ts が固定している。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyOrderBinding } from '@/lib/order/orderBindingVerify';
import { orderUsedAuthKey, orderUsedKey } from '@/lib/orderRelay';
import { bindingFixture, BIND_FEE, BIND_PAYER, bindTransfer } from '../_helpers/orderBinding';

vi.mock('@/lib/relay/forwarderConfig', async (original) => ({
  ...await original<typeof import('@/lib/relay/forwarderConfig')>(),
  configuredJpycForwarderFor: () => '0x3333333333333333333333333333333333333333',
}));

const input = {
  chainId: 80002,
  tokenAddress: '0x0000000000000000000000000000000000000abc',
  merchant: '0x9999999999999999999999999999999999999999',
  handle: 'alice',
  orderId: 'test',
  items: [{ name: 'Tea', qty: 1, price: '1000' }],
};
type Fixture = ReturnType<typeof bindingFixture>;
function check(f: Fixture, logs = f.logs, body: Record<string, unknown> = f.body) {
  return verifyOrderBinding({
    body, chainId: f.order.chainId, merchant: f.order.merchant, token: f.order.tokenAddress, handle: 'alice', logs, feeReceiver: BIND_FEE,
  });
}

afterEach(() => vi.unstubAllEnvs());

describe('verifyOrderBinding: authorization と authorizationCount', () => {
  it('recover (forwarder の settle がただ 1 つ合った): その支払いの署名者と nonce・AuthorizationUsed の数 1', () => {
    const f = bindingFixture('recover', input);
    expect(check(f)).toMatchObject({
      ok: true, kind: 'relay', authorization: { authorizer: BIND_PAYER, nonce: f.nonce }, authorizationCount: 1,
    });
  });

  it('2 つの支払いが束ねられた receipt: 自分の注文の支払いだけを選び、数は 2', () => {
    const f = bindingFixture('recover', input, 50n * 10n ** 18n);
    const other = bindingFixture('recover', { ...input, orderId: 'other', merchant: '0x8888888888888888888888888888888888888888' }, 9000n * 10n ** 18n);
    expect(other.nonce).not.toBe(f.nonce);
    for (const logs of [[...other.logs, ...f.logs], [...f.logs, ...other.logs]]) {
      const result = check(f, logs);
      expect(result).toMatchObject({
        ok: true, value: 50n * 10n ** 18n, authorization: { authorizer: BIND_PAYER, nonce: f.nonce }, authorizationCount: 2,
      });
      expect(result.ok && result.order?.orderId).toBe('test');
    }
  });

  it('数えるのは対象の token の AuthorizationUsed だけ (ほかの emitter の同じ形の log は数えない)', () => {
    const f = bindingFixture('recover', input);
    const lookalike = { ...f.logs[0], address: BIND_FEE };
    expect(check(f, [lookalike, ...f.logs])).toMatchObject({ ok: true, authorizationCount: 1 });
  });

  it('bind なしの recover (ENFORCE オフの移行の道): authorization は付くが order が無い (route は multi にしない)', () => {
    vi.stubEnv('ENABLE_ORDER_BIND_ENFORCE', 'false');
    const f = bindingFixture('recover', input);
    const { bind: _bind, ...body } = f.body;
    const result = check(f, f.logs, body);
    expect(result).toMatchObject({
      ok: true, kind: 'relay', bindingMissing: true, authorization: { authorizer: BIND_PAYER, nonce: f.nonce }, authorizationCount: 1,
    });
    expect(result).not.toHaveProperty('order');
  });

  it('free (forwarder を通らない): authorization は付けない・数は 1', () => {
    const f = bindingFixture('free', input);
    const result = check(f);
    expect(result).toMatchObject({ ok: true, kind: 'relay', authorizationCount: 1 });
    expect(result).not.toHaveProperty('authorization');
  });

  it('通常の送金 (standard): どちらも付けない', () => {
    const f = bindingFixture('free', input);
    const { bind: _bind, ...body } = f.body;
    expect(check(f, [bindTransfer(f.order.tokenAddress, BIND_FEE, f.order.merchant, 1000n)], body)).toEqual({ ok: true, kind: 'standard' });
  });

  it('断る結果には付けない (settle が合わない・dust)', () => {
    const f = bindingFixture('recover', input);
    expect(check(f, f.logs, { ...f.body, orderId: 'stolen' })).toEqual({ ok: false, reason: 'settlement_unmatched' });
    const dust = bindingFixture('recover', input, 1n);
    expect(check(dust)).toEqual({ ok: false, reason: 'below_dust' });
  });
});

describe('orderUsedAuthKey', () => {
  const token = '0x0000000000000000000000000000000000000ABC';
  const authorizer = '0xAbCAbCabcAbCAbcAbcAbCABcabcAbCABcaBCaBcA';
  const nonce = `0x${'AB'.repeat(32)}`;

  it('chainId + token + 署名者 + nonce (すべて小文字)', () => {
    expect(orderUsedAuthKey(137, token, authorizer, nonce))
      .toBe(`order:used:auth:137:${token.toLowerCase()}:${authorizer.toLowerCase()}:0x${'ab'.repeat(32)}`);
  });

  it('txHash の鍵 (order:used:<chainId>:<txHash>) と重ならない', () => {
    expect(orderUsedAuthKey(137, token, authorizer, nonce).startsWith('order:used:137:')).toBe(false);
    expect(orderUsedKey(137, nonce).startsWith('order:used:auth:')).toBe(false);
  });
});
