import { createHash } from 'node:crypto';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../_helpers/i18n';

// F-8 PR-19 (HandleProfileBuilder をセクション単位の component に分ける) の網。期待値はすべて分割前の
// component (origin/main b90757b9) で採取したもの。分割に合わせて採り直さない — hash が変わったら DOM が
// 変わったので、分割の方を直す。固定するもの:
//   - 全 DOM の hash (新規・接続済み・入力済みで任意のまとまりを全部開いた状態・受け取りのシート 2 通り・
//     編集中 → 未公開の変更 → コピー済み → QR → 公開 → 編集をやめる)
//   - 公開に送る payload の完全一致 (入力済みの下書き)
//   - claim panel に渡す props (payload・止める理由・編集中の handle・dirty・自動編集の可否・公開ボタンの帯の置き場)
//   - 子 component に分けても入力欄・折りたたみ・画像の失敗状態を作り直さないこと (node の同一性と focus)
// 振る舞いの細部 (検証・自動補完・並べ替え・embed の上限 等) は HandleProfileBuilder.test.tsx が固定している。

const ADDR = '0x52d4901142e2B5680027da5EB47C86CB02a3cA81';
const ADDR2 = '0x000000000000000000000000000000000000dEaD';
const STORAGE_KEY = 'openpay:handle-profile-draft:v1';
const h = vi.hoisted(() => ({
  arc: false,
  enableJpycAvalanche: false,
  connectedAddress: undefined as string | undefined,
}));

vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    isArcTipEnabled: () => h.arc,
    env: {
      ...actual.env,
      enableHandles: true,
      get enableJpycAvalanche() {
        return h.enableJpycAvalanche;
      },
    },
  };
});
vi.mock('wagmi', () => ({
  useAccount: () => ({ address: h.connectedAddress }),
}));
vi.mock('@/hooks/useOrigin', () => ({ useOrigin: () => 'https://test.local' }));
vi.mock('@/hooks/useResolveAddress', () => ({
  useResolveAddress: (input: string) => ({ data: input === 'alice.eth' ? { address: ADDR } : null }),
}));
vi.mock('@/components/AddressInput', () => ({
  AddressInput: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <input data-testid="addr" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));
// 本物の claim panel (SIWE/react-query) は持ち込まず、受け取った props をすべて DOM に書き出す
// (→ DOM の hash に入る)。公開ボタンの帯は本物と同じく barSlots へ portal する (置き場の配線を固定する)。
vi.mock('@/components/HandleClaimPanel', () => ({
  HandleClaimPanel: (props: {
    payload: unknown;
    publishBlockedReason?: string;
    onEdit: (handle: string, config: unknown, profile?: unknown, updatedAt?: number) => void;
    editingHandle: string | null;
    expectedUpdatedAt?: number;
    isDirty: boolean;
    isClean: boolean;
    host: string;
    onStopEditing: () => void;
    canAutoEdit?: unknown;
    barSlots: [HTMLElement | null, HTMLElement | null];
    onPublished: (snapshot: { handle: string; payload: unknown; updatedAt: number }) => void;
  }) => (
    <div
      data-testid="claim"
      data-payload={JSON.stringify(props.payload)}
      data-blocked={props.publishBlockedReason ?? ''}
      data-editing={props.editingHandle ?? ''}
      data-expected-updated-at={props.expectedUpdatedAt ?? ''}
      data-dirty={String(props.isDirty)}
      data-clean={String(props.isClean)}
      data-host={props.host}
      data-can-auto-edit={props.canAutoEdit ? 'yes' : 'no'}
    >
      <button
        type="button"
        data-testid="edit-named"
        onClick={() => props.onEdit(
          'alice',
          { to: ADDR, name: 'Published Alice', methods: [{ token: 'jpyc', chain: 'polygon' }] },
          { bio: 'Published bio', theme: 'clean' },
          Date.UTC(2026, 6, 10, 10, 0, 0),
        )}
      />
      <button
        type="button"
        data-testid="publish-mock"
        onClick={() => props.payload && props.onPublished({
          handle: 'alice', payload: props.payload, updatedAt: Date.UTC(2026, 6, 10, 11, 0, 0),
        })}
      />
      <button type="button" data-testid="stop-mock" onClick={props.onStopEditing} />
      {props.barSlots[0] && createPortal(<span data-testid="bar-mobile">bar</span>, props.barSlots[0])}
      {props.barSlots[1] && createPortal(<span data-testid="bar-desktop">bar</span>, props.barSlots[1])}
    </div>
  ),
}));

import { HandleProfileBuilder } from '@/components/HandleProfileBuilder';

// 任意のまとまりを全部使った下書き (非 https の SNS・不正な戻り先 URL・注目・見出し・埋め込みを含む)。
const RICH_DRAFT = {
  to: ADDR,
  name: 'Alice',
  bio: 'Hello there',
  avatar: 'https://images.example/avatar.png',
  cover: 'https://images.example/cover.png',
  color: '#ef4444',
  theme: 'gradient',
  font: 'serif',
  linkLayout: 'grid',
  jpycKaia: false,
  usdcBase: true,
  socials: ['https://x.com/alice', 'http://github.com/alice'],
  links: [
    { label: 'Blog', url: 'https://blog.example', emoji: '📝', imageUrl: 'https://images.example/blog.png', featured: true },
    { kind: 'heading', label: 'Music' },
    { label: 'Video', url: 'https://youtu.be/dQw4w9WgXcQ', embed: true },
  ],
  message: 'Hi',
  thanks: 'Thanks!',
  thanksUrl: 'foo',
};

function seed(draft: Record<string, unknown>) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(draft));
}

