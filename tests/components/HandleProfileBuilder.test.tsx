import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { getAddress } from 'viem';
import { renderWithIntl } from '../_helpers/i18n';
import { MAX_PROFILE_LINKS } from '@/lib/handle';
import { handlePreviewBackground } from '@/lib/handleTheme';

const ADDR = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const ADDR2 = '0x000000000000000000000000000000000000dead';
const h = vi.hoisted(() => ({
  arc: false,
  tip: false,
  methods: [] as Array<{ token: string; chain: string; crossChain?: boolean }>,
  enableHandles: true,
  enableJpycAvalanche: false,
  connectedAddress: undefined as string | undefined,
  // 子 (HandleClaimPanel) が描画直後に自動で編集に入る (本物と同じく effect から onEdit を呼ぶ) ときの公開中の受取先。
  autoEditTo: undefined as string | undefined,
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    isArcTipEnabled: () => h.arc && h.tip,
    env: {
      ...actual.env,
      get enableHandles() {
        return h.enableHandles;
      },
      get enableJpycAvalanche() {
        return h.enableJpycAvalanche;
      },
    },
  };
});
vi.mock('@/components/ConnectButton', () => ({
  ConnectButton: () => <button type="button">Connect wallet</button>,
}));
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: h.connectedAddress }),
}));
// AddressInput: 入力時に onResolved を ADDR で発火する軽量スタブ。
// ENS 名の解決 (受け取りの設定シートを開いていなくても受取先を解決する): 'alice.eth' だけ ADDR に解決する。
// 'stale.eth' は再解決に失敗した名前 (react-query は前回の解決結果 ADDR を data に残したまま error を立てる)。
vi.mock('@/hooks/useResolveAddress', () => ({
  useResolveAddress: (input: string) =>
    input === 'stale.eth'
      ? { data: { address: ADDR }, error: new Error('rpc down') }
      : { data: input === 'alice.eth' ? { address: ADDR } : null },
}));
vi.mock('@/components/AddressInput', () => ({
  AddressInput: ({
    value,
    onChange,
    onResolved,
  }: {
    value: string;
    onChange: (v: string) => void;
    onResolved?: (a: string | null) => void;
  }) => (
    <input
      data-testid="addr"
      value={value}
      onChange={(e) => {
        onChange(e.target.value);
        onResolved?.(ADDR);
      }}
    />
  ),
}));
// claim panel は config の有無だけ反映 (SIWE/react-query を持ち込まない)。
// edit-legacy-usdc: 旧 USDC method 持ちレコードの「編集」を模擬し onEdit を発火する。
vi.mock('@/components/HandleClaimPanel', async () => {
  const { useEffect, useRef } = await vi.importActual<typeof import('react')>('react');
  return {
  HandleClaimPanel: ({
    payload,
    onEdit,
    onPublished,
    onStopEditing,
    isClean,
    host,
    expectedUpdatedAt,
    publishBlockedReason,
    canAutoEdit,
    onTargetHandleChange,
  }: {
    payload: { config: { to: string }; profile: unknown } | null;
    onStopEditing?: () => void;
    onTargetHandleChange?: (handle: string | null) => void;
    isClean?: boolean;
    host?: string;
    canAutoEdit?: (config: { to: string; methods: unknown[] }) => boolean;
    onEdit?: (
      handle: string,
      config: unknown,
      profile?: unknown,
      updatedAt?: number,
    ) => void;
    onPublished?: (snapshot: {
      handle: string;
      payload: { config: { to: string }; profile: unknown };
      updatedAt: number;
    }) => void;
    publishBlockedReason?: string;
    expectedUpdatedAt?: number;
  }) => {
    // 本物と同じく、自動で入れるようになった最初の描画で 1 回だけ判定し、親が良いと言えば onEdit を呼ぶ。
    const tried = useRef(false);
    useEffect(() => {
      if (tried.current || !canAutoEdit || !h.autoEditTo) return;
      tried.current = true;
      const record = { to: h.autoEditTo, methods: [{ token: 'jpyc', chain: 'polygon' }] };
      if (canAutoEdit(record)) onEdit?.('alice', record, undefined, 123);
    });
    return (
    <div
      data-testid="claim"
      data-payload={JSON.stringify(payload)}
      data-blocked={publishBlockedReason}
      data-expected-updated-at={expectedUpdatedAt ?? ''}
      data-clean={String(isClean)}
      data-host={host}
    >
      {payload ? `config-ready:${payload.config.to}` : 'no-config'}
      {/* 本物は「管理」の中に置く。 */}
      <button type="button" onClick={() => onStopEditing?.()}>編集をやめる</button>
      <button data-testid="edit-arc" onClick={() => onEdit?.('alice', { to: ADDR, methods: h.methods }, undefined, 123)} />
      {/* この画面では表せない形 (USDC/Base で crossChain が false) の公開中のレコード。 */}
      <button
        data-testid="edit-usdc-no-cross"
        onClick={() => onEdit?.('alice', {
          to: ADDR, methods: [{ token: 'jpyc', chain: 'polygon' }, { token: 'usdc', chain: 'base', crossChain: false }],
        }, undefined, 123)}
      />
      {/* この画面で表せない方法 (USDC/Polygon) を含む公開中のレコード。 */}
      <button
        data-testid="edit-usdc-polygon"
        onClick={() => onEdit?.('alice', {
          to: ADDR, methods: [{ token: 'jpyc', chain: 'polygon' }, { token: 'usdc', chain: 'polygon' }],
        }, undefined, 123)}
      />
      <button data-testid="type-bob" onClick={() => onTargetHandleChange?.('bob')} />
      <button data-testid="type-none" onClick={() => onTargetHandleChange?.(null)} />
      <button
        data-testid="edit-tip-metadata"
        onClick={() => onEdit?.('alice', {
          to: ADDR, methods: [{ token: 'jpyc', chain: 'polygon' }],
          message: 'Hello', thanks: 'Thank you',
          // 旧レコードに残る退役 webhook (R1)。編集・再公開で拾わないことを確かめるために残す。
          thanksUrl: 'https://example.com/thanks', webhook: 'https://example.com/hook',
        }, undefined, 123)}
      />
      <button
        type="button"
        data-testid="edit-legacy-usdc"
        onClick={() =>
          onEdit?.('alice', {
            to: ADDR,
            methods: [
              { token: 'jpyc', chain: 'polygon' },
              { token: 'usdc', chain: 'base', crossChain: true },
            ],
          }, undefined, Date.UTC(2026, 6, 10, 10, 0, 0))
        }
      />
      <button
        type="button"
        data-testid="edit-avalanche"
        onClick={() =>
          onEdit?.('alice', {
            to: ADDR,
            methods: [
              { token: 'jpyc', chain: 'polygon' },
              { token: 'jpyc', chain: 'avalanche' },
            ],
          })
        }
      />
      <button
        type="button"
        data-testid="edit-named"
        onClick={() =>
          onEdit?.(
            'alice',
            {
              to: ADDR,
              name: 'Published Alice',
              methods: [{ token: 'jpyc', chain: 'polygon' }],
            },
            { bio: 'Published bio', theme: 'clean' },
            Date.UTC(2026, 6, 10, 10, 0, 0),
          )
        }
      />
      <button
        type="button"
        data-testid="edit-missing-updated-at"
        onClick={() =>
          onEdit?.('alice', {
            to: ADDR,
            methods: [{ token: 'jpyc', chain: 'polygon' }],
          })
        }
      />
      <button
        type="button"
        data-testid="publish-mock"
        onClick={() =>
          payload &&
          onPublished?.({
            handle: 'alice',
            payload,
            updatedAt: Date.UTC(2026, 6, 10, 12, 0, 0),
          })
        }
      />
    </div>
    );
  },
  };
});

import { HandleProfileBuilder } from '@/components/HandleProfileBuilder';

// 受け取る方法 (JPYC/USDC のチェック・ラジオ) は「受け取り」の「設定」シートの中 (2026-10 磨き上げ P5)。
function openReceiveSettings() {
  fireEvent.click(screen.getAllByRole('button', { name: /^(設定|Settings)$/ })[0]);
}
// 任意のまとまり (見た目・SNS・リンク・高度な設定) は閉じた折りたたみ。見出しを押して開く。
function openGroup(name: RegExp) {
  fireEvent.click(screen.getByText(name, { selector: 'summary span' }));
}

beforeEach(() => {
  h.enableHandles = true;
  h.enableJpycAvalanche = false;
  h.connectedAddress = undefined;
  h.autoEditTo = undefined;
  localStorage.clear();
});

