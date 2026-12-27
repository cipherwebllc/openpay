import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const wallet = vi.hoisted(() => ({ switchChain: vi.fn(), isPending: false }));
vi.mock('wagmi', () => ({ useSwitchChain: () => wallet }));

import { useAutoSwitchChain } from '@/hooks/useAutoSwitchChain';

type Props = { required: number; wrong: boolean; running: boolean };
const setup = (initialProps: Props) =>
  renderHook(({ required, wrong, running }: Props) => useAutoSwitchChain(required, wrong, running), { initialProps });

beforeEach(() => { wallet.switchChain.mockReset(); });

describe('useAutoSwitchChain', () => {
  it('開いたときにチェーンが違えば、1 回だけ切り替える', () => {
    const view = setup({ required: 137, wrong: true, running: false });
    expect(wallet.switchChain).toHaveBeenCalledExactlyOnceWith({ chainId: 137 });
    view.rerender({ required: 137, wrong: false, running: false });
    view.rerender({ required: 137, wrong: true, running: false });
    expect(wallet.switchChain).toHaveBeenCalledOnce();
  });

  it('別チェーン払いの実行中も、終わった後も、支払い元のチェーンから戻さない', () => {
    const view = setup({ required: 137, wrong: false, running: false });
    view.rerender({ required: 137, wrong: false, running: true });
    view.rerender({ required: 137, wrong: true, running: true });
    view.rerender({ required: 137, wrong: true, running: false });
    expect(wallet.switchChain).not.toHaveBeenCalled();
  });

  it('受取チェーンにいるまま実行が終わっても、その後の切り替えは手動に任せる', () => {
    const view = setup({ required: 137, wrong: false, running: false });
    view.rerender({ required: 137, wrong: false, running: true });
    view.rerender({ required: 137, wrong: false, running: false });
    view.rerender({ required: 137, wrong: true, running: false });
    expect(wallet.switchChain).not.toHaveBeenCalled();
  });

  it('別チェーン払いの後でも、受取チェーンが変わったら、そのチェーンへ 1 回切り替える', () => {
    const view = setup({ required: 137, wrong: false, running: true });
    view.rerender({ required: 8453, wrong: true, running: false });
    expect(wallet.switchChain).toHaveBeenCalledExactlyOnceWith({ chainId: 8453 });
  });
});