// この画面の <svg> は lucide-react の icon と QR (qrcode.react)。版更新で path data や既定の描画属性が変わると
// 自前の code と無関係に hash が落ちるので、複製した tree の各 <svg> の子を空にし、属性は配置と a11y に効く
// class/width/height/role/aria-* だけ残し、class からも lucide / lucide-* を外す (R10a・R11b の網と同じ規則)。
// QR の中身は modal の本文に出る URL の文字で固定される。<svg> の外の DOM は bytes のまま。
const SVG_KEPT_ATTR = /^(class|width|height|role|aria-.+)$/;
function withoutSvgInternals(root: HTMLElement) {
  const copy = root.cloneNode(true) as HTMLElement;
  for (const svg of copy.querySelectorAll('svg')) {
    svg.replaceChildren();
    for (const { name } of [...svg.attributes]) if (!SVG_KEPT_ATTR.test(name)) svg.removeAttribute(name);
    const cls = svg.getAttribute('class');
    if (cls !== null) {
      svg.setAttribute('class', cls.split(/\s+/).filter((c) => c && c !== 'lucide' && !c.startsWith('lucide-')).join(' '));
    }
  }
  return copy;
}
// all = 全 DOM の sha256 (網の本体)。parts = 左の列の節・右の列・下のバー・modal ごとの短い hash と冒頭の文字で、
// 落ちたときにどの節が変わったかを snapshot の diff に出す補助 (all は弱めない)。行単位の差分が要るときは、
// 一時的に withoutSvgInternals(container).innerHTML を分割前後の両 tree で書き出して diff する。
// 基準値を意図して採り直すのは DOM を意図して変えたときだけ (分割では採り直さない)。
function hashDom(container: HTMLElement) {
  const sha256 = (html: string) => createHash('sha256').update(html).digest('hex');
  const dom = withoutSvgInternals(container);
  const [grid, ...rest] = [...dom.firstElementChild!.children];
  const [left, aside] = [...grid.children];
  return {
    all: sha256(dom.innerHTML),
    parts: [...left.children, aside, ...rest].map((el) => (
      `${el.tagName.toLowerCase()} ${sha256(el.outerHTML).slice(0, 12)} ${el.textContent!.slice(0, 16)}`
    )),
  };
}
function payload() {
  return JSON.parse(screen.getByTestId('claim').getAttribute('data-payload')!);
}
function openAllGroups(container: HTMLElement) {
  for (const summary of container.querySelectorAll('details > summary')) fireEvent.click(summary);
}
function openReceiveSettings() {
  fireEvent.click(screen.getAllByRole('button', { name: /^(設定|Settings)$/ })[0]);
}