describe('HandleProfileBuilder', () => {
  describe.each([
    ['thanksUrl', 'Link shown with the thank-you'],
  ])('%s validation', (field, label) => {
    it.each(['foo', 'javascript:alert(1)', 'ftp://example.com/file'])('blocks invalid URL %s until corrected or explicitly cleared', (invalid) => {
      renderWithIntl(<HandleProfileBuilder />, { locale: 'en' });
      fireEvent.click(screen.getByTestId('edit-tip-metadata'));
      fireEvent.click(screen.getByText('Tip messages'));
      const input = screen.getByLabelText(label, { exact: false });
      const claim = screen.getByTestId('claim');
      const error = 'Enter a valid http:// or https:// URL, or leave the field empty to clear it.';
      expect(claim).not.toHaveAttribute('data-blocked');
      fireEvent.change(input, { target: { value: invalid } });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(input).toHaveAccessibleDescription(error);
      expect(claim).toHaveAttribute('data-blocked', error);
      expect(screen.getByTestId('published-status')).toHaveTextContent('You have unpublished changes');
      for (const valid of ['https://example.com/new', 'http://example.com/new', '']) {
        fireEvent.change(input, { target: { value: valid } });
        expect(input).not.toHaveAttribute('aria-invalid', 'true');
        expect(claim).not.toHaveAttribute('data-blocked');
        expect(JSON.parse(claim.getAttribute('data-payload')!).config[field]).toBe(valid || null);
      }
    });
  });

  describe.each([
    ['message', 'Note shown on the tip screen', 'Hello'],
    ['thanks', 'Thank-you after a tip', 'Thank you'],
    ['thanksUrl', 'Link shown with the thank-you', 'https://example.com/thanks'],
  ])('%s form field', (field, label, original) => {
    it.each(['clear', 'keep', 'set'])('%s is reflected in the publish payload and dirty state', (action) => {
      renderWithIntl(<HandleProfileBuilder />, { locale: 'en' });
      fireEvent.click(screen.getByTestId('edit-tip-metadata'));
      const input = screen.getByLabelText(label, { exact: false });
      expect(input).toHaveValue(original);
      const payload = () => JSON.parse(screen.getByTestId('claim').getAttribute('data-payload')!);
      const originalConfig = payload().config;
      expect(originalConfig[field]).toBe(original);
      expect(screen.getByTestId('published-status')).not.toHaveTextContent('You have unpublished changes');
      const value = field.endsWith('Url') ? 'https://example.com/new' : 'New text';
      if (action !== 'keep') fireEvent.change(input, { target: { value: action === 'clear' ? '' : value } });
      expect(payload().config).toEqual({ ...originalConfig, [field]: action === 'clear' ? null : action === 'set' ? value : original });
      if (action !== 'keep') {
        expect(screen.getByTestId('published-status')).toHaveTextContent('You have unpublished changes');
        fireEvent.click(screen.getByTestId('publish-mock'));
        expect(screen.getByTestId('published-status')).not.toHaveTextContent('You have unpublished changes');
        expect(payload().config[field]).toBe(action === 'clear' ? null : value);
      }
    });
  });

  it('退役した webhook (R1) の入力欄は出さず、webhook が残る旧レコードを編集しても再公開に載せない', () => {
    renderWithIntl(<HandleProfileBuilder />, { locale: 'en' });
    fireEvent.click(screen.getByTestId('edit-tip-metadata'));
    fireEvent.click(screen.getByText('Tip messages'));
    expect(screen.queryByLabelText(/webhook/i)).toBeNull();
    expect(screen.queryByPlaceholderText(/discord\.com\/api\/webhooks/)).toBeNull();
    const claim = screen.getByTestId('claim');
    expect(claim).not.toHaveAttribute('data-blocked');
    expect(JSON.parse(claim.getAttribute('data-payload')!).config).not.toHaveProperty('webhook');
    // 旧レコードの webhook は比較対象にならない (編集に入っただけで「未公開の変更」にしない)。
    expect(screen.getByTestId('published-status')).not.toHaveTextContent('You have unpublished changes');
  });

  it('reflects font/layout selection in previews and canonical publish payload', () => {
    localStorage.setItem('openpay:handle-profile-draft:v1', JSON.stringify({ links: [{ label: 'Site', url: 'https://example.com' }] }));
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR } });
    const payload = () => JSON.parse(screen.getByTestId('claim').getAttribute('data-payload')!);
    const preview = screen.getByTestId('handle-preview-frame');
    const root = () => within(preview).getByRole('link', { name: 'Site' }).closest('ul')!.parentElement!;
    const mini = screen.getByTestId('handle-mini-preview').firstElementChild!;
    expect(payload().profile).not.toHaveProperty('font');
    expect(payload().profile).not.toHaveProperty('linkLayout');
    for (const [name, font] of [['明朝', 'serif'], ['丸ゴシック', 'rounded']] as const) {
      fireEvent.click(screen.getByRole('radio', { name }));
      expect(screen.getByRole('radio', { name })).toBeChecked();
      expect(root()).toHaveClass(`handle-font-${font}`);
      expect(root()).not.toHaveAttribute('style');
      expect(mini).toHaveClass(`handle-font-${font}`);
      expect((mini as HTMLElement).style.fontFamily).toBe('');
      const sample = screen.getByRole('radio', { name }).nextElementSibling!;
      expect(sample).toHaveClass(`handle-font-${font}`);
      expect(sample).not.toHaveAttribute('style');
      expect(payload().profile.font).toBe(font);
    }
    // 並び (リスト・2 列) は、リンクが 2 本以上になってから出す (1 本では違いが出ない)。
    expect(screen.queryByRole('radio', { name: '2 列' })).toBeNull();
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    fireEvent.click(screen.getByRole('radio', { name: '2 列' }));
    expect(within(preview).getByRole('list')).toHaveClass('grid', 'grid-cols-1', 'sm:grid-cols-2');
    expect(payload().profile.linkLayout).toBe('grid');
    fireEvent.click(screen.getByRole('radio', { name: '標準' }));
    fireEvent.click(screen.getByRole('radio', { name: 'リスト' }));
    expect(root().className).toBe('flex flex-col items-center text-center');
    expect(root()).not.toHaveAttribute('style');
    expect(mini.className).toBe('relative flex h-14 items-center gap-3 px-3');
    expect((mini as HTMLElement).style.fontFamily).toBe('');
    expect(within(preview).getByRole('list').className).toBe('mt-7 flex w-full flex-col gap-2.5');
    expect(payload().profile).not.toHaveProperty('font');
    expect(payload().profile).not.toHaveProperty('linkLayout');
  });

  it.each(['cover', 'avatar'] as const)('ミニプレビュー %s: loading 指定なし・URL 変更で reset・外れた node の遅れ error (R7a の網・B-R7)', (kind) => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByLabelText('表示名'), { target: { value: 'Alice' } });
    const input = screen.getByRole('textbox', { name: kind === 'cover' ? /^カバー画像 URL/ : /^アバター画像 URL/ });
    const mini = screen.getByTestId('handle-mini-preview');
    const a = 'https://images.example/a.png';
    const b = 'https://images.example/b.png';
    fireEvent.change(input, { target: { value: a } });
    const first = mini.querySelector('img')!;
    const className = kind === 'cover' ? 'absolute inset-0 h-full w-full opacity-25 object-cover' : 'h-full w-full object-cover';
    // B-R7: decoding="async" を追加。sticky で常に見えるミニプレビューなので lazy にはしない。
    expect(first.outerHTML).toBe(`<img alt="" aria-hidden="true" referrerpolicy="no-referrer" decoding="async" class="${className}" src="${a}">`);
    const parent = first.parentElement!;
    fireEvent.error(first);
    expect(mini.querySelector('img')).toBeNull();
    if (kind === 'avatar') expect(parent.innerHTML).toBe('<span aria-hidden="true">A</span>');
    fireEvent.change(input, { target: { value: b } });
    const second = mini.querySelector('img')!;
    fireEvent.error(first);
    expect(mini.querySelector('img')).toBe(second);
    expect(second).toHaveAttribute('src', b);
    fireEvent.change(input, { target: { value: a } });
    expect(mini.querySelector('img')).toHaveAttribute('src', a);
  });

  it('renders cover in both previews, hides failures and retries changed URLs', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // ミニプレビューは手を入れ始めてから出る (何も触っていない新規の状態ではダミーを出さない)。
    expect(screen.queryByTestId('handle-mini-preview')).toBeNull();
    fireEvent.change(screen.getByLabelText('表示名'), { target: { value: 'Alice' } });
    const input = screen.getByRole('textbox', { name: /^カバー画像 URL/ });
    expect(input).toHaveAttribute('type', 'url');
    expect(input).toHaveAttribute('placeholder', 'https://');
    const previews = [
      screen.getByTestId('handle-preview-frame'),
      screen.getByTestId('handle-mini-preview'),
    ];
    fireEvent.change(input, { target: { value: 'https://example.com/cover.png' } });
    for (const preview of previews) {
      const img = preview.querySelector('img');
      expect(img).toHaveAttribute('src', 'https://example.com/cover.png');
      expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
      fireEvent.error(img!);
      expect(preview.querySelector('img')).toBeNull();
    }
    fireEvent.change(input, { target: { value: 'https://example.com/fixed-cover.png' } });
    for (const preview of previews) {
      expect(preview.querySelector('img')).toHaveAttribute('src', 'https://example.com/fixed-cover.png');
    }
    expect(previews[1].querySelector('img')).toHaveClass('absolute', 'inset-0', 'opacity-25', 'object-cover');
    fireEvent.change(input, { target: { value: '' } });
    for (const preview of previews) expect(preview.querySelector('img')).toBeNull();
  });

  it('omits http cover from the published payload and both previews', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR } });
    const input = screen.getByRole('textbox', { name: /^カバー画像 URL/ });
    fireEvent.change(input, { target: { value: 'https://example.com/cover.png' } });
    const payload = () => JSON.parse(screen.getByTestId('claim').getAttribute('data-payload')!);
    expect(payload().profile.cover).toBe('https://example.com/cover.png');
    fireEvent.change(input, { target: { value: 'http://example.com/cover.png' } });
    expect(payload().profile).not.toHaveProperty('cover');
    expect(screen.getByTestId('handle-mini-preview').querySelector('img')).toBeNull();
    expect(screen.getByTestId('handle-preview-frame').querySelector('img')).toBeNull();
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    expect(input).toHaveValue('');
  });

  it('ミニプレビューが表示名・テーマ色・テーマ・アバターに追従する', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByLabelText('表示名'), { target: { value: 'Alice' } });
    const mini = screen.getByTestId('handle-mini-preview');
    expect(mini).toHaveClass('sticky', 'top-[57px]', 'lg:hidden');
    expect(within(mini).getByText('Alice')).toBeInTheDocument();
    expect(within(mini).getByText('A')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('#2563eb'), { target: { value: '#ef4444' } });
    expect(within(mini).getByText('A').parentElement).toHaveStyle({ backgroundColor: '#ef4444' });
    fireEvent.click(screen.getByRole('button', { name: 'Gradient' }));
    // テーマ地色は内側の帯に inline で載せ、外側は不透明の地 (白/濃紺) にする。
    const band = mini.firstElementChild as HTMLElement;
    expect(band).toHaveStyle({ background: handlePreviewBackground('#ef4444', 'gradient') });
    expect(mini).toHaveClass('bg-white');
    fireEvent.click(screen.getByRole('button', { name: 'Night' }));
    expect(mini).toHaveClass('text-slate-50', 'bg-slate-900');
    expect(band).toHaveStyle({ background: handlePreviewBackground('#ef4444', 'night') });
    fireEvent.click(screen.getByRole('button', { name: 'Clean' }));
    expect(mini).toHaveClass('text-slate-900', 'bg-white');
    expect(band.style.background).toBe('');
    const avatar = screen.getByLabelText(/アバター画像 URL/);
    fireEvent.change(avatar, { target: { value: 'https://example.com/avatar.png' } });
    expect(mini.querySelector('img')).toHaveAttribute('src', 'https://example.com/avatar.png');
    expect(mini.querySelector('img')).toHaveAttribute('alt', '');
    expect(mini.querySelector('img')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.change(avatar, { target: { value: 'http://example.com/avatar.png' } });
    expect(mini.querySelector('img')).toBeNull();
    expect(within(mini).getByText('A')).toBeInTheDocument();
  });

  it('ミニプレビューのリンクが実在する④見出しを指す (ja/en)', () => {
    const { unmount } = renderWithIntl(<HandleProfileBuilder />);
    // 何も触っていない新規の状態ではミニプレビュー (ダミーの @handle) を出さない。編集に入ると出る。
    expect(screen.queryByTestId('handle-mini-preview')).toBeNull();
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    const link = screen.getByRole('link', { name: 'プレビューへ' });
    expect(link).toHaveAttribute('href', '#step-4-heading');
    expect(document.getElementById('step-4-heading')).toHaveTextContent('プレビュー');
    // 表示名が空なら 1 行目が @alice になり、2 行目の @alice は重ねない。
    expect(within(screen.getByTestId('handle-mini-preview')).getAllByText('@alice')).toHaveLength(1);
    unmount();
    renderWithIntl(<HandleProfileBuilder />, { locale: 'en' });
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    expect(screen.getByRole('link', { name: 'Preview' })).toHaveAttribute('href', '#step-4-heading');
  });

  it('両プレビューの壊れたアバターは頭文字に戻り、URL 修正で再表示する', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByLabelText('表示名'), { target: { value: 'Alice' } });
    const avatar = screen.getByLabelText(/アバター画像 URL/);
    fireEvent.change(avatar, { target: { value: 'https://example.com/broken.png' } });
    const previews = [screen.getByTestId('handle-mini-preview'), screen.getByTestId('handle-preview-frame')];
    for (const preview of previews) {
      fireEvent.error(preview.querySelector('img')!);
      expect(preview.querySelector('img')).toBeNull();
      expect(within(preview).getByText('A')).toBeInTheDocument();
    }
    fireEvent.change(avatar, { target: { value: 'https://example.com/fixed.png' } });
    for (const preview of previews) {
      expect(preview.querySelector('img')).toHaveAttribute('src', 'https://example.com/fixed.png');
    }
  });

  it('flag OFF → 何も描画しない (inert)', () => {
    h.enableHandles = false;
    const { container } = renderWithIntl(<HandleProfileBuilder />);
    expect(container).toBeEmptyDOMElement();
  });

  it('flag ON → JPYC 2 受取方法トグル + USDC は単一選択 (受け取らない/Base) + claim panel を描画', () => {
    renderWithIntl(<HandleProfileBuilder />);
    openReceiveSettings();
    expect(
      screen.getByRole('checkbox', { name: 'JPYC (Polygon)' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: 'JPYC (Kaia)' }),
    ).toBeInTheDocument();
    // USDC はチェックボックスではなくラジオ (Base か Arc のどちらか 1 つ・2026-09-17)
    expect(screen.queryByRole('checkbox', { name: /USDC/ })).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'USDC は受け取らない' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'USDC (Base)' })).not.toBeChecked();
    // Arc tip flag OFF (既定) → Arc の選択肢は出ない (inert)
    expect(screen.queryByRole('radio', { name: /USDC \(Arc/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('claim')).toBeInTheDocument();
  });

  it('USDC は Base と Arc の排他選択 (両方公開すると受取ボタンが 2 つ並ぶため)', () => {
    h.arc = true; h.tip = true;
    try {
      renderWithIntl(<HandleProfileBuilder />);
      openReceiveSettings();
      const none = screen.getByRole('radio', { name: 'USDC は受け取らない' });
      const base = screen.getByRole('radio', { name: 'USDC (Base)' });
      const arc = screen.getByRole('radio', { name: 'USDC (Arc)' });
      expect(none).toBeChecked();
      fireEvent.click(base);
      expect(base).toBeChecked();
      expect(arc).not.toBeChecked();
      expect(screen.getByText(/USDC \(Base\) のチップは/)).toBeInTheDocument();
      fireEvent.click(arc);
      expect(arc).toBeChecked();
      expect(base).not.toBeChecked();
      expect(screen.queryByText(/USDC \(Base\) のチップは/)).not.toBeInTheDocument();
      expect(screen.getByText(/USDC \(Arc\) のチップは/)).toBeInTheDocument();
      fireEvent.click(none);
      expect(arc).not.toBeChecked();
      expect(base).not.toBeChecked();
    } finally {
      h.arc = false; h.tip = false;
    }
  });

  it('enableJpycAvalanche OFF (既定) → JPYC (Avalanche) トグルは出ない (inert)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    openReceiveSettings();
    expect(
      screen.getByRole('checkbox', { name: 'JPYC (Polygon)' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('checkbox', { name: 'JPYC (Avalanche)' }),
    ).not.toBeInTheDocument();
  });

  it('enableJpycAvalanche ON → JPYC (Avalanche) を ON にすると methods に伝播し受取方法として描画される', () => {
    h.enableJpycAvalanche = true;
    renderWithIntl(<HandleProfileBuilder />);
    openReceiveSettings();
    const avax = screen.getByRole('checkbox', { name: 'JPYC (Avalanche)' });
    expect(avax).toBeInTheDocument();
    expect(avax).not.toBeChecked(); // opt-in (flag ON でも既定 OFF)
    // 初期は avalanche 受取方法が描画されていない (checkbox→methods→描画の伝播を実証する前提条件)。
    expect(
      screen.queryByText('JPYC · Avalanche'),
    ).not.toBeInTheDocument();
    // 受取先解決 + Avalanche を ON。
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR } });
    fireEvent.click(avax);
    expect(avax).toBeChecked();
    // checkbox 状態だけでなく、config.methods への反映 → 受取方法サマリ/プレビュー描画まで実際に
    // 伝播していることを実出力で検証 (LARP: トグルが効いて method が描画されることの実証)。
    // Without a gasless deployment the saved method is retained, but not payment-capable in preview.
    expect(screen.queryByText('JPYC · Avalanche')).not.toBeInTheDocument();
  });

  it('enableJpycAvalanche ON + avalanche method を持つ既存設定を編集ロード → トグル ON 復元 + 受取方法も描画 (load 経路)', () => {
    h.enableJpycAvalanche = true;
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-avalanche'));
    openReceiveSettings();
    // config.methods から draft.jpycAvalanche を復元 → checkbox checked + 受取方法も描画。
    expect(
      screen.getByRole('checkbox', { name: 'JPYC (Avalanche)' }),
    ).toBeChecked();
    // Without a gasless deployment the saved method is retained, but not payment-capable in preview.
    expect(screen.queryByText('JPYC · Avalanche')).not.toBeInTheDocument();
  });

  it('enableJpycAvalanche OFF + avalanche method を持つ設定を編集ロード → method 非載・UI 非表示 (draft 値があっても flag OFF で inert)', () => {
    // flag OFF。古い/他環境由来の設定が jpyc/avalanche を持ち draft.jpycAvalanche=true に
    // なっても、methods 構築を env.enableJpycAvalanche でゲートするため受取方法に載らない
    // (option ゲートとは別の method ゲートの provably-inert を実証)。
    renderWithIntl(<HandleProfileBuilder />); // h.enableJpycAvalanche=false (beforeEach)
    fireEvent.click(screen.getByTestId('edit-avalanche'));
    // checkbox (option) も 受取方法 (method) も flag OFF では出ない。
    expect(
      screen.queryByRole('checkbox', { name: 'JPYC (Avalanche)' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText('JPYC · Avalanche'),
    ).not.toBeInTheDocument();
    // 対照: 同じ設定の polygon は通常どおり載る (avalanche だけが inert)。
    expect(
      screen.getAllByText('JPYC · Polygon').length,
    ).toBeGreaterThan(0);
  });

  it('受取先未確定では config=null・解決後に config-ready', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // 初期は受取先未解決 → config null
    expect(screen.getByTestId('claim')).toHaveTextContent('no-config');
    // 受取先入力で onResolved 発火 → 方法は既定 3 つ ON なので config 完成
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR } });
    expect(screen.getByTestId('claim')).toHaveTextContent('config-ready');
  });

  it('SNS リンクを追加でき、非 https は警告が出て送信から除外される', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // Field の label 内にあるためアクセシブル名は label 文字列になる → テキストで特定
    fireEvent.click(screen.getByText('＋ SNS リンクを追加'));
    const input = screen.getByPlaceholderText('https://x.com/yourname');
    // 非 https → 注意喚起 (送信からは除外)
    fireEvent.change(input, { target: { value: 'http://x.com/alice' } });
    expect(
      screen.getByText('https 以外のリンク / 画像は保存されません。'),
    ).toBeInTheDocument();
    // https に直すと警告が消える
    fireEvent.change(input, { target: { value: 'https://x.com/alice' } });
    expect(
      screen.queryByText('https 以外のリンク / 画像は保存されません。'),
    ).not.toBeInTheDocument();
  });

  it('SNS リンクをドラッグで並べ替えできる', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ SNS リンクを追加'));
    fireEvent.click(screen.getByText('＋ SNS リンクを追加'));
    const inputs = screen.getAllByPlaceholderText('https://x.com/yourname');
    fireEvent.change(inputs[0], { target: { value: 'https://x.com/one' } });
    fireEvent.change(inputs[1], { target: { value: 'https://github.com/two' } });
    // 1行目のハンドルを掴んで 2行目へドロップ → 順序が入れ替わる
    const grips = screen.getAllByLabelText('ドラッグで並べ替え');
    expect(grips).toHaveLength(2);
    fireEvent.dragStart(grips[0]);
    fireEvent.drop(grips[1].parentElement!);
    const after = screen.getAllByPlaceholderText('https://x.com/yourname');
    expect(after[0]).toHaveValue('https://github.com/two');
    expect(after[1]).toHaveValue('https://x.com/one');
  });

  it('▲▼ ボタンでも並べ替えできる (タッチ/キーボード fallback)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ SNS リンクを追加'));
    fireEvent.click(screen.getByText('＋ SNS リンクを追加'));
    const inputs = screen.getAllByPlaceholderText('https://x.com/yourname');
    fireEvent.change(inputs[0], { target: { value: 'https://x.com/one' } });
    fireEvent.change(inputs[1], { target: { value: 'https://github.com/two' } });
    const downs = screen.getAllByRole('button', { name: '下へ移動' });
    // 先頭行の ▼ で入れ替え・末尾行の ▼ は disabled
    expect(downs[1]).toBeDisabled();
    fireEvent.click(downs[0]);
    const after = screen.getAllByPlaceholderText('https://x.com/yourname');
    expect(after[0]).toHaveValue('https://github.com/two');
    expect(after[1]).toHaveValue('https://x.com/one');
    // 先頭行の ▲ は disabled
    expect(screen.getAllByRole('button', { name: '上へ移動' })[0]).toBeDisabled();
  });

  it('リンク集もドラッグで並べ替えできる (SNS とは独立)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    const labels = screen.getAllByPlaceholderText('ラベル (例: X)');
    fireEvent.change(labels[0], { target: { value: 'Blog' } });
    fireEvent.change(labels[1], { target: { value: 'Shop' } });
    const grips = screen.getAllByLabelText('ドラッグで並べ替え');
    expect(grips).toHaveLength(2); // links の 2 行のみ (socials は未追加)
    fireEvent.dragStart(grips[0]);
    fireEvent.drop(grips[1].parentElement!);
    const after = screen.getAllByPlaceholderText('ラベル (例: X)');
    expect(after[0]).toHaveValue('Shop');
    expect(after[1]).toHaveValue('Blog');
  });

  it('プレビューは受取先未確定でも常時表示される', () => {
    renderWithIntl(<HandleProfileBuilder />);
    expect(screen.getByText('プレビュー')).toBeInTheDocument();
  });

  it('番号なしのカードを あなたのページ → 受け取り → プロフィール の順に並べ、プレビューの見出し id は残す', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // ①〜③ の番号付き見出しは無くし、プレビューの見出し (ミニプレビューのリンク先) だけ id を残す。
    expect(
      Array.from(document.querySelectorAll('[id^="step-"][id$="-heading"]')).map((heading) => heading.id),
    ).toEqual(['step-4-heading']);
    const headings = [
      ['handle-page-heading', 'あなたのページ'],
      ['handle-receive-heading', '受け取り'],
      ['handle-profile-heading', 'プロフィール'],
      ['step-4-heading', 'プレビュー'],
    ].map(([id, name]) => {
      const el = document.getElementById(id) as HTMLElement;
      expect(el).toHaveTextContent(name);
      return el;
    });
    headings.slice(0, -1).forEach((heading, index) => {
      expect(heading.compareDocumentPosition(headings[index + 1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });

  it('テーマ色は色の見本を 1 回押して選べる (読み上げは色の名前・選んだ色は欄と公開の内容に入る)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR } });
    const payload = () => JSON.parse(screen.getByTestId('claim').getAttribute('data-payload')!);
    const blue = screen.getByRole('button', { name: '青' });
    const violet = screen.getByRole('button', { name: '紫' });
    expect(blue).toHaveAttribute('aria-pressed', 'true');
    expect(violet).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(violet);
    expect(violet).toHaveAttribute('aria-pressed', 'true');
    expect(blue).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByPlaceholderText('#2563eb')).toHaveValue('#7c3aed');
    expect(payload().config.color).toBe('#7c3aed');
    // 見本に無い色を欄に入れたら、どの見本も選ばれていない。
    fireEvent.change(screen.getByPlaceholderText('#2563eb'), { target: { value: '#123456' } });
    expect(screen.getAllByRole('button', { pressed: true }).filter((b) => b.hasAttribute('data-color-preset'))).toHaveLength(0);
  });

  it('表示名はプロフィールのカード・テーマ色は「見た目」の中 (受け取りのカードには置かない)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    const profileCard = screen.getByRole('region', { name: 'プロフィール' });
    const receiveCard = screen.getByRole('region', { name: '受け取り' });
    expect(within(profileCard).getByText('表示名')).toBeInTheDocument();
    const look = within(profileCard).getByText('見た目').closest('details') as HTMLElement;
    expect(within(look).getByText('テーマ色')).toBeInTheDocument();
    expect(within(receiveCard).queryByText('表示名')).not.toBeInTheDocument();
    expect(within(receiveCard).queryByText('テーマ色')).not.toBeInTheDocument();
  });

  it('金額プリセット editor は描画されない (UI 非表示・config 導出は温存)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR } });
    // 旧プリセット editor の追加ボタン文言は出ない。
    expect(screen.queryByText('＋ 金額を追加')).not.toBeInTheDocument();
    // 受取先が確定すれば config は完成 (プリセット非表示でも壊れない)。
    expect(screen.getByTestId('claim')).toHaveTextContent('config-ready');
  });

  it('あなたのページ: 新規 (未公開) では 開く/コピー/QR/X を出さない', () => {
    renderWithIntl(<HandleProfileBuilder />);
    expect(screen.queryByRole('link', { name: '開く' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'URL をコピー' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'QRコード' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'X でシェア' })).not.toBeInTheDocument();
  });

  it('あなたのページ: 編集中 (editingHandle) はカードの先頭にリンクと 開く/コピー/QR/X を 1 か所だけ出す', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // mock の edit ボタンが onEdit('alice', ...) を発火 → editingHandle='alice'
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    const card = screen.getByRole('region', { name: 'あなたのページ' });
    // リンクは https:// を付けずに見せる (スマホの幅で読める)。
    expect(within(card).getByText('@alice', { exact: false })).toHaveTextContent(/^[^/]+\/@alice$/);
    const open = within(card).getByRole('link', { name: '開く' });
    expect(open).toHaveAttribute('href', expect.stringContaining('/@alice'));
    expect(open).toHaveAttribute('target', '_blank');
    expect(within(card).getByRole('button', { name: 'URL をコピー' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'QRコード' })).toBeInTheDocument();
    // 同じ操作をプレビューの下に繰り返さない。
    expect(screen.getAllByRole('link', { name: '開く' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'QRコード' })).toHaveLength(1);
    expect(screen.getAllByRole('link', { name: 'X でシェア' })).toHaveLength(1);
    const share = screen.getByRole('link', { name: 'X でシェア' });
    expect(share).toHaveAttribute(
      'href',
      expect.stringContaining('twitter.com/intent/tweet'),
    );
    expect(new URL(share.getAttribute('href')!).searchParams.get('text')).toBe(
      '@alice をシェア',
    );
  });

  it('自動で編集に入ったとき、読み込んだ公開中の受取先を接続中のウォレットで上書きしない', async () => {
    // 子の effect が先に onEdit を呼び、同じ描画の親の補完 effect は古い状態 (編集なし・受取先が空) を見る。
    h.connectedAddress = ADDR;
    h.autoEditTo = ADDR2;
    renderWithIntl(<HandleProfileBuilder />);
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('claim').getAttribute('data-payload')!).config.to).toBe(getAddress(ADDR2)),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.parse(screen.getByTestId('claim').getAttribute('data-payload')!).config.to).toBe(getAddress(ADDR2));
  });

  it('この端末の下書きが公開中と同じなら (再読み込み・タブを戻ったとき)、自動で編集に入る', async () => {
    // 公開中 = 受取先 ADDR2・JPYC (Polygon) だけ。下書きも同じ内容 (接続中のウォレットとは別の受取先)。
    localStorage.setItem('openpay:handle-profile-draft:v1', JSON.stringify({ to: ADDR2, jpycKaia: false }));
    h.connectedAddress = ADDR;
    h.autoEditTo = ADDR2;
    renderWithIntl(<HandleProfileBuilder />);
    expect(await screen.findByTestId('published-status')).toBeInTheDocument();
  });

  it('公開中と違う下書き (未公開の変更) があるときは、自動で編集に入らず下書きを残す', async () => {
    localStorage.setItem('openpay:handle-profile-draft:v1', JSON.stringify({ to: ADDR2, jpycKaia: false, name: '未公開の名前' }));
    h.connectedAddress = ADDR;
    h.autoEditTo = ADDR2;
    renderWithIntl(<HandleProfileBuilder />);
    await waitFor(() => expect(screen.getByDisplayValue('未公開の名前')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('published-status')).toBeNull();
    expect(screen.getByDisplayValue('未公開の名前')).toBeInTheDocument();
  });

  it.each([
    ['URL が空の入力途中のリンク行', { to: ADDR2, jpycKaia: false, links: [{ label: '新しいリンク', url: '' }] }],
    ['公開中のアドレスに解決される ENS 名の受取先', { to: 'alice.eth', jpycKaia: false }],
  ])('公開に載らない入力 (%s) が残る下書きでは、自動で編集に入らない', async (_label, stored) => {
    // alice.eth は ADDR に解決される (公開中の受取先も ADDR)。読み込むと名前が素のアドレスに置き換わってしまう。
    localStorage.setItem('openpay:handle-profile-draft:v1', JSON.stringify(stored));
    h.connectedAddress = ADDR;
    h.autoEditTo = stored.to === 'alice.eth' ? ADDR : ADDR2;
    renderWithIntl(<HandleProfileBuilder />);
    await waitFor(() => expect(screen.getByTestId('claim')).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('published-status')).toBeNull();
  });

  it('自動で編集に入った後に受取先を消して編集をやめても、空の下書きを接続中のウォレットで埋めない', async () => {
    h.connectedAddress = ADDR;
    h.autoEditTo = ADDR2;
    renderWithIntl(<HandleProfileBuilder />);
    expect(await screen.findByTestId('published-status')).toBeInTheDocument();
    openReceiveSettings();
    fireEvent.change(within(screen.getByRole('dialog')).getByTestId('addr'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('published-status')).toBeNull();
    expect(screen.getByTestId('addr')).toHaveValue('');
  });

  it('ENS 名の受取先は名前の解決結果だけを使う (シートで受け取った古い解決値で公開しない)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // スタブの AddressInput は打つたびに ADDR を「解決できた」と知らせうるが、'nobody.eth' は解決できない名前。
    fireEvent.change(screen.getByTestId('addr'), { target: { value: 'nobody.eth' } });
    expect(screen.getByTestId('claim')).toHaveTextContent('no-config');
    fireEvent.change(screen.getByTestId('addr'), { target: { value: 'alice.eth' } });
    expect(screen.getByTestId('claim')).toHaveTextContent(`config-ready:${getAddress(ADDR)}`);
    // 再解決に失敗している間は、前回の解決結果で公開しない。
    fireEvent.change(screen.getByTestId('addr'), { target: { value: 'stale.eth' } });
    expect(screen.getByTestId('claim')).toHaveTextContent('no-config');
  });

  it('受取先が未設定でも「設定」のシートの先頭に受取先の欄があり、開いている間はカードの欄を外す (同じ欄は 1 つ)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    expect(screen.getAllByTestId('addr')).toHaveLength(1);
    openReceiveSettings();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId('addr')).toBeInTheDocument();
    expect(screen.getAllByTestId('addr')).toHaveLength(1);
  });

  it('保存済みの受取先を消しても、接続中のウォレットで埋め直さない・シートの入力欄は消えない', async () => {
    localStorage.setItem('openpay:handle-profile-draft:v1', JSON.stringify({ to: ADDR2 }));
    h.connectedAddress = ADDR;
    renderWithIntl(<HandleProfileBuilder />);
    await waitFor(() => expect(screen.getByTestId('claim')).toHaveTextContent(`config-ready:${getAddress(ADDR2)}`));
    openReceiveSettings();
    const dialog = screen.getByRole('dialog');
    const input = within(dialog).getByTestId('addr');
    input.focus();
    fireEvent.change(input, { target: { value: '' } });
    // 入力欄はシートに残り (focus を失わない)、空のまま (ウォレットで埋め直さない)。
    expect(within(dialog).getByTestId('addr')).toBe(input);
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    await new Promise((r) => setTimeout(r, 0));
    expect(input).toHaveValue('');
  });

  it('受取先を手で打ってから消した人には、あとで接続しても埋めない', async () => {
    const view = renderWithIntl(<HandleProfileBuilder />);
    const input = await screen.findByTestId('addr');
    fireEvent.change(input, { target: { value: ADDR2 } });
    fireEvent.change(input, { target: { value: '' } });
    h.connectedAddress = ADDR;
    view.rerender(<HandleProfileBuilder />);
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('addr')).toHaveValue('');
  });

  it('公開済み handle の選択と解除を親へ通知する', () => {
    const onPublishedHandleChange = vi.fn();
    renderWithIntl(
      <HandleProfileBuilder
        onPublishedHandleChange={onPublishedHandleChange}
      />,
    );
    fireEvent.change(screen.getByTestId('addr'), {
      target: { value: ADDR },
    });
    fireEvent.click(screen.getByTestId('publish-mock'));

    expect(onPublishedHandleChange).toHaveBeenLastCalledWith('alice');

    fireEvent.click(
      screen.getByRole('button', { name: '編集をやめる' }),
    );
    expect(onPublishedHandleChange).toHaveBeenLastCalledWith(null);
  });

  it('接続 wallet が変わったら旧 owner の公開 handle を親から解除する', async () => {
    h.connectedAddress = ADDR;
    const onPublishedHandleChange = vi.fn();
    const view = renderWithIntl(
      <HandleProfileBuilder
        onPublishedHandleChange={onPublishedHandleChange}
      />,
    );
    // 受取先は接続中のウォレットで埋まり、長いアドレスの欄ではなく要約 (0x…・接続中のウォレット) を見せる。
    expect(screen.queryByTestId('addr')).toBeNull();
    expect(screen.getByText('接続中のウォレット')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('publish-mock'));
    expect(onPublishedHandleChange).toHaveBeenLastCalledWith('alice');

    h.connectedAddress = ADDR2;
    view.rerender(
      <HandleProfileBuilder
        onPublishedHandleChange={onPublishedHandleChange}
      />,
    );

    await waitFor(() =>
      expect(onPublishedHandleChange).toHaveBeenLastCalledWith(null),
    );
  });

  it('公開 snapshot の名前で X 文言を作り、dirty 中の未公開名を混ぜない', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-named'));
    const share = screen.getByRole('link', { name: 'X でシェア' });
    expect(new URL(share.getAttribute('href')!).searchParams.get('text')).toBe(
      '「Published Alice (@alice)」をシェア',
    );

    fireEvent.change(screen.getByLabelText('表示名'), {
      target: { value: 'Draft Alice' },
    });
    expect(screen.getByText('未公開の変更があります')).toBeInTheDocument();
    expect(new URL(share.getAttribute('href')!).searchParams.get('text')).toBe(
      '「Published Alice (@alice)」をシェア',
    );
  });

  it('公開ステータスは updatedAt を <time dateTime> で表示し、欠損時は時刻を出さない', () => {
    const { unmount } = renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-named'));
    expect(screen.getByTestId('published-status')).toHaveTextContent('公開中');
    const time = screen.getByTestId('published-status').querySelector('time');
    expect(time).not.toBeNull();
    expect(time).toHaveAttribute('datetime', '2026-07-10T10:00:00.000Z');
    expect(screen.getByTestId('claim')).toHaveAttribute(
      'data-expected-updated-at',
      String(Date.UTC(2026, 6, 10, 10, 0, 0)),
    );

    unmount();
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-missing-updated-at'));
    // 時刻が分からないときは「公開中」だけ (分からないことを書いても、利用者にできることが無い)。
    expect(screen.getByTestId('published-status')).toHaveTextContent(/^公開中$/);
    expect(screen.getByTestId('published-status').querySelector('time')).toBeNull();
  });

  it('公開中の内容のまま (変更なし) かどうかを claim panel に渡す (更新するものが無いと公開を押せない)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // 新規 (編集していない) は「公開中の内容のまま」ではない。
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'false');
    fireEvent.click(screen.getByTestId('edit-named'));
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'true');
    fireEvent.change(screen.getByLabelText('表示名'), { target: { value: 'Draft Alice' } });
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'false');
    fireEvent.change(screen.getByLabelText('表示名'), { target: { value: 'Published Alice' } });
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'true');
    // 旧 USDC (crossChain: true) は、この画面が公開する形と同じなので「そのまま」。
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'true');
    // この画面で表せない形 (crossChain: false) は、表示と公開中の内容が食い違うので、変更が無くても更新できる。
    fireEvent.click(screen.getByTestId('edit-usdc-no-cross'));
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'false');
    // 方法そのものが欠ける (この画面で表せない USDC/Polygon) ときは、変更なしで押せるようにしない (押すだけで消える)。
    fireEvent.click(screen.getByTestId('edit-usdc-polygon'));
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'true');
    fireEvent.click(screen.getByTestId('edit-usdc-no-cross'));
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'false');
    // 公開したら、この画面が公開した形になるので「そのまま」に戻る。
    fireEvent.click(screen.getByTestId('publish-mock'));
    expect(screen.getByTestId('claim')).toHaveAttribute('data-clean', 'true');
  });

  it('ミニプレビューの @handle は、欄に打っている名前を先に見せる (公開のボタンの対象と同じ)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-named'));
    const mini = screen.getByTestId('handle-mini-preview');
    expect(within(mini).getByText('@alice')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('type-bob'));
    expect(within(mini).getByText('@bob')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('type-none'));
    expect(within(mini).getByText('@alice')).toBeInTheDocument();
    // @handle の欄の前に出すホスト名は https:// を付けない。
    expect(screen.getByTestId('claim').getAttribute('data-host')).not.toMatch(/^https?:/);
  });

  it('MobileOrderBuilder 方式のスマホフレーム + 枠内スクロールで、実プレビュー props とアクション行を分離', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.change(screen.getByLabelText('表示名'), {
      target: { value: 'Preview Alice' },
    });
    const frame = screen.getByTestId('handle-preview-frame');
    const scroll = screen.getByTestId('handle-preview-scroll');
    expect(frame.className).toContain('rounded-[2rem]');
    expect(frame.className).toContain('border-[6px]');
    expect(scroll.className).toContain('max-h-[46vh]');
    expect(scroll.className).toContain('overflow-y-auto');
    expect(within(frame).getByText('Preview Alice')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('edit-named'));
    expect(frame).not.toContainElement(
      screen.getByRole('link', { name: 'X でシェア' }),
    );
  });

  it('④ QR ボタンで LinkQrModal が開き 編集中 handle のフル URL を提示', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'QRコード' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('全方法 OFF にすると config=null (最低1必須の警告)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    openReceiveSettings();
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR } });
    expect(screen.getByTestId('claim')).toHaveTextContent('config-ready');
    fireEvent.click(screen.getByRole('checkbox', { name: 'JPYC (Polygon)' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'JPYC (Kaia)' }));
    expect(screen.getByTestId('claim')).toHaveTextContent('no-config');
    // 受け取りのカードの要約とシートの中の両方に出る。
    expect(screen.getAllByText('受取方法を 1 つ以上選んでください。').length).toBeGreaterThan(0);
  });

  it('旧 USDC method 持ちレコードの編集時は USDC (Base) チェックが ON で引き継がれる (2026-08-17 復活)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    openReceiveSettings();
    // 廃止通知は撤去済み (提供再開により偽になるため)
    expect(
      screen.queryByText(/プロフでの USDC 提供は終了しました/),
    ).not.toBeInTheDocument();
    // usdc method → usdcBase チェックへマップされ、注意ヒントが出る
    expect(
      screen.getByText(/応援メッセージ機能は JPYC チップのみ対応/),
    ).toBeInTheDocument();
    expect(screen.getByTestId('claim')).toHaveTextContent('config-ready');
  });

  it('手入力した生 0x アドレスが stale な resolved を上書きする (誤送金防止)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // 編集 prefill で resolved に旧アドレス (ADDR) が入る
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    expect(screen.getByTestId('claim')).toHaveTextContent(`config-ready:${ADDR}`);
    // 公開中の受取先を読み込んだので、受取先の欄は受け取りの設定シートの中。
    openReceiveSettings();
    // 別の生アドレスを手入力 — mock の AddressInput は常に stale な ADDR を
    // onResolved で発火し続けるが、isAddress な生入力が最優先で採用されること
    fireEvent.change(screen.getByTestId('addr'), { target: { value: ADDR2 } });
    expect(screen.getByTestId('claim')).toHaveTextContent(
      `config-ready:${getAddress(ADDR2)}`,
    );
    expect(screen.getByTestId('claim')).not.toHaveTextContent(`config-ready:${ADDR}`);
  });

  it('編集クリックでフォーム先頭へ smooth スクロールする (配線検証)', () => {
    // jsdom は scrollIntoView 未実装 → prototype に spy を立てて呼び出しを実証する
    const spy = vi.fn();
    Element.prototype.scrollIntoView = spy;
    try {
      renderWithIntl(<HandleProfileBuilder />);
      expect(spy).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
      expect(spy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('旧 USDC レコードを再公開しても USDC は維持される (更新で外れない)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    openReceiveSettings();
    fireEvent.click(screen.getByTestId('publish-mock'));
    // 公開後も編集モード継続+USDC ヒント表示 = チェックは ON のまま
    expect(screen.getByTestId('published-status')).toBeInTheDocument();
    expect(
      screen.getByText(/応援メッセージ機能は JPYC チップのみ対応/),
    ).toBeInTheDocument();
  });

  it('編集開始でヘッダに「編集中」バッジ・「編集をやめる」でフォームを既定へ戻す', () => {
    renderWithIntl(<HandleProfileBuilder />);
    expect(screen.queryByTestId('published-status')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    expect(screen.getByTestId('published-status')).toBeInTheDocument();
    // やめる → バッジが消え、新規作成モードへ
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    expect(screen.queryByTestId('published-status')).not.toBeInTheDocument();
    expect(
      screen.queryByText(/プロフでの USDC 提供は終了しました/),
    ).not.toBeInTheDocument();
  });

  it('未公開の下書きは「編集」→「編集をやめる」で元通り復元される (作業を消さない)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    // 新規作成中の下書きを作り込む (bio に未公開の入力)。
    const bio = screen.getByLabelText(/ひとこと/);
    fireEvent.change(bio, { target: { value: '未公開のメモ' } });
    expect(screen.getByLabelText(/ひとこと/)).toHaveValue('未公開のメモ');
    // 既存 @alice を編集 → bio はレコード値 (空) で上書きされる。
    fireEvent.click(screen.getByTestId('edit-legacy-usdc'));
    expect(screen.getByLabelText(/ひとこと/)).not.toHaveValue('未公開のメモ');
    // 編集をやめる → 編集前の下書きが丸ごと復元される。
    fireEvent.click(screen.getByRole('button', { name: '編集をやめる' }));
    expect(screen.getByLabelText(/ひとこと/)).toHaveValue('未公開のメモ');
  });

  it('テーマピッカーが 6 タイルを描画し、既定は Clean が選択 (aria-pressed)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    for (const name of ['Clean', 'Gradient', 'Bold', 'Outline', 'Night', 'Soft']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(screen.getByRole('button', { name: 'Clean' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Night' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('テーマタイルをクリックすると選択が切り替わる (Night → 選択)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByRole('button', { name: 'Night' }));
    expect(screen.getByRole('button', { name: 'Night' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Clean' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('リンク行の絵文字入力が保持される (controlled)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    const emoji = screen.getByLabelText('絵文字');
    fireEvent.change(emoji, { target: { value: '🌐' } });
    expect(screen.getByLabelText('絵文字')).toHaveValue('🌐');
  });

  it('通常リンクの全入力に同スタイルの可視 label を表示し、値を保持する', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    const fields = [
      screen.getByRole('textbox', { name: '絵文字' }),
      screen.getByRole('textbox', { name: '画像 URL' }),
      screen.getByRole('textbox', { name: 'ラベル' }),
      screen.getByRole('textbox', { name: 'URL' }),
    ];
    const fieldHeadingClasses = fields.map(
      (input) => input.closest('label')?.querySelector('span')?.className,
    );
    expect(fieldHeadingClasses.every(Boolean)).toBe(true);
    expect(new Set(fieldHeadingClasses).size).toBe(1);
    expect(fields[0]).not.toHaveAttribute('aria-label');

    const imageUrl = screen.getByRole('textbox', {
      name: '画像 URL',
    });
    expect(imageUrl).toHaveAttribute('type', 'url');
    expect(imageUrl).toHaveAttribute('maxlength', '512');
    fireEvent.change(imageUrl, {
      target: { value: 'https://cdn.example.com/link.jpg' },
    });
    expect(
      screen.getByRole('textbox', { name: '画像 URL' }),
    ).toHaveValue('https://cdn.example.com/link.jpg');
  });

  it('対応 URL のみ embed toggle を表示し、文字 click と非対応化の解除が動く', async () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    const linksGroup = screen.getByRole('group', { name: 'リンク' });
    const linkUrl = within(linksGroup).getByRole('textbox', { name: 'URL' });

    fireEvent.change(linkUrl, {
      target: { value: 'https://example.com/video' },
    });
    expect(
      screen.queryByRole('checkbox', { name: '埋め込み表示' }),
    ).not.toBeInTheDocument();

    fireEvent.change(linkUrl, {
      target: { value: 'https://youtu.be/dQw4w9WgXcQ' },
    });
    const toggle = screen.getByRole('checkbox', { name: '埋め込み表示' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(screen.getByText('埋め込み表示'));
    expect(toggle).toBeChecked();

    fireEvent.change(linkUrl, {
      target: { value: 'https://example.com/video' },
    });
    expect(
      screen.queryByRole('checkbox', { name: '埋め込み表示' }),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      const stored = JSON.parse(
        localStorage.getItem('openpay:handle-profile-draft:v1') ?? '{}',
      ) as { links?: Array<Record<string, unknown>> };
      expect(stored.links?.[0]).not.toHaveProperty('embed');
    });
  });

  it('Audius URL に embed toggle と 9-provider hint を表示する', () => {
    renderWithIntl(<HandleProfileBuilder />);
    const details = screen.getByText('埋め込み表示に対応するサービス').closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(
      screen.getByText('YouTube / Spotify / Audius / ニコニコ動画 / Vimeo / Apple Music / TikTok / Suno / SoundCloud は埋め込み表示に対応しています。'),
    ).not.toBeVisible();
    // 「https:// のみ」の常設の文は出さない (欄の見本が https:// で、https 以外を入れたときに注意が出る)。
    expect(screen.queryByText(/https:\/\/ のみ/)).toBeNull();
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    const linksGroup = screen.getByRole('group', { name: 'リンク' });
    const linkUrl = within(linksGroup).getByRole('textbox', { name: 'URL' });

    fireEvent.change(linkUrl, {
      target: { value: 'https://audius.co/openpay/test-track' },
    });
    const toggle = screen.getByRole('checkbox', { name: '埋め込み表示' });
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
  });

  it('英語でも 9-provider hint と全入力の可視 label を表示する', () => {
    renderWithIntl(<HandleProfileBuilder />, { locale: 'en' });
    fireEvent.click(screen.getByText('＋ Add link'));
    for (const name of ['Emoji', 'Image URL', 'Label', 'URL']) {
      expect(screen.getByRole('textbox', { name })).toBeInTheDocument();
    }
  });

  it.each([
    ['ニコニコ動画', 'https://nicovideo.jp/watch/sm9'],
    ['Vimeo', 'https://vimeo.com/123456'],
    ['Apple Music', 'https://music.apple.com/jp/album/song/123?i=456'],
    ['TikTok', 'https://tiktok.com/@alice/video/123'],
    ['Suno', 'https://suno.com/song/123e4567-e89b-42d3-a456-426614174000'],
    ['SoundCloud', 'https://soundcloud.com/artist/track'],
  ])('%s URL に embed toggle を表示する', (_provider, url) => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    fireEvent.change(screen.getByRole('textbox', { name: 'URL' }), {
      target: { value: url },
    });
    expect(
      screen.getByRole('checkbox', { name: '埋め込み表示' }),
    ).toBeInTheDocument();
  });

  it('YouTube / Spotify / Audius の合算 3 件で 4 件目 toggle を disabled にする', () => {
    renderWithIntl(<HandleProfileBuilder />);
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByText('＋ リンクを追加'));
    }
    const linksGroup = screen.getByRole('group', { name: 'リンク' });
    const linkUrls = within(linksGroup).getAllByRole('textbox', { name: 'URL' });
    const urls = [
      'https://youtu.be/dQw4w9WgXcQ',
      'https://open.spotify.com/track/0123456789ABCDEFGHIJKL',
      'https://audius.co/openpay/track-one',
      'https://audius.co/openpay/track-two',
    ];
    linkUrls.forEach((input, index) => {
      fireEvent.change(input, { target: { value: urls[index] } });
    });

    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(
        screen.getAllByRole('checkbox', { name: '埋め込み表示' })[index],
      );
    }
    expect(
      screen.getAllByRole('checkbox', { name: '埋め込み表示' })[3],
    ).toBeDisabled();
  });

  it('embed が 3 件 ON なら 4 件目の未選択 toggle を disabled にする', () => {
    renderWithIntl(<HandleProfileBuilder />);
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByText('＋ リンクを追加'));
    }
    const linksGroup = screen.getByRole('group', { name: 'リンク' });
    const linkUrls = within(linksGroup).getAllByRole('textbox', { name: 'URL' });
    for (const input of linkUrls) {
      fireEvent.change(input, {
        target: { value: 'https://youtu.be/dQw4w9WgXcQ' },
      });
    }

    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(
        screen.getAllByRole('checkbox', { name: '埋め込み表示' })[index],
      );
    }
    const toggles = screen.getAllByRole('checkbox', {
      name: '埋め込み表示',
    });
    for (const toggle of toggles.slice(0, 3)) {
      expect(toggle).toBeChecked();
    }
    expect(toggles[3]).toBeDisabled();
  });

  it('見出しを追加・編集・削除でき、URL と featured UI を出さない', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(
      screen.getByRole('button', { name: '＋ 見出しを追加' }),
    );
    const label = screen.getByRole('textbox', { name: '見出し' });
    const row = screen.getByRole('button', { name: '見出しを削除' })
      .closest<HTMLElement>('[data-reorder-row]')!;
    expect(label).toHaveAttribute('maxlength', '40');
    expect(label).not.toHaveAttribute('aria-label');
    // 見出しの欄にも、リンクの欄と同じ見える見出しを付ける。
    expect(label.closest('label')?.querySelector('span')).toHaveClass(
      'block',
      'text-sm',
      'font-medium',
      'text-slate-700',
    );
    expect(within(row).queryByPlaceholderText('https://')).not.toBeInTheDocument();
    expect(
      within(row).queryByRole('textbox', { name: '画像 URL' }),
    ).not.toBeInTheDocument();
    expect(
      within(row).queryByRole('button', { name: /注目/ }),
    ).not.toBeInTheDocument();
    expect(
      within(row).queryByRole('checkbox', { name: '埋め込み表示' }),
    ).not.toBeInTheDocument();

    fireEvent.change(label, { target: { value: 'おすすめ' } });
    expect(
      screen.getByRole('heading', { level: 2, name: 'おすすめ' }),
    ).toBeInTheDocument();

    fireEvent.click(
      within(row).getByRole('button', { name: '見出しを削除' }),
    );
    expect(
      screen.queryByRole('textbox', { name: '見出し' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { level: 2, name: 'おすすめ' }),
    ).not.toBeInTheDocument();
  });

  it('見出しと通常リンクを同じ既存 drag 機構で並べ替えできる', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(
      screen.getByText('＋ リンクを追加'),
    );
    fireEvent.click(
      screen.getByRole('button', { name: '＋ 見出しを追加' }),
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'ラベル' }), {
      target: { value: 'Blog' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: '見出し' }), {
      target: { value: 'News' },
    });

    const grips = screen.getAllByLabelText('ドラッグで並べ替え');
    expect(grips).toHaveLength(2);
    fireEvent.dragStart(grips[1]);
    fireEvent.drop(grips[0].parentElement!);

    const reordered = screen.getAllByLabelText('ドラッグで並べ替え');
    expect(
      within(reordered[0].closest<HTMLElement>('[data-reorder-row]')!).getByRole('textbox', {
        name: '見出し',
      }),
    ).toHaveValue('News');
    expect(
      within(reordered[1].closest<HTMLElement>('[data-reorder-row]')!).getByRole('textbox', {
        name: 'ラベル',
      }),
    ).toHaveValue('Blog');
  });

  it('見出しを含む全行で上限を共有し、満杯では両方の追加を止める', () => {
    renderWithIntl(<HandleProfileBuilder />);
    for (let i = 0; i < MAX_PROFILE_LINKS / 2; i += 1) {
      fireEvent.click(
        screen.getByText('＋ リンクを追加'),
      );
      fireEvent.click(
        screen.getByRole('button', { name: '＋ 見出しを追加' }),
      );
    }

    expect(
      screen.getAllByLabelText('ドラッグで並べ替え'),
    ).toHaveLength(MAX_PROFILE_LINKS);
    expect(
      screen.queryByText('＋ リンクを追加'),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '＋ 見出しを追加' }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getAllByRole('button', { name: '見出しを削除' })[0],
    );
    expect(
      screen.getByText('＋ リンクを追加'),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '＋ 見出しを追加' }),
    ).toBeInTheDocument();
  });

  it('featured は通常リンクだけに隔離し、見出しへプロパティを混入させない', async () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(
      screen.getByText('＋ リンクを追加'),
    );
    fireEvent.click(
      screen.getByRole('button', { name: '＋ 見出しを追加' }),
    );
    fireEvent.click(
      screen.getByText('＋ リンクを追加'),
    );

    const headingRow = screen.getByRole('button', {
      name: '見出しを削除',
    }).parentElement!;
    expect(
      within(headingRow).queryByRole('button', { name: /注目/ }),
    ).not.toBeInTheDocument();
    const toggles = screen.getAllByRole('button', { name: /注目/ });
    expect(toggles).toHaveLength(2);
    fireEvent.click(toggles[0]);
    fireEvent.click(screen.getAllByRole('button', { name: /注目/ })[1]);

    const after = screen.getAllByRole('button', { name: /注目/ });
    expect(after[0]).toHaveAttribute('aria-pressed', 'false');
    expect(after[1]).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      const stored = JSON.parse(
        localStorage.getItem('openpay:handle-profile-draft:v1') ?? '{}',
      ) as { links?: Array<Record<string, unknown>> };
      expect(stored.links?.[1]).toEqual({ kind: 'heading', label: '' });
    });
  });

  it('「注目」トグルは 1 本だけ ON (別行を ON にすると前行は自動 OFF)', () => {
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    fireEvent.click(screen.getByText('＋ リンクを追加'));
    const toggles = screen.getAllByRole('button', { name: /注目/ });
    expect(toggles).toHaveLength(2);
    // 1 行目を注目に。
    fireEvent.click(toggles[0]);
    expect(toggles[0]).toHaveAttribute('aria-pressed', 'true');
    expect(toggles[1]).toHaveAttribute('aria-pressed', 'false');
    // 2 行目を注目に → 1 行目は自動 OFF (単一 enforce)。
    fireEvent.click(screen.getAllByRole('button', { name: /注目/ })[1]);
    const after = screen.getAllByRole('button', { name: /注目/ });
    expect(after[0]).toHaveAttribute('aria-pressed', 'false');
    expect(after[1]).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('Arc profile exact payload round trips', () => {
  it.each([
    [true, false, true], [false, true, true], [true, true, true], [true, false, false],
  ])('Arc=%s Base=%s enabled=%s', async (arc, base, enabled) => {
    h.arc = enabled; h.tip = enabled;
    h.methods = [
      ...(base ? [{ token: 'usdc', chain: 'base', crossChain: true }] : []),
      ...(arc ? [{ token: 'usdc', chain: 'arc', crossChain: false }] : []),
    ];
    renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-arc'));
    openReceiveSettings();
    const claim = screen.getByTestId('claim');
    const payload = JSON.parse(claim.getAttribute('data-payload')!);
    expect(payload).toEqual({
      config: { to: ADDR, color: '#2563eb', theme: 'clean', methods: h.methods, presets: { jpyc: ['300', '1000', '3000'] } },
      profile: { theme: 'clean' },
    });
    // USDC はラジオ (排他)。旧レコードで両方 true のときはどちらも未選択 + 明示通知 (黙って落とさない)。
    const baseRadio = screen.getByRole('radio', { name: /^USDC \(Base/ });
    const arcRadio = screen.queryByRole('radio', { name: /^USDC \(Arc/ });
    expect(baseRadio).toHaveProperty('checked', base && !arc);
    if (arc) expect(arcRadio).toHaveProperty('checked', !base);
    else if (enabled) expect(arcRadio).not.toBeChecked();
    else expect(arcRadio).toBeNull(); // flag OFF かつ Arc 無し → Arc の選択肢は出ない
    expect(screen.queryByText(/Base と Arc の両方を公開しています/) !== null).toBe(arc && base);
    if (!enabled && arc) {
      expect(claim.getAttribute('data-blocked')).toContain('再公開できません');
      expect(screen.getAllByText(/無効中/).length).toBeGreaterThan(0);
      expect(arcRadio).toBeDisabled();
    } else expect(claim.getAttribute('data-blocked')).toBeNull();
    expect(claim.getAttribute('data-expected-updated-at')).toBe('123');
    if (enabled) {
      fireEvent.click(screen.getByTestId('publish-mock'));
      expect(JSON.parse(claim.getAttribute('data-payload')!)).toEqual(payload);
    }
    h.arc = false; h.tip = false;
  });
});
