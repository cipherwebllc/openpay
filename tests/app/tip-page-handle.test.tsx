import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { render } from '@testing-library/react';

// /tip/[address] の handle=: 照会 (tipHandleAvatarFor) を呼ぶ条件と、TipForm に渡す avatarUrl だけを見る。
const tipCard = vi.hoisted(() => ({ tipHandleAvatarFor: vi.fn() }));
vi.mock('@/lib/tipHandleCard', () => tipCard);

const rendered = vi.hoisted(() => ({
  tipForm: [] as Record<string, unknown>[],
  nativeTipForm: [] as Record<string, unknown>[],
}));
vi.mock('@/components/TipForm', () => ({
  TipForm: (props: Record<string, unknown>) => {
    rendered.tipForm.push(props);
    return <div data-testid="tipform" />;
  },
}));
vi.mock('@/components/NativeTipForm', () => ({
  NativeTipForm: (props: Record<string, unknown>) => {
    rendered.nativeTipForm.push(props);
    return <div data-testid="native-tipform" />;
  },
}));
vi.mock('@/components/LocaleSwitcher', () => ({ LocaleSwitcher: () => null }));
vi.mock('next-intl/server', () => ({
  setRequestLocale: () => {},
  getTranslations: async () => {
    const t = (key: string) => key;
    t.raw = (key: string) => key;
    return t;
  },
}));

import TipPage, { generateMetadata } from '@/app/[locale]/tip/[address]/page';

const ADDR = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const AVATAR = 'https://example.com/avatar.png';

async function renderTipPage(search: Record<string, string>) {
  const ui = await TipPage({
    params: Promise.resolve({ locale: 'ja', address: ADDR }),
    searchParams: Promise.resolve(search),
  });
  return render(ui as ReactNode as React.ReactElement);
}

beforeEach(() => {
  tipCard.tipHandleAvatarFor.mockReset();
  tipCard.tipHandleAvatarFor.mockResolvedValue(AVATAR);
  rendered.tipForm.length = 0;
  rendered.nativeTipForm.length = 0;
});

describe('/tip/[address] の handle=', () => {
  it('handle= が無いリンクは照会せず、TipForm の props は今と同じ (avatarUrl なし)', async () => {
    await renderTipPage({ token: 'jpyc', chain: 'polygon', name: '山田' });
    expect(tipCard.tipHandleAvatarFor).not.toHaveBeenCalled();
    expect(rendered.tipForm).toHaveLength(1);
    expect(rendered.tipForm[0].avatarUrl).toBeUndefined();
    expect(Object.keys(rendered.tipForm[0]).sort()).toEqual(['avatarUrl', 'params']);
  });

  it('handle= があれば正規化した handle と受取先で照会し、結果を avatarUrl に渡す', async () => {
    await renderTipPage({ token: 'jpyc', chain: 'polygon', handle: '@Alice' });
    expect(tipCard.tipHandleAvatarFor).toHaveBeenCalledWith('alice', ADDR);
    expect(rendered.tipForm[0].avatarUrl).toBe(AVATAR);
  });

  it('照会が undefined (不一致など) なら avatarUrl なし', async () => {
    tipCard.tipHandleAvatarFor.mockResolvedValue(undefined);
    await renderTipPage({ token: 'jpyc', chain: 'polygon', handle: 'alice' });
    expect(rendered.tipForm[0].avatarUrl).toBeUndefined();
  });

  it('handle= があっても TipForm の params は handle= 無しと同じ', async () => {
    await renderTipPage({ token: 'jpyc', chain: 'polygon', name: '山田' });
    await renderTipPage({ token: 'jpyc', chain: 'polygon', name: '山田', handle: 'alice' });
    expect(rendered.tipForm[1].params).toStrictEqual(rendered.tipForm[0].params);
  });

  it('形式の違う handle は照会しない (エラーにもしない)', async () => {
    await renderTipPage({ token: 'jpyc', chain: 'polygon', handle: 'a-b' });
    expect(tipCard.tipHandleAvatarFor).not.toHaveBeenCalled();
    expect(rendered.tipForm).toHaveLength(1);
  });

  it('チップの URL 自体が不正なら照会しない', async () => {
    const view = await renderTipPage({ token: 'nope', handle: 'alice' });
    expect(tipCard.tipHandleAvatarFor).not.toHaveBeenCalled();
    expect(rendered.tipForm).toHaveLength(0);
    expect(view.getByText('urlInvalidTitle')).toBeInTheDocument();
  });

  it('native のチップは handle= を読まない (NativeTipForm の props は今と同じ)', async () => {
    await renderTipPage({ native: 'polygon' });
    await renderTipPage({ native: 'polygon', handle: 'alice' });
    expect(tipCard.tipHandleAvatarFor).not.toHaveBeenCalled();
    expect(rendered.nativeTipForm).toHaveLength(2);
    expect(rendered.nativeTipForm[1]).toStrictEqual(rendered.nativeTipForm[0]);
  });

  it('title・description・OG 画像は handle= の有無で同じで、照会もしない', async () => {
    const meta = (search: Record<string, string>) =>
      generateMetadata({
        params: Promise.resolve({ locale: 'ja', address: ADDR }),
        searchParams: Promise.resolve(search),
      });
    const base = { token: 'jpyc', chain: 'polygon', name: '山田' };
    expect(await meta({ ...base, handle: 'alice' })).toEqual(await meta(base));
    expect(tipCard.tipHandleAvatarFor).not.toHaveBeenCalled();
  });
});