beforeEach(() => {
  h.arc = false;
  h.enableJpycAvalanche = false;
  h.connectedAddress = undefined;
  localStorage.clear();
  // 公開ステータスの相対時刻 (「1 時間前」) を固定する。
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 6, 10, 12, 0, 0));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => {}) } });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('HandleProfileBuilder pre-split pinning (F-8 PR-19)', () => {
  it('pins the DOM of a fresh builder (ja) and a connected wallet (en)', () => {
    const fresh = renderWithIntl(<HandleProfileBuilder />);
    expect(screen.getByTestId('bar-desktop')).toBeInTheDocument();
    const ja = hashDom(fresh.container);
    fresh.unmount();
    h.connectedAddress = ADDR;
    const connected = renderWithIntl(<HandleProfileBuilder />, { locale: 'en' });
    // 接続中のウォレットで受取先を埋めたら、長いアドレスの欄ではなく要約を見せる。
    expect(screen.queryByTestId('addr')).toBeNull();
    expect(screen.getByText('Connected wallet')).toBeInTheDocument();
    expect({ ja, en: hashDom(connected.container) }).toMatchInlineSnapshot(`
      {
        "en": {
          "all": "b3c867c8d33df4fae01d0e0d2dcd496fdf65c7063c4ff76d194b2832501f1ee4",
          "parts": [
            "div 1e8f11f255c0 Your page",
            "section 131797e335f0 ReceivingSetting",
            "section dab465fd298b ProfileDisplay n",
            "aside 6fe5224de12b Preview@Choose a",
            "div c4770e3ba873 bar",
          ],
        },
        "ja": {
          "all": "bb97dc3920529de4a6775480a99735f0458a8bfaf9cd26fcca7874c0ee405003",
          "parts": [
            "div e0cf8b70e923 あなたのページ",
            "section 2d441ccb5f4e 受け取り設定受取先アドレスか E",
            "section 3af10db52229 プロフィール表示名ひとこと0/1",
            "aside e27fb8b6aa5e プレビュー@通貨・チェーンを選ぶ",
            "div c4770e3ba873 bar",
          ],
        },
      }
    `);
  });

  it('pins the DOM with every optional group open and the exact publish payload', () => {
    seed(RICH_DRAFT);
    const view = renderWithIntl(<HandleProfileBuilder />);
    openAllGroups(view.container);
    expect(view.container.querySelectorAll('details:not([open])')).toHaveLength(0);
    // 不正な戻り先 URL の検証文・非 https の警告・埋め込みの切り替えが出ている状態を固定する。
    expect(screen.getByRole('textbox', { name: /^お礼と一緒に出すリンク/ })).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('claim').getAttribute('data-blocked')).not.toBe('');
    expect(payload()).toMatchInlineSnapshot(`
      {
        "config": {
          "color": "#ef4444",
          "message": "Hi",
          "methods": [
            {
              "chain": "polygon",
              "token": "jpyc",
            },
            {
              "chain": "base",
              "crossChain": true,
              "token": "usdc",
            },
          ],
          "name": "Alice",
          "presets": {
            "jpyc": [
              "300",
              "1000",
              "3000",
            ],
          },
          "thanks": "Thanks!",
          "thanksUrl": "foo",
          "theme": "gradient",
          "to": "0x52d4901142e2B5680027da5EB47C86CB02a3cA81",
        },
        "profile": {
          "avatar": "https://images.example/avatar.png",
          "bio": "Hello there",
          "cover": "https://images.example/cover.png",
          "font": "serif",
          "linkLayout": "grid",
          "links": [
            {
              "emoji": "📝",
              "featured": true,
              "imageUrl": "https://images.example/blog.png",
              "label": "Blog",
              "url": "https://blog.example",
            },
            {
              "kind": "heading",
              "label": "Music",
            },
            {
              "embed": true,
              "label": "Video",
              "url": "https://youtu.be/dQw4w9WgXcQ",
            },
          ],
          "socials": [
            "https://x.com/alice",
          ],
          "theme": "gradient",
        },
      }
    `);
    expect(hashDom(view.container)).toMatchInlineSnapshot(`
      {
        "all": "9df8aaa3d45fa84849c5655644fabdafbaebc7b973ecd2eb60d9402ecc767af9",
        "parts": [
          "div e572fc673e59 Alice@handleプレビュ",
          "div 2ca50c09b3fa あなたのページ",
          "section fe6a46953295 受け取り設定0x52d4…cA8",
          "section f2aaa4dbefda プロフィール表示名ひとことHel",
          "aside 92eb3d72b8e4 プレビューAliceHello ",
          "div c4770e3ba873 bar",
        ],
      }
    `);
  });

  it('pins the receive settings sheet (Arc ON・Avalanche ON・旧レコードの Base+Arc 両方 / Arc OFF の Arc 下書き)', () => {
    h.arc = true;
    h.enableJpycAvalanche = true;
    seed({ to: ADDR, jpycAvalanche: true, usdcBase: true, usdcArc: true });
    const both = renderWithIntl(<HandleProfileBuilder />);
    openReceiveSettings();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const arcOn = hashDom(both.container);
    both.unmount();
    h.arc = false;
    h.enableJpycAvalanche = false;
    seed({ to: 'alice.eth', usdcArc: true });
    const inactive = renderWithIntl(<HandleProfileBuilder />);
    openReceiveSettings();
    expect(within(screen.getByRole('dialog')).getByRole('radio', { name: /USDC \(Arc/ })).toBeDisabled();
    expect({ arcOn, arcOff: hashDom(inactive.container) }).toMatchInlineSnapshot(`
      {
        "arcOff": {
          "all": "c5eeae00ffb57c3ebb07e1649fe394f07f28d6e9812c7958f5a4f5cc4fa06778",
          "parts": [
            "div 9e9d4e13728d H@handleプレビューへ",
            "div 405fd43b6c40 あなたのページ",
            "section 20c321a66e17 受け取り設定0x52d4…cA8",
            "div f888f9065f74 受け取りの設定完了受取先受取先ア",
            "section 3af10db52229 プロフィール表示名ひとこと0/1",
            "aside d1a1ae7f36d7 プレビュー@無効中（点灯待ち）通",
            "div c4770e3ba873 bar",
          ],
        },
        "arcOn": {
          "all": "cd8356e843c558b76f135455d934daa086afa8d24c9babc70bebe52b0065c8ad",
          "parts": [
            "div 9e9d4e13728d H@handleプレビューへ",
            "div 9ea068e98f4c あなたのページ",
            "section 6189a77df581 受け取り設定0x52d4…cA8",
            "div 53512d17f313 受け取りの設定完了受取先受取先ア",
            "section 3af10db52229 プロフィール表示名ひとこと0/1",
            "aside 89e1c395136e プレビュー@通貨・チェーンを選ぶ",
            "div c4770e3ba873 bar",
          ],
        },
      }
    `);
  });

  it('pins the DOM through editing → dirty → copied → QR → published → stop editing', async () => {
    seed({ name: '編集前の下書き', bio: '未公開のメモ' });
    const view = renderWithIntl(<HandleProfileBuilder />);
    fireEvent.click(screen.getByTestId('edit-named'));
    const editing = hashDom(view.container);
    fireEvent.change(screen.getByLabelText('表示名'), { target: { value: 'Draft Alice' } });
    expect(screen.getByTestId('claim')).toHaveAttribute('data-dirty', 'true');
    const dirty = hashDom(view.container);
    fireEvent.click(screen.getByRole('button', { name: 'URL をコピー' }));
    await screen.findByRole('button', { name: 'コピーしました' });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://test.local/@alice');
    const copied = hashDom(view.container);
    fireEvent.click(screen.getByRole('button', { name: 'QRコード' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('https://test.local/@alice');
    const qr = hashDom(view.container);
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));
    fireEvent.click(screen.getByTestId('publish-mock'));
    expect(screen.getByTestId('claim')).toHaveAttribute('data-dirty', 'false');
    const published = hashDom(view.container);
    fireEvent.click(screen.getByTestId('stop-mock'));
    expect(screen.getByLabelText('表示名')).toHaveValue('編集前の下書き');
    const stopped = hashDom(view.container);
    expect({ editing, dirty, copied, qr, published, stopped }).toMatchInlineSnapshot(`
      {
        "copied": {
          "all": "d4e07d75b3e2fd2a986c58639532b85f9cd9208d2fd4697a6fc5b37e6b6fc8e6",
          "parts": [
            "div 8af3385c7fc6 DDraft Alice@ali",
            "div 04d6af2c466b あなたのページ公開中最終更新 2",
            "section bf96b76a5291 受け取り設定0x52d4…cA8",
            "section eae825b61462 プロフィール表示名ひとことPub",
            "aside 39216e76873d プレビューDDraft Alic",
            "div c4770e3ba873 bar",
          ],
        },
        "dirty": {
          "all": "e2bf10a8d3d90e683fcf5ec3832ae191d13b25d61fe476b3f97cf2c454c7443f",
          "parts": [
            "div 8af3385c7fc6 DDraft Alice@ali",
            "div e44b588e44b9 あなたのページ公開中最終更新 2",
            "section bf96b76a5291 受け取り設定0x52d4…cA8",
            "section eae825b61462 プロフィール表示名ひとことPub",
            "aside 39216e76873d プレビューDDraft Alic",
            "div c4770e3ba873 bar",
          ],
        },
        "editing": {
          "all": "2c411dde26e55fb3955f453b91d7e2557c1154ea1529f6009eb0d4eed0771156",
          "parts": [
            "div 3ac97aa67a71 PPublished Alice",
            "div 0571aeb5de8d あなたのページ公開中最終更新 2",
            "section bf96b76a5291 受け取り設定0x52d4…cA8",
            "section 9d42d8bf75bf プロフィール表示名ひとことPub",
            "aside e906ee853ab4 プレビューPPublished ",
            "div c4770e3ba873 bar",
          ],
        },
        "published": {
          "all": "666d363461cdc7aaf9a0d4eacbf6d48a7c63e592b676399312ca10f4f329a588",
          "parts": [
            "div 8af3385c7fc6 DDraft Alice@ali",
            "div 0b2b939935ab あなたのページ公開中最終更新 1",
            "section bf96b76a5291 受け取り設定0x52d4…cA8",
            "section eae825b61462 プロフィール表示名ひとことPub",
            "aside 39216e76873d プレビューDDraft Alic",
            "div c4770e3ba873 bar",
          ],
        },
        "qr": {
          "all": "c00704b1a11e6154c3531d8ecbe8542c17f6a991716352c2a3f50b77acffdf27",
          "parts": [
            "div 8af3385c7fc6 DDraft Alice@ali",
            "div 04d6af2c466b あなたのページ公開中最終更新 2",
            "section bf96b76a5291 受け取り設定0x52d4…cA8",
            "section eae825b61462 プロフィール表示名ひとことPub",
            "aside 39216e76873d プレビューDDraft Alic",
            "div c4770e3ba873 bar",
            "div b1735403fe57 @alicehttps://te",
          ],
        },
        "stopped": {
          "all": "f264debd74d245bfc69785619a822a5c6b32c2e707cdb47d8311ac4310527d7d",
          "parts": [
            "div a51e0d185cc4 編編集前の下書き@handleプ",
            "div e0cf8b70e923 あなたのページ",
            "section 2d441ccb5f4e 受け取り設定受取先アドレスか E",
            "section 8f22efbf0da7 プロフィール表示名ひとこと未公開",
            "aside de63fea02fc3 プレビュー編編集前の下書き未公開",
            "div c4770e3ba873 bar",
          ],
        },
      }
    `);
  });

  it('子 component に分けても入力欄・折りたたみ・画像の失敗状態を作り直さない (node の同一性と focus)', async () => {
    seed({ ...RICH_DRAFT, thanksUrl: 'https://example.com/thanks' });
    const view = renderWithIntl(<HandleProfileBuilder />);
    openAllGroups(view.container);
    const mini = screen.getByTestId('handle-mini-preview');
    const avatarImg = () => mini.querySelector('img[src$="avatar.png"]');
    fireEvent.error(avatarImg()!);
    expect(avatarImg()).toBeNull();
    const details = [...view.container.querySelectorAll('details')];
    const fields = () => ({
      name: screen.getByLabelText('表示名'),
      bio: screen.getByLabelText(/^ひとこと/),
      color: screen.getByPlaceholderText('#2563eb'),
      cover: screen.getByRole('textbox', { name: /^カバー画像 URL/ }),
      social: screen.getAllByPlaceholderText('https://x.com/yourname')[0],
      linkLabel: screen.getAllByRole('textbox', { name: 'ラベル' })[0],
      heading: screen.getByRole('textbox', { name: '見出し' }),
      linkUrl: screen.getAllByRole('textbox', { name: 'URL' })[0],
      message: screen.getByLabelText(/^チップの画面に出す言葉/),
      thanksUrl: screen.getByRole('textbox', { name: /^お礼と一緒に出すリンク/ }),
    });
    const before = fields();
    for (const key of Object.keys(before) as Array<keyof typeof before>) {
      const node = before[key];
      node.focus();
      fireEvent.change(node, { target: { value: `${(node as HTMLInputElement).value}x` } });
      expect(fields()[key]).toBe(node);
      expect(node).toHaveFocus();
    }
    expect([...view.container.querySelectorAll('details')]).toEqual(details);
    expect(details.every((d) => d.open)).toBe(true);
    // ミニプレビューのアバターの失敗状態は、無関係な入力の再描画で消えない (頭文字のまま)。
    expect(avatarImg()).toBeNull();
    // 受け取りのシートの入力欄も、打っている間に作り直さない。
    openReceiveSettings();
    const sheetInput = within(screen.getByRole('dialog')).getByTestId('addr');
    sheetInput.focus();
    fireEvent.change(sheetInput, { target: { value: ADDR2 } });
    expect(within(screen.getByRole('dialog')).getByTestId('addr')).toBe(sheetInput);
    expect(sheetInput).toHaveFocus();
    await waitFor(() => expect(payload().config.to).toBe(ADDR2));
  });
});
