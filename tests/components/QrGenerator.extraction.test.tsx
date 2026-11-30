import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, within } from '@testing-library/react';
import { renderWithIntl as render } from '../_helpers/i18n';
import type { QrSettings } from '@/hooks/useQrSettings';
import ja from '@/messages/ja.json';
import en from '@/messages/en.json';

// R11b (QrGenerator の表示節を components/qr/* へ抽出) の pinning。
// 期待値はすべて抽出前の main で記録・確認したもの。抽出に合わせて作り直さない
// (Phase 6 原則 2)。固定するもの:
//   - 生成される決済 URL / EIP-681 URI の完全一致 (JPYC/USDC・チェーン・金額有無・会計メタ・split・FX)
//   - 各節 (①金額 ②受取先 会計 高度な設定 ③QR 下部バー モーダル) の DOM (要素・属性・class・順序・文言)
//   - 子 component への分割で remount しないこと (focus・<details> の開閉・入力 node の同一性)
//   - モーダルの再表示とキャッシュ (コピー状態・前回 QR の保存・着金監視の再開)
//   - FX の期限が子の mount/unmount をまたいで保たれること
//   - SVG/PNG 保存が「今の」主 QR の ref を読むこと・印刷
//   - 下部バーの WebKit 再描画 effect の発火条件 (B-R11d: 出現時も含める)
// B-R11d の意図した差分: modal の focus 保持・バー出現時の再描画・モード切替時の入力保持。
// 分配は USDC だけ (2026-10-11) の意図した差分: JPYC のシートに分配の欄を出さない (sheet)・分配の説明に
// 「USDC の」(usdc の sheet)・JPYC の保存済み分配は URL に入らず為替換算のボタンが出る (seeded の amount)。

const mocks = vi.hoisted(() => ({
  balance: undefined as bigint | undefined,
  read: vi.fn(),
  provider: vi.fn((): string => 'pimlico-7702'),
  forwarder: vi.fn((): `0x${string}` | null => null),
  origin: 'https://test.local',
  account: {
    address: undefined as `0x${string}` | undefined,
    isConnected: false,
  },
  usageFee: false,
}));
vi.mock('wagmi', () => ({
  useAccount: () => mocks.account,
  useReadContract: (args: unknown) => {
    mocks.read(args);
    return { data: mocks.balance };
  },
}));
vi.mock('@/hooks/useResolveAddress', () => ({
  useResolveAddress: () => ({ data: null, isFetching: false, error: null }),
}));
vi.mock('@/hooks/useOrigin', () => ({ useOrigin: () => mocks.origin }));
vi.mock('@/hooks/useMarketRates', () => ({
  useMarketRates: () => ({
    data: { usdcJpy: 150, updatedAt: '2026-09-24T00:00:00.000Z' },
  }),
}));
vi.mock('@/lib/jpycGaslessProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/jpycGaslessProvider')>()),
  resolveJpycGaslessProvider: mocks.provider,
}));
vi.mock('@/lib/relay/forwarderConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/relay/forwarderConfig')>()),
  jpycForwarderFor: mocks.forwarder,
}));
// a1 利用料の注記 (受取先 ≠ 接続ウォレット) だけを点灯できるよう enableUsageFee を差し替える。
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, key) =>
        key === 'enableUsageFee' ? mocks.usageFee : Reflect.get(target, key),
    }),
  };
});

import { QrGenerator } from '@/components/QrGenerator';

type Locale = 'ja' | 'en';

const RECEIVER = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const CONNECTED = '0x1111111111111111111111111111111111111111';
const SPLIT = '0x2222222222222222222222222222222222222222';
const FORWARDER = '0x1234567890123456789012345678901234567890';
const BASE_URL = `https://test.local/pay?to=${RECEIVER}`;
const NOW = Date.parse('2026-09-24T00:00:00.000Z');
const SETTINGS_KEY = 'openpay:qr-settings:v2';
const LAST_QR_KEY = 'openpay:lastQr:v1';
const frames = new Map<number, FrameRequestCallback>();

let locale: Locale = 'ja';
let container: HTMLElement;
const msgs = () => (locale === 'ja' ? ja : en);
const labels = () => msgs().QrGenerator;

function seed(settings: Partial<QrSettings> = {}) {
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({ receiver: RECEIVER, receiverSource: 'manual', ...settings }),
  );
}

function renderQr() {
  const view = render(<QrGenerator />, { locale });
  container = view.container;
  return view;
}

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
}

function flushFrames() {
  const pending = [...frames.values()];
  frames.clear();
  for (const callback of pending) callback(0);
}

function amountInput() {
  const pattern = labels()
    .amountLabel.replace(/[()]/g, '\\$&')
    .replace('{symbol}', '[A-Z]+');
  return screen.getByRole('textbox', { name: new RegExp(`^${pattern}$`) });
}

function amount(value: string) {
  fireEvent.change(amountInput(), { target: { value } });
}

function receiverInput() {
  return screen.getByPlaceholderText(msgs().AddressInput.placeholder);
}

// 2026-10 磨き上げ P2: 受取先・通貨とチェーン・支払い方法・控えとポスターは「お店の設定」シート。
// 旧 ② 受取先の開閉と「高度な設定」は、どちらもシートを開く「設定」ボタンになった。
function settingsButton() {
  return screen.getByRole('button', {
    name: new RegExp(`^${labels().shopSettings.open}$`),
  });
}
const step2Toggle = settingsButton;
const advancedToggle = settingsButton;

function closeSettings() {
  const sheet = screen.queryByRole('dialog', { name: labels().shopSettings.title });
  if (sheet) {
    fireEvent.click(within(sheet).getByRole('button', { name: labels().shopSettings.done }));
  }
}

function qrDialog() {
  return screen.getByRole('dialog', { name: labels().qrModalTitle });
}

function openQr() {
  // QR の画面は設定シートを閉じてから開く (2 つの dialog を重ねない)。
  closeSettings();
  fireEvent.click(screen.getAllByRole('button', { name: labels().showQr })[0]);
  return qrDialog();
}

function closeQr() {
  fireEvent.click(
    within(qrDialog()).getByRole('button', {
      name: labels().qrModalClose,
    }),
  );
}

function displayedUrl() {
  return within(qrDialog()).getByText(
    /^https:\/\/test\.local\/pay\?/,
  ).textContent;
}

function detailsOf(text: string) {
  return screen.getByText(text).closest('details')!;
}

function mobileBar() {
  return container.querySelector<HTMLDivElement>('div.sticky.bottom-14');
}

const h = (value: string) =>
  createHash('sha256').update(value).digest('hex').slice(0, 12);

// この画面の <svg> はすべて第三者の出力 (lucide-react のアイコン・qrcode.react の QR)。
// その中身 (path の d・QR の module 数で変わる viewBox 等) や lucide が icon 名から
// 付ける class (lucide / lucide-*) を digest に含めると、依存の更新 (renovate の
// lockFileMaintenance 等) だけで全 digest が落ちて無関係の PR を止めるので、digest の
// 前に外す。残すのは <svg> 要素自身の位置と、こちらが指定する配置・a11y 系の属性
// (class の自前 utility・width/height・role・aria-*)。QR の中身は決済 URL の完全一致
// (displayedUrl) で、SVG/PNG 保存は serialize 結果の一致で別に固定している。
const SVG_KEPT_ATTR = /^(class|width|height|role|aria-.+)$/;
function withoutSvgInternals(el: Element): Element {
  const clone = el.cloneNode(true) as Element;
  for (const svg of Array.from(clone.querySelectorAll('svg'))) {
    svg.replaceChildren();
    for (const { name } of Array.from(svg.attributes)) {
      if (!SVG_KEPT_ATTR.test(name)) svg.removeAttribute(name);
    }
    const cls = svg.getAttribute('class');
    if (cls !== null) {
      svg.setAttribute(
        'class',
        cls
          .split(/\s+/)
          .filter((c) => c && c !== 'lucide' && !c.startsWith('lucide-'))
          .join(' '),
      );
    }
  }
  return clone;
}

// 節ごとの DOM digest (outerHTML = 要素・属性・class・子の順序・文言をすべて含む。
// ただし <svg> の中身は上の withoutSvgInternals で外す)。
// どの節が変わったかが 1 行の diff で読めるよう、節名つきの 1 文字列にする。
function sections(): string {
  // 下部バーの再描画 frame を先に消化し、style 属性を確定させてから記録する。
  flushFrames();
  const [offline, grid, ...outside] = Array.from(container.children);
  const [left, right, ...rest] = Array.from(grid.children);
  // 左列の節は中身で名前を付ける (受取先の欄・ガス用ウォレット等は出たり出なかったりするので位置では決めない)。
  const leftName = (el: Element, i: number) =>
    el.getAttribute('aria-labelledby') === 'qr-amount-heading'
      ? 'amount'
      : el.getAttribute('aria-labelledby') === 'qr-receiver-inline-heading'
        ? 'receiver'
        : el.tagName === 'DETAILS'
          ? 'accounting'
          : `left${i}`;
  const restName = (el: Element) =>
    el.getAttribute('role') === 'dialog'
      ? 'modal'
      : el.querySelector('[aria-labelledby="shop-settings-title"]')
        ? 'sheet'
        : 'bar';
  const deep = (el: Element) => h(withoutSvgInternals(el).outerHTML);
  const shallow = (el: Element) => h((el.cloneNode(false) as Element).outerHTML);
  return [
    `shape=${container.children.length}/${grid.children.length}/${left.children.length}/${outside.length}`,
    `offline=${deep(offline)}`,
    `grid=${shallow(grid)}`,
    `left=${shallow(left)}`,
    ...Array.from(left.children).map((el, i) => `${leftName(el, i)}=${deep(el)}`),
    `preview=${deep(right)}`,
    ...rest.map((el) => `${restName(el)}=${deep(el)}`),
    `full=${h(withoutSvgInternals(container).innerHTML)}`,
  ].join(' ');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
  frames.clear();
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  mocks.balance = undefined;
  mocks.read.mockClear();
  mocks.provider.mockReturnValue('pimlico-7702');
  mocks.forwarder.mockReturnValue(null);
  mocks.origin = 'https://test.local';
  mocks.account = { address: undefined, isConnected: false };
  mocks.usageFee = false;
  locale = 'ja';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('R11b: generated payment URL fixtures', () => {
  it.each([
    { name: 'default JPYC', settings: {}, value: '1000', suffix: '&token=jpyc&amount=1000' },
    { name: 'static JPYC', settings: {}, value: null, suffix: '&token=jpyc' },
    { name: 'JPYC on Kaia', settings: { chain: 'kaia' }, value: '300', suffix: '&token=jpyc&chain=kaia&amount=300' },
    // 分配は USDC のガスレスだけ (2026-10-11)。JPYC では保存済みの split を URL に入れない (設定には残す)。
    { name: 'JPYC drops saved split', settings: { gasMode: 'merchant', splits: [{ address: SPLIT, percent: '30' }] }, value: '1000', suffix: '&token=jpyc&gas=merchant&amount=1000' },
    { name: 'USDC Base default', settings: { token: 'usdc', chain: 'base' }, value: '12.5', suffix: '&token=usdc&amount=12.5' },
    { name: 'static USDC Optimism', settings: { token: 'usdc', chain: 'optimism' }, value: null, suffix: '&token=usdc&chain=optimism' },
    { name: 'USDC split and opt-out', settings: { token: 'usdc', chain: 'arbitrum', gasMode: 'merchant', crossChain: false, splits: [{ address: SPLIT, percent: '30' }] }, value: '1.23456789', suffix: `&token=usdc&chain=arbitrum&gas=merchant&amount=1.234567&split=${SPLIT}%3A30&crossChain=false` },
    { name: 'standard ignores saved gas and split', settings: { token: 'usdc', chain: 'base', payMode: 'standard', gasMode: 'merchant', splits: [{ address: SPLIT, percent: '30' }] }, value: '5', suffix: '&token=usdc&amount=5&mode=standard' },
    { name: 'disabled Arc selection falls back to Base', settings: { token: 'usdc', chain: 'arc' }, value: '5', suffix: '&token=usdc&amount=5' },
    { name: 'free overrides saved merchant', settings: { gasMode: 'merchant' }, value: '500', relay: true, suffix: '&token=jpyc&amount=500' },
    { name: 'recover forces merchant', settings: { gasMode: 'customer' }, value: '500', relay: true, recover: true, suffix: '&token=jpyc&gas=merchant&amount=500' },
    { name: 'encoded accounting fields and zero tax', settings: { storeName: '神田 & Coffee', productName: '豆/袋', memo: 'A+B = 1', taxRate: 0, taxCategory: 'tax_free' }, value: '750', suffix: '&token=jpyc&amount=750&store=%E7%A5%9E%E7%94%B0+%26+Coffee&pname=%E8%B1%86%2F%E8%A2%8B&memo=A%2BB+%3D+1&tax=0&taxcat=tax_free' },
    { name: 'invoice number is normalized after the tax fields', settings: { storeName: 'Cafe', invoiceNo: 't-1234-5678-90123', taxRate: 10, taxCategory: 'taxable_10' }, value: '1100', suffix: '&token=jpyc&amount=1100&store=Cafe&tax=10&taxcat=taxable_10&inv=T1234567890123' },
    { name: 'malformed invoice number stays out of the URL', settings: { invoiceNo: 'T123' }, value: '500', suffix: '&token=jpyc&amount=500' },
  ])('$name: exact generated URL bytes', async ({ settings, value, suffix, relay, recover }) => {
    seed(settings as Partial<QrSettings>);
    if (relay) mocks.provider.mockReturnValue('eip3009-relay');
    if (recover) mocks.forwarder.mockReturnValue(FORWARDER);
    renderQr();
    await settle();
    if (value === null) fireEvent.click(screen.getByRole('button', { name: labels().modeStatic }));
    else amount(value);
    openQr();
    expect(displayedUrl()).toBe(BASE_URL + suffix);
  });

  it('turning the cross-chain checkbox off via the UI bakes crossChain=false into the URL', async () => {
    seed({ token: 'usdc', chain: 'arbitrum' });
    renderQr();
    await settle();
    amount('5');
    fireEvent.click(advancedToggle());
    fireEvent.click(screen.getByRole('checkbox'));
    openQr();
    expect(displayedUrl()).toBe(BASE_URL + '&token=usdc&chain=arbitrum&amount=5&crossChain=false');
    closeQr();
    fireEvent.click(advancedToggle());
    fireEvent.click(screen.getByRole('checkbox'));
    openQr();
    expect(displayedUrl()).toBe(BASE_URL + '&token=usdc&chain=arbitrum&amount=5');
  });

  it('receipt number (local state, never persisted) is appended after the saved accounting fields', async () => {
    seed({ memo: 'レジ1' });
    renderQr();
    await settle();
    amount('300');
    fireEvent.change(screen.getByPlaceholderText(labels().receiptNoPlaceholder), {
      target: { value: 'R-001' },
    });
    openQr();
    expect(displayedUrl()).toBe(
      BASE_URL + '&token=jpyc&amount=300&memo=%E3%83%AC%E3%82%B81&rcpt=R-001',
    );
    expect(localStorage.getItem(SETTINGS_KEY)).not.toContain('R-001');
  });

  it('standard mode also issues the exact EIP-681 transfer URI', async () => {
    seed({ token: 'usdc', chain: 'base', payMode: 'standard' });
    renderQr();
    await settle();
    amount('5');
    const dialog = openQr();
    expect(within(dialog).getByText(/^ethereum:/).textContent).toBe(
      'ethereum:0x036CbD53842c5426634e7929541eC2318f3dCF7e@84532/transfer?address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913&uint256=5000000',
    );
  });
});

// 抽出前 main (444c30ce・QrGenerator は 3b205825 / 164f49c2 と同一) で記録した節ごとの
// DOM digest (sha256 先頭 12 桁・<svg> の中身は除外)。shape = 子要素数 (container/grid/左列/grid 外)。
// 意図して DOM を変えたとき (文言・class・構造の変更) の記録し直し方: この describe を
// 実行すると toEqual の diff に実際の `節名=digest` 文字列が出る。diff で変わった節名が
// 変更の意図と一致することを確かめてから、その文字列を下の該当キーへ写す。抽出・分割の
// 差分に合わせて書き換えてはならない (Phase 6 原則 2 — その場合は抽出前の code で記録する)。
// lucide-react / qrcode.react の更新だけで digest が変わるなら除外 (withoutSvgInternals) の漏れ。
// B-R11d: fresh-ja/en の static/modal だけ amount/full を更新。金額欄・エディタが
// hidden で残るため。amount モードの DOM と、それ以外の節の digest は不変。
// B-R11f: usdc/fx-modal の modal/full だけ更新 (期限前から mount する空の FX 通知領域)。
// インボイス登録番号の欄 (店舗名の下) を追加: Step 2 を開いている節の receiver/full だけ更新。
// 2026-10 磨き上げ P1: QR の提示画面をスマホで全画面のシートに (余白と QR の縮み方の class だけ)。modal/full だけ更新。
// 同 P1: USDC の金額の下に参考レート (市場レートの帯の代わり)。USDC で金額欄を出す節の amount/full だけ更新。
// 2026-10 磨き上げ P2: 画面の作りを意図して変えた (①②③ と「高度な設定」→ 会計のカード + お店の設定シート・PC の会計パネル・
// 常に出す下部バー)。節の名前も中身で付け直したので、全シナリオを記録し直した (決済 URL のバイト一致は上の fixture が別に固定)。
// 2026-10 磨き上げ P1: QR の提示画面をスマホで全画面のシートに (余白と QR の縮み方の class だけ)。modal/full だけ更新。
// 同 P1: USDC の金額の下に参考レート (市場レートの帯の代わり)。USDC で金額欄を出す節の amount/full だけ更新。
// 2026-10 磨き上げ P2: 画面の作りを意図して変えた (①②③ と「高度な設定」→ 会計のカード + お店の設定シート・PC の会計パネル・
// 常に出す下部バー)。節の名前も中身で付け直したので、全シナリオを記録し直した (決済 URL のバイト一致は上の fixture が別に固定)。
// 値引き (plans/discount-common.md PR2): 金額ありの節に「＋ 値引きを追加」の 1 行。金額欄を出す節の amount/full だけ更新。
// 2026-10-12: クロスチェーン受取のトグルの説明から「自動変換」をなくし、転送手数料の負担を書いた (文言だけ)。
// トグルを出す節 (usdc/advanced-crosschain・standard/advanced) の sheet/full だけ更新。
// 2026-10-12 トップ磨き: 提示画面のポスターの章ラベル「決済 QR」→「決済QR」(表記だけ)。ja の提示画面を出す節の modal/full だけ更新。
// 2026-11-02 共有部品の a11y: 受取欄 (AddressInput) を 44px・スマホ 16px・placeholder AA に、「設定」(ShopSummaryRow) の押せる範囲を 44px に。
// 「設定」のある amount と、受取欄を出す節の receiver/sheet、full だけ更新 (他の節は不変を確認)。
// 2026-11-02 入力欄の a11y: 決済QR の入力欄 (店名・インボイス番号・ポスターの補足・よく使う金額・値引き・分割・会計の欄・税区分・
// 金額) を 44px・スマホ 16px・placeholder AA に、欄を見出しと結ぶ (label の for/id・会計画面の受取欄は節の見出しを aria-labelledby)。
// 入力欄を含む節と full だけ更新。旧 DOM との差が class と for/id/aria-labelledby・見出しの span→label だけであることを確認。
// 2026-11-03 決済QR の金額欄の淡い例の額 (placeholder 1,000 / 10.00) をやめた (user 裁定)。金額欄を出す節の amount と full だけ更新。
// 旧 DOM との差が金額欄の placeholder 属性と placeholder の色の class だけであることを確認。
// 2026-11-03 レジ・決済QR の押せる範囲を 44px に (値引きの追加/切替/外す・管理番号の見出しと採番・受取欄の Explorer リンク・
// 設定シートの「完了」・全画面 QR の閉じる/コピー/リンクを表示)。旧 DOM との差が class だけであることを確認してから値を写した。
// 2026-11-06 受取欄が空の間だけ「ウォレットをお持ちでない方へ」(/guide/wallet#store-wallet) を出す (user)。受取欄が空の節
// (fresh-*/empty) の receiver と full だけ更新 (入力済み・設定シートの節は不変 = 入力したら消えることも確認)。
// 2026-11-16 着金の注記 (paymentWatchingNote / paymentReceivedNote) の確かめ先を、取引履歴から店舗ウォレットと
// Explorer に (文言だけ)。注記の出る節 (usdc/fx-modal・standard/modal-eip681・watch/*) の modal と full だけ更新。
// messages を前の文に戻すと前の値で通ることを確認してから値を写した (旧 DOM との差は注記の文だけ)。
// 2026-11-18 会計の欄の注記 (QrGenerator.accountingFieldsHint) を「履歴に記録された売上の明細と会計 CSV」に (文言だけ)。
// 会計の欄はどの節にも出るので、全 35 節の accounting と full だけ更新 (ほかの節の digest は不変を確認してから値を写した)。
// 2026-11-30 公開情報の整合性: ガスレス決済の説明 (payModeGaslessDesc) の USDC の部分を「ガス代の負担はお店が選べる」に。
// 設定のシートを開く 10 節の sheet と full だけ更新 (ほかの節と、同じ節のほかの digest は不変を確認してから値を写した)。
// 同日 Codex の指摘: 説明の冒頭 (ja) を「ガス代用のトークンを用意せずに」に。ja の設定のシートを開く 9 節の sheet と full だけ更新。
const DOM_BASELINE: Record<string, string> = {
  'fresh-ja/empty':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=ab22f9ef234c receiver=0997d0084f56 accounting=bfa5137e0d24 preview=1a4e0aab7a49 bar=9491363e27ea full=c20263222921',
  'fresh-ja/receiver-typed':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=820f27bded71 receiver=a6f5968c386e accounting=bfa5137e0d24 preview=3fcd31b86f55 bar=739ef6dfdbb0 full=7e5c79deba6e',
  'fresh-ja/amount':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=93e6d6cc6b1b receiver=a6f5968c386e accounting=bfa5137e0d24 preview=99b871383cb3 bar=6bdf93b197f0 full=71782f2b61c6',
  'fresh-ja/advanced':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=93e6d6cc6b1b receiver=a6f5968c386e accounting=bfa5137e0d24 preview=99b871383cb3 sheet=69873aaabc41 bar=6bdf93b197f0 full=8f6369809995',
  'fresh-ja/static':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=8939c2829318 accounting=bfa5137e0d24 preview=a3758a9929a3 bar=ed7e724d0a8d full=38a2005e324c',
  'fresh-ja/modal':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=8939c2829318 accounting=bfa5137e0d24 left2=f0506b8ca563 preview=a3758a9929a3 modal=23d6d5faa7b0 bar=ed7e724d0a8d full=e5f0038f29a7',
  'fresh-en/empty':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=757bd55e51df receiver=87c1858e2180 accounting=d9b3ab6c3442 preview=e432f1338d73 bar=4b481618cc35 full=c234d40fda19',
  'fresh-en/receiver-typed':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=2081c93cb1fd receiver=e54d98ce5088 accounting=d9b3ab6c3442 preview=ed60ab2dd260 bar=9fa734137b5c full=3f4b203bcd51',
  'fresh-en/amount':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=a90e88fadead receiver=e54d98ce5088 accounting=d9b3ab6c3442 preview=b419161ef24a bar=684cc53ba128 full=a486b0a8ae94',
  'fresh-en/advanced':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=a90e88fadead receiver=e54d98ce5088 accounting=d9b3ab6c3442 preview=b419161ef24a sheet=34f0d548ae8e bar=684cc53ba128 full=39f47a6627ee',
  'fresh-en/static':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=1fcf67174fb9 accounting=d9b3ab6c3442 preview=6e9095c6e7c5 bar=e93e13762e55 full=cdac6a9c132f',
  'fresh-en/modal':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=1fcf67174fb9 accounting=d9b3ab6c3442 left2=3e04971c2b53 preview=6e9095c6e7c5 modal=862dfa3ca82c bar=e93e13762e55 full=95a0f29771de',
  'seeded/collapsed':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=c8d80863ea33 accounting=69bfc02ea7d2 preview=3fcd31b86f55 bar=739ef6dfdbb0 full=7efae473e6b7',
  'seeded/step2-open':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=c8d80863ea33 accounting=69bfc02ea7d2 preview=3fcd31b86f55 sheet=5cbcc9d54fa7 bar=739ef6dfdbb0 full=376131743909',
  'seeded/advanced-split':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=664a3ae6180d accounting=69bfc02ea7d2 preview=99b871383cb3 sheet=5cbcc9d54fa7 bar=6bdf93b197f0 full=13ca36191339',
  'seeded/quick-editor':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=7d4c21132d5d accounting=69bfc02ea7d2 preview=99b871383cb3 bar=6bdf93b197f0 full=4952aa33a4fb',
  'seeded/accounting':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=7d4c21132d5d accounting=9e295c62d502 preview=99b871383cb3 bar=6bdf93b197f0 full=1155cae5efd4',
  'usdc/amount-fiat':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=8e7d2eeed889 accounting=2b61083d20e1 preview=934ceead99e8 bar=7309dd8672ad full=e192a4e7b9c8',
  'usdc/advanced-crosschain':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=8e7d2eeed889 accounting=2b61083d20e1 preview=934ceead99e8 sheet=34f4d42adc3b bar=7309dd8672ad full=334fc349c521',
  'usdc/fx-applied':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=7b612d9bc9a3 accounting=2b61083d20e1 preview=1f554979d6b2 sheet=4ea24f2278de bar=9297eecd7c80 full=5f2c5b370c96',
  'usdc/fx-modal':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=7b612d9bc9a3 accounting=2b61083d20e1 left2=f0506b8ca563 preview=1f554979d6b2 modal=8c397f8b0db7 bar=9297eecd7c80 full=180c47bf0952',
  'usdc/fx-expired':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=cabb121fe3bc accounting=2b61083d20e1 left2=f0506b8ca563 preview=1f554979d6b2 bar=9297eecd7c80 full=9fde58d7f93b',
  'standard/closed':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=b16b41bd7789 accounting=884b0b638d67 preview=4b4a106c5654 bar=75d49299c4ea full=0b3e46ab0eeb',
  'standard/advanced':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=b16b41bd7789 accounting=884b0b638d67 preview=4b4a106c5654 sheet=d6d9bd3a6b23 bar=75d49299c4ea full=49b984e3c39e',
  'standard/modal-eip681':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=b16b41bd7789 accounting=884b0b638d67 left2=f0506b8ca563 preview=4b4a106c5654 modal=74caf4504fed bar=75d49299c4ea full=a5a6037e34b6',
  'recover/closed':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=6441a1cb78e4 accounting=8656ad2b7e72 preview=2cc76e1c1637 bar=26fa70486c48 full=379f05b97d04',
  'recover/advanced':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=6441a1cb78e4 accounting=8656ad2b7e72 preview=2cc76e1c1637 sheet=8371a07dec1e bar=26fa70486c48 full=e1bdb470c007',
  'free/closed':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=9aad4167f65b accounting=b3e4e84c744e preview=2cc76e1c1637 bar=26fa70486c48 full=775a47c9b69a',
  'free/advanced':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=9aad4167f65b accounting=b3e4e84c744e preview=2cc76e1c1637 sheet=4b18e44a496b bar=26fa70486c48 full=e685c16059e6',
  'invalid/invalid':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=ab22f9ef234c receiver=54ee173bcf60 accounting=e0802dec1343 preview=1a4e0aab7a49 bar=9491363e27ea full=f39a0a21159b',
  'generating/generating':
    'shape=2/3/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=93e6d6cc6b1b accounting=204cf9727b36 preview=22857315cdab bar=9e4e78357c1b full=33dfd7672369',
  'usage-fee/mismatch':
    'shape=2/4/2/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=820f27bded71 accounting=513b0e5509c7 preview=3fcd31b86f55 sheet=dfcfcda7691d bar=739ef6dfdbb0 full=44be6fe9b278',
  'watch/watching':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=7f84484f533d accounting=e84eb05202fc left2=f0506b8ca563 preview=21a611c68df2 modal=607ef235d929 bar=7ec07a0f813b full=2766f3b591a3',
  'watch/received':
    'shape=2/4/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=7f84484f533d accounting=e84eb05202fc left2=f0506b8ca563 preview=21a611c68df2 modal=ac7c40496907 bar=7ec07a0f813b full=b337c200a779',
  'watch/closed-with-pwa-hint':
    'shape=2/3/3/0 offline=77d610789dd9 grid=bf14446808c6 left=f91415023c7f amount=7f84484f533d accounting=e84eb05202fc left2=f0506b8ca563 preview=21a611c68df2 bar=7ec07a0f813b full=a57d97c32e48',
};

type Snap = (name: string) => void;

async function freshFlow(snap: Snap) {
  renderQr();
  await settle();
  snap('empty');
  fireEvent.change(receiverInput(), { target: { value: RECEIVER } });
  await settle();
  snap('receiver-typed');
  amount('1000');
  await settle();
  snap('amount');
  fireEvent.click(advancedToggle());
  await settle();
  snap('advanced');
  closeSettings();
  fireEvent.click(screen.getByRole('button', { name: labels().modeStatic }));
  await settle();
  snap('static');
  openQr();
  await settle();
  snap('modal');
}

const SCENARIOS: Record<string, { locale: Locale; run: (snap: Snap) => Promise<void> }> = {
  'fresh-ja': { locale: 'ja', run: freshFlow },
  'fresh-en': { locale: 'en', run: freshFlow },
  seeded: {
    locale: 'ja',
    run: async (snap) => {
      seed({ storeName: ' 神田珈琲 ', posterNote: 'ありがとう', splits: [{ address: SPLIT, percent: '30' }] });
      renderQr();
      await settle();
      snap('collapsed');
      fireEvent.click(step2Toggle());
      await settle();
      snap('step2-open');
      amount('1000');
      fireEvent.click(advancedToggle());
      await settle();
      snap('advanced-split');
      closeSettings();
      fireEvent.click(screen.getByRole('button', { name: labels().quickAmountsEdit }));
      await settle();
      snap('quick-editor');
      detailsOf(labels().accountingFieldsTitle).open = true;
      fireEvent.change(screen.getByPlaceholderText(labels().productNamePlaceholder), { target: { value: '豆' } });
      fireEvent.change(screen.getByPlaceholderText(labels().memoPlaceholder), { target: { value: 'メモ' } });
      fireEvent.change(screen.getByPlaceholderText(labels().receiptNoPlaceholder), { target: { value: 'R-9' } });
      await settle();
      snap('accounting');
    },
  },
  usdc: {
    locale: 'ja',
    run: async (snap) => {
      seed({ token: 'usdc', chain: 'base' });
      renderQr();
      await settle();
      amount('12.5');
      await settle();
      snap('amount-fiat');
      fireEvent.click(advancedToggle());
      await settle();
      snap('advanced-crosschain');
      fireEvent.click(screen.getByRole('button', { name: labels().convertButton.replace('{symbol}', 'JPYC') }));
      await settle();
      snap('fx-applied');
      openQr();
      await settle();
      snap('fx-modal');
      closeQr();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(181_000);
      });
      snap('fx-expired');
    },
  },
  standard: {
    locale: 'ja',
    run: async (snap) => {
      seed({ token: 'usdc', chain: 'base', payMode: 'standard' });
      renderQr();
      await settle();
      amount('5');
      await settle();
      snap('closed');
      fireEvent.click(advancedToggle());
      await settle();
      snap('advanced');
      const dialog = openQr();
      fireEvent.click(within(dialog).getByText(labels().eip681Title));
      await settle();
      snap('modal-eip681');
    },
  },
  recover: {
    locale: 'ja',
    run: async (snap) => {
      mocks.provider.mockReturnValue('eip3009-relay');
      mocks.forwarder.mockReturnValue(FORWARDER);
      seed();
      renderQr();
      await settle();
      amount('500');
      await settle();
      snap('closed');
      fireEvent.click(advancedToggle());
      await settle();
      snap('advanced');
    },
  },
  free: {
    locale: 'ja',
    run: async (snap) => {
      mocks.provider.mockReturnValue('eip3009-relay');
      seed();
      renderQr();
      await settle();
      amount('500');
      await settle();
      snap('closed');
      fireEvent.click(advancedToggle());
      await settle();
      snap('advanced');
    },
  },
  invalid: {
    locale: 'ja',
    run: async (snap) => {
      renderQr();
      await settle();
      fireEvent.change(receiverInput(), { target: { value: '0x1234' } });
      await settle();
      snap('invalid');
    },
  },
  generating: {
    locale: 'ja',
    run: async (snap) => {
      mocks.origin = '';
      seed();
      renderQr();
      await settle();
      amount('1000');
      await settle();
      snap('generating');
    },
  },
  'usage-fee': {
    locale: 'ja',
    run: async (snap) => {
      mocks.usageFee = true;
      mocks.account = { address: CONNECTED, isConnected: true };
      seed();
      renderQr();
      await settle();
      fireEvent.click(step2Toggle());
      await settle();
      snap('mismatch');
    },
  },
  watch: {
    locale: 'ja',
    run: async (snap) => {
      seed();
      const view = renderQr();
      await settle();
      amount('750');
      openQr();
      await settle();
      snap('watching');
      mocks.balance = 10n ** 21n;
      view.rerender(<QrGenerator />);
      mocks.balance += 750n * 10n ** 18n;
      view.rerender(<QrGenerator />);
      await settle();
      snap('received');
      closeQr();
      await settle();
      snap('closed-with-pwa-hint');
    },
  },
};

describe('R11b: section DOM with B-R11d hidden static controls', () => {
  it.each(Object.keys(SCENARIOS))('%s', async (key) => {
    const scenario = SCENARIOS[key];
    locale = scenario.locale;
    const actual: Record<string, string> = {};
    await scenario.run((name) => {
      actual[`${key}/${name}`] = sections();
    });
    const expected = Object.fromEntries(
      Object.keys(actual).map((name) => [name, DOM_BASELINE[name]]),
    );
    expect(actual).toEqual(expected);
  });
});

describe('R11b: no remount when sections become child components', () => {
  it('keeps focus, input nodes and uncontrolled <details> state across parent re-renders', async () => {
    seed({ token: 'usdc', chain: 'base', splits: [{ address: SPLIT, percent: '30' }] });
    renderQr();
    await settle();
    const amountEl = amountInput();
    expect(document.activeElement).toBe(amountEl);
    // よく使う金額の編集欄 (2026-10 P2: 折りたたみから「編集」の切替に) と、明細 (details) を開く。
    fireEvent.click(screen.getByRole('button', { name: labels().quickAmountsEdit }));
    const accountingDetails = detailsOf(labels().accountingFieldsTitle);
    accountingDetails.open = true;
    // お店の設定シートを開く (開くとシートに focus が移るので、店員の入力位置 = 金額欄へ戻して以降の再描画を見る)。
    fireEvent.click(settingsButton());
    await settle();
    amountEl.focus();
    const pageNodes = () => ({
      amountEl: amountInput(),
      quickEdit: screen.getByRole('button', { name: labels().quickAmountsDone, expanded: true }),
      accountingDetails: detailsOf(labels().accountingFieldsTitle),
      quickInput: screen.getAllByPlaceholderText(labels().quickAmountPlaceholder)[0],
      receipt: screen.getByPlaceholderText(labels().receiptNoPlaceholder),
      settings: settingsButton(),
      modeAmount: screen.getByRole('button', { name: labels().modeAmount }),
      modeStatic: screen.getByRole('button', { name: labels().modeStatic }),
    });
    const sheetNodes = () => ({
      storeName: screen.getByPlaceholderText(labels().storeNamePlaceholder),
      posterNote: screen.getByPlaceholderText(labels().posterNotePlaceholder),
      receiver: receiverInput(),
      crossChain: screen.getByRole('checkbox'),
      splitAddress: screen.getByDisplayValue(SPLIT),
    });
    const requery = () => ({ ...pageNodes(), ...sheetNodes() });
    const nodes = requery();
    const rerenders: [string, () => void][] = [
      ['amount', () => amount('12')],
      ['quick amount apply', () => fireEvent.click(screen.getByRole('button', { name: '20 USDC' }))],
      ['quick amount edit', () => fireEvent.change(nodes.quickInput, { target: { value: '7' } })],
      ['store name', () => fireEvent.change(nodes.storeName, { target: { value: 'A' } })],
      ['poster note', () => fireEvent.change(nodes.posterNote, { target: { value: 'B' } })],
      ['receipt', () => fireEvent.change(nodes.receipt, { target: { value: 'R' } })],
      ['cross-chain', () => fireEvent.click(nodes.crossChain)],
      ['split percent', () => fireEvent.change(screen.getByDisplayValue('30'), { target: { value: '40' } })],
      ['chain', () => fireEvent.click(screen.getByRole('button', { name: /Arbitrum/ }))],
      ['pay mode', () => fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${labels().payModeGaslessTitle}`) }))],
    ];
    for (const [what, action] of rerenders) {
      action();
      await settle();
      expect({ what, same: requery() }).toEqual({ what, same: nodes });
      for (const [key, node] of Object.entries(nodes)) {
        expect({ what, key, connected: node.isConnected }).toEqual({ what, key, connected: true });
      }
      expect({
        what,
        quick: nodes.quickEdit.getAttribute('aria-expanded'),
        accounting: accountingDetails.open,
      }).toEqual({ what, quick: 'true', accounting: true });
      expect({ what, focused: document.activeElement === amountEl }).toEqual({ what, focused: true });
    }
    const page = pageNodes();
    // モーダルは dialog に focus を移す (既存挙動)。QR の画面は設定シートを閉じてから開く
    // (閉じたシートの中身は unmount)。閉じた後も会計画面の節の node と開閉状態は同じ。
    openQr();
    await settle();
    expect(document.activeElement).toBe(qrDialog());
    closeQr();
    await settle();
    expect(pageNodes()).toEqual(page);
    expect([nodes.quickEdit.getAttribute('aria-expanded'), accountingDetails.open]).toEqual(['true', true]);
    // B-R11d S1: 据え置き中も金額欄とエディタを保持。ユーザーが金額指定へ
    // 戻した時だけ同じ入力 node に focus し、よく使う金額の編集欄も保持する。
    // モード切替ボタン自体は金額の節ごと作り直されない (同じ node のまま)。
    fireEvent.click(screen.getByRole('button', { name: labels().modeStatic }));
    await settle();
    expect(amountEl).toBeInTheDocument();
    expect(amountEl).not.toBeVisible();
    expect(nodes.quickInput).toBeInTheDocument();
    expect(nodes.quickInput).not.toBeVisible();
    expect(screen.getByRole('button', { name: labels().modeStatic })).toBe(nodes.modeStatic);
    expect(screen.getByRole('button', { name: labels().modeAmount })).toBe(nodes.modeAmount);
    const focusAmount = amountEl.focus.bind(amountEl);
    const focusSpy = vi.spyOn(amountEl, 'focus').mockImplementation(() => {
      // jsdom は hidden な入力にも focus できるので、実ブラウザで必要な表示順も検証する。
      expect(amountEl).toBeVisible();
      focusAmount();
    });
    nodes.modeAmount.focus();
    fireEvent.click(nodes.modeAmount);
    await settle();
    expect(screen.getByRole('button', { name: labels().modeAmount })).toBe(nodes.modeAmount);
    expect(screen.getByRole('button', { name: labels().modeStatic })).toBe(nodes.modeStatic);
    expect(amountInput()).toBe(amountEl);
    expect(amountEl).toBeVisible();
    expect(amountEl).toHaveValue('20');
    expect(focusSpy).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(amountEl);
    expect(screen.getAllByPlaceholderText(labels().quickAmountPlaceholder)[0]).toBe(nodes.quickInput);
    expect(nodes.quickInput).toBeVisible();
    expect(nodes.quickInput).toHaveValue('7');
    expect(detailsOf(labels().accountingFieldsTitle)).toBe(accountingDetails);
    expect(accountingDetails.open).toBe(true);
    expect(settingsButton()).toBe(nodes.settings);
    focusSpy.mockClear();
    nodes.modeAmount.focus();
    fireEvent.click(nodes.modeAmount);
    expect(focusSpy).not.toHaveBeenCalled(); // 同じモードの再選択では focus を移さない。
    expect(document.activeElement).toBe(nodes.modeAmount);
  });

  it('keeps the quick-amount editor open across modal and mode changes; the settings sheet closes before the QR opens', async () => {
    seed();
    renderQr();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: labels().quickAmountsEdit }));
    fireEvent.click(settingsButton());
    expect(screen.getByRole('dialog', { name: labels().shopSettings.title })).toBeInTheDocument();
    amount('1000');
    openQr();
    expect(screen.queryByRole('dialog', { name: labels().shopSettings.title })).toBeNull();
    closeQr();
    fireEvent.click(screen.getByRole('button', { name: labels().modeStatic }));
    fireEvent.click(screen.getByRole('button', { name: labels().modeAmount }));
    await settle();
    expect(
      screen.getByRole('button', { name: labels().quickAmountsDone, expanded: true }),
    ).toBeInTheDocument();
  });
});

describe('B-R11d: retained amount in static mode', () => {
  it('omits a previously typed amount and EIP-681 in static mode, restoring both when switched back', async () => {
    seed({ token: 'usdc', chain: 'base', payMode: 'standard' });
    renderQr();
    await settle();
    amount('12.5');
    const input = amountInput();
    const amountDialog = openQr();
    const amountUrl = BASE_URL + '&token=usdc&amount=12.5&mode=standard';
    expect(displayedUrl()).toBe(amountUrl);
    const eip681 = within(amountDialog).getByText(/^ethereum:/).textContent;
    expect(within(amountDialog).getByText(labels().eip681Title)).toBeInTheDocument();
    closeQr();

    fireEvent.click(screen.getByRole('button', { name: labels().modeStatic }));
    expect(input).toHaveValue('12.5');
    expect(input).not.toBeVisible();
    const staticDialog = openQr();
    expect(displayedUrl()).toBe(BASE_URL + '&token=usdc&mode=standard');
    expect(within(staticDialog).queryByText(labels().eip681Title)).toBeNull();
    expect(within(staticDialog).queryByText(/^ethereum:/)).toBeNull();
    closeQr();

    fireEvent.click(screen.getByRole('button', { name: labels().modeAmount }));
    expect(amountInput()).toBe(input);
    const restoredDialog = openQr();
    expect(displayedUrl()).toBe(amountUrl);
    expect(within(restoredDialog).getByText(labels().eip681Title)).toBeInTheDocument();
    expect(within(restoredDialog).getByText(/^ethereum:/).textContent).toBe(eip681);
  });
});

describe('B-R11d: mobile bar repaint effect', () => {
  it('repaints on mount, readiness and amount/mode/symbol changes, cancelling stale frames on unmount', async () => {
    const view = renderQr();
    await settle();
    // 2026-10 P2: バーは最初から出ている (押せない間は未入力の理由を出す)。出た時点で WebKit の再描画を促す。
    const bar = mobileBar()!;
    expect(bar).not.toBeNull();
    flushFrames();
    expect(bar.style.transform).toBe('');
    amount('1000');
    await settle();
    expect(bar.style.transform).toBe('translateZ(0)');
    flushFrames();
    fireEvent.change(receiverInput(), { target: { value: RECEIVER } });
    await settle();
    // 金額が先・受取先が後でも、押せるようになった時点で再描画を促す (同じバーのまま)。
    expect(mobileBar()).toBe(bar);
    expect(bar.style.transform).toBe('translateZ(0)');
    expect(frames.size).toBe(1);
    flushFrames();
    expect(bar.style.transform).toBe('');
    fireEvent.click(settingsButton());
    fireEvent.change(screen.getByPlaceholderText(labels().storeNamePlaceholder), { target: { value: '店' } });
    await settle();
    expect(bar.style.transform).toBe('');
    expect(frames.size).toBe(0); // URL の変更だけでは再描画しない。
    amount('1200');
    expect(bar.style.transform).toBe('translateZ(0)');
    amount('1300');
    // 前の frame は cleanup で cancel され、保留は常に 1 つ。
    expect(frames.size).toBe(1);
    flushFrames();
    expect(bar.getAttribute('style')).toBe('');
    fireEvent.click(screen.getByRole('button', { name: labels().modeStatic }));
    expect(bar.style.transform).toBe('translateZ(0)');
    flushFrames();
    fireEvent.click(screen.getByRole('button', { name: labels().modeAmount }));
    flushFrames();
    fireEvent.click(screen.getByRole('button', { name: 'USDC' }));
    await settle();
    closeSettings();
    expect(mobileBar()).toBe(bar);
    expect(bar.style.transform).toBe('translateZ(0)');
    flushFrames();
    expect(bar.style.transform).toBe('');
    amount('1400');
    expect(frames.size).toBe(1);
    // 受取先を消しても、バーは出したまま (押せなくなる) で再描画を促す。受取先を決めてシートを閉じた後は、
    // 受取先の欄はシートの中だけ (会計画面の欄は役目を終えて消える)。
    fireEvent.click(settingsButton());
    fireEvent.change(receiverInput(), { target: { value: '' } });
    expect(mobileBar()).toBe(bar);
    expect(frames.size).toBe(1);
    view.unmount();
    expect(frames.size).toBe(0);
  });
});

describe('B-R11d: modal focus survives parent updates', () => {
  it('keeps focus during balance polling and background input, and still focuses on reopen and closes with Escape', async () => {
    seed();
    const view = renderQr();
    await settle();
    amount('750');
    const dialog = openQr();
    expect(dialog).toHaveFocus();
    const close = within(dialog).getByRole('button', { name: labels().qrModalClose });
    close.focus();
    mocks.balance = 10n ** 21n;
    view.rerender(<QrGenerator />);
    expect(close).toHaveFocus();
    mocks.balance += 750n * 10n ** 18n;
    view.rerender(<QrGenerator />);
    expect(within(dialog).getByRole('status').textContent).toContain('残高が増えました');
    expect(close).toHaveFocus();
    const input = amountInput();
    input.focus();
    amount('950');
    expect(input).toHaveFocus();
    expect(displayedUrl()).toBe(BASE_URL + '&token=jpyc&amount=950');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(openQr()).toHaveFocus();
    closeQr();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the modal action focused while the FX countdown re-renders the generator', async () => {
    seed();
    renderQr();
    await settle();
    amount('1000');
    fireEvent.click(screen.getByRole('button', { name: labels().convertButton.replace('{symbol}', 'USDC') }));
    const dialog = openQr();
    const close = within(dialog).getByRole('button', { name: labels().qrModalClose });
    close.focus();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByText(/残り 2:59/)).toBeInTheDocument();
    expect(close).toHaveFocus();
  });
});

describe('B-R11f: FX expiry in the open modal', () => {
  it.each(['ja', 'en'] as const)('%s: propagates expiry without reopening or replacing the QR', async (lang) => {
    locale = lang;
    seed();
    renderQr();
    await settle();
    amount('1000');
    fireEvent.click(screen.getByRole('button', { name: labels().convertButton.replace('{symbol}', 'USDC') }));
    const dialog = openQr();
    const status = within(dialog).getAllByRole('status').find((node) => !node.textContent)!;
    const qr = dialog.querySelector('svg[width="340"]')!;
    const url = displayedUrl();
    const close = within(dialog).getByRole('button', { name: labels().qrModalClose });
    close.focus();
    expect(status).toBeEmptyDOMElement();
    expect(within(dialog).getByRole('button', { name: labels().qrCopy })).toBeEnabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });
    expect(status).toBeEmptyDOMElement(); // Existing expiry is strictly after exp.
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(within(dialog).getByText(labels().qrModalConvertExpired)).toBe(status);
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog.querySelector('svg[width="340"]')).toBe(qr);
    expect(qr.parentElement).toHaveClass('opacity-40');
    expect(displayedUrl()).toBe(url);
    expect(close).toHaveFocus();
    expect(close).toBeEnabled();
    for (const name of [labels().qrCopy, labels().printPoster, labels().downloadSvg, labels().downloadPng]) {
      expect(within(dialog).getByRole('button', { name })).toBeDisabled();
    }
    closeQr();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves a regular QR unchanged after the FX expiry interval', async () => {
    seed();
    renderQr();
    await settle();
    amount('1000');
    const dialog = openQr();
    const before = dialog.outerHTML;
    await act(async () => { await vi.advanceTimersByTimeAsync(181_000); });
    expect(dialog.outerHTML).toBe(before);
    expect(within(dialog).queryByText(labels().qrModalConvertExpired)).toBeNull();
    for (const button of within(dialog).getAllByRole('button')) {
      expect(button).toBeEnabled();
    }
  });
});

describe('R11b: modal reopen, FX expiry, downloads and print', () => {
  it('reopens the modal with copy state, refreshes last-QR storage only when open, and renews the balance scope', async () => {
    seed({ storeName: ' 神田珈琲 ' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const view = renderQr();
    await settle();
    vi.setSystemTime(NOW);
    amount('750');
    expect(localStorage.getItem(LAST_QR_KEY)).toBeNull();
    const firstDialog = openQr();
    expect(localStorage.getItem(LAST_QR_KEY)).toBe(JSON.stringify({
      payUrl: BASE_URL + '&token=jpyc&amount=750&store=%E7%A5%9E%E7%94%B0%E7%8F%88%E7%90%B2',
      amountLabel: '750 JPYC', tokenChainLabel: 'JPYC · Polygon Amoy', storeName: '神田珈琲', ts: NOW,
    }));
    const firstScope = mocks.read.mock.lastCall![0].scopeKey;
    mocks.balance = 10n ** 21n;
    view.rerender(<QrGenerator />);
    mocks.balance += 750n * 10n ** 18n;
    view.rerender(<QrGenerator />);
    expect(within(firstDialog).getByRole('status').textContent).toContain('残高が増えました');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: labels().qrCopy })); });
    expect(writeText).toHaveBeenCalledWith(displayedUrl());
    closeQr();
    expect(firstDialog).not.toBeInTheDocument();
    expect(mocks.read.mock.lastCall![0].query.enabled).toBe(false);
    const saved = localStorage.getItem(LAST_QR_KEY);
    vi.setSystemTime(NOW + 1000);
    amount('900');
    expect(localStorage.getItem(LAST_QR_KEY)).toBe(saved);
    mocks.balance = undefined;
    const reopened = openQr();
    expect(reopened).not.toBe(firstDialog);
    expect(screen.getByRole('button', { name: labels().qrCopied })).toBeInTheDocument();
    expect(displayedUrl()).toBe(BASE_URL + '&token=jpyc&amount=900&store=%E7%A5%9E%E7%94%B0%E7%8F%88%E7%90%B2');
    expect(JSON.parse(localStorage.getItem(LAST_QR_KEY)!)).toMatchObject({ amountLabel: '900 JPYC', ts: NOW + 1000 });
    expect(mocks.read.mock.lastCall![0].scopeKey).not.toBe(firstScope);
    expect(mocks.read.mock.lastCall![0].query.enabled).toBe(true);
    expect(within(reopened).getByRole('status')).toHaveTextContent(labels().paymentWatching);
    // 開いている間に URL が変わると (金額欄は背面に残る) 前回 QR も追従して保存し直す。
    vi.setSystemTime(NOW + 2000);
    amount('950');
    expect(JSON.parse(localStorage.getItem(LAST_QR_KEY)!)).toMatchObject({ amountLabel: '950 JPYC', ts: NOW + 2000 });
  });

  it('keeps the original FX expiry through accordion and Step 2 child remounts, and recalculates only on request', async () => {
    seed();
    renderQr();
    await settle();
    amount('1000');
    fireEvent.click(screen.getByRole('button', { name: labels().convertButton.replace('{symbol}', 'USDC') }));
    const fxUrl = BASE_URL + '&token=usdc&chain=polygon&amount=6.666667&exp=1790208180&refAmt=1000&fxRate=150';
    openQr();
    expect(displayedUrl()).toBe(fxUrl);
    closeQr();
    fireEvent.click(advancedToggle());
    fireEvent.click(step2Toggle());
    await act(async () => { await vi.advanceTimersByTimeAsync(179_000); });
    expect(screen.getByText(/残り 0:01/)).toBeInTheDocument();
    fireEvent.click(advancedToggle());
    fireEvent.click(step2Toggle());
    openQr();
    expect(displayedUrl()).toBe(fxUrl);
    closeQr();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByText(/残り 0:00/)).toBeInTheDocument();
    expect(screen.queryByText(/再計算してください/)).toBeNull(); // Expiry is strictly after exp.
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByText(/再計算してください/)).toBeInTheDocument();
    openQr();
    expect(displayedUrl()).toBe(fxUrl); // Existing advisory expiry does not suppress the generator's QR.
    closeQr();
    fireEvent.click(screen.getByRole('button', { name: labels().convertRecalc }));
    expect(screen.getByText(/残り 3:00/)).toBeInTheDocument();
    openQr();
    expect(displayedUrl()).toBe(BASE_URL + '&token=usdc&chain=polygon&amount=6.666667&exp=1790208361&refAmt=1000&fxRate=150');
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY)!).token).toBe('jpyc');
  });

  it('downloads the current main QR ref after reopen (not an icon or EIP-681 SVG) and prints the current poster', async () => {
    seed({ payMode: 'standard', storeName: '神田珈琲', productName: '豆/袋' });
    renderQr();
    await settle();
    amount('750');
    const firstDialog = openQr();
    const firstSvg = firstDialog.querySelector('svg[width="340"]')!;
    closeQr();
    amount('900');
    const dialog = openQr();
    fireEvent.click(screen.getByText(/互換 QR \(EIP-681\)/));
    const svg = dialog.querySelector('svg[width="340"]')!;
    expect(firstSvg).not.toBeInTheDocument();
    expect(svg).not.toBe(firstSvg);
    const onScreen = new XMLSerializer().serializeToString(svg);
    expect(onScreen).not.toBe(new XMLSerializer().serializeToString(firstSvg));
    // JPYC の通常決済の金額ありの QR は、画面の QR だけが会計ごとの印 (bk) つき (hooks/useQrBillKey.ts)。保存・印刷は、
    // 同じ <svg> を印のない URL で描き直したもの (components/QrPreviewModal.tsx)。その形を、印刷の前の描き直しで採る。
    act(() => { window.dispatchEvent(new Event('beforeprint')); });
    const markup = new XMLSerializer().serializeToString(svg);
    act(() => { window.dispatchEvent(new Event('afterprint')); });
    expect(markup).not.toBe(onScreen);
    expect(new XMLSerializer().serializeToString(svg)).toBe(onScreen);
    const blobs: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => { blobs.push(blob); return 'blob:r11b'; });
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    });
    const downloads: { href: string; filename: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ href: this.href, filename: this.download });
    });
    fireEvent.click(screen.getByRole('button', { name: labels().downloadSvg }));
    expect(blobs).toHaveLength(1);
    expect(blobs[0].type).toBe('image/svg+xml;charset=utf-8');
    const blobText = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsText(blobs[0]);
    });
    expect(blobText).toBe(markup);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:r11b');
    const fillRect = vi.fn();
    const drawImage = vi.fn();
    const ctx = { fillStyle: '', fillRect, drawImage };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,pinned');
    const imageSources: string[] = [];
    class TestImage {
      width = 340;
      onload: (() => void) | null = null;
      set src(value: string) { imageSources.push(value); this.onload?.(); }
    }
    vi.stubGlobal('Image', TestImage);
    fireEvent.click(screen.getByRole('button', { name: labels().downloadPng }));
    expect(imageSources).toEqual([`data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`]);
    expect(ctx.fillStyle).toBe('#ffffff');
    expect(fillRect).toHaveBeenCalledWith(0, 0, 340, 340);
    expect(drawImage).toHaveBeenCalledWith(expect.any(TestImage), 0, 0);
    expect(downloads).toEqual([
      { href: 'blob:r11b', filename: '神田珈琲-豆-袋-jpyc-polygon-900.svg' },
      { href: 'data:image/png;base64,pinned', filename: '神田珈琲-豆-袋-jpyc-polygon-900.png' },
    ]);
    const print = vi.spyOn(window, 'print').mockImplementation(() => {
      expect(dialog).toHaveClass('print:static', 'print:bg-white', 'print:p-0');
      const poster = svg.closest('section')!;
      expect(poster).toHaveClass('print:fixed', 'print:inset-0', 'print:min-h-screen', 'print:p-10');
      expect(poster).toHaveTextContent('神田珈琲');
      expect(poster).toHaveTextContent('900 JPYC');
      expect(poster.querySelectorAll('ol > li')).toHaveLength(3);
      expect(poster.querySelector('img[alt="OpenPay"]')).toBeInTheDocument();
      // 入力欄・下部バー・会計パネルは印刷に出さない (print:hidden の祖先に居る)。
      for (const el of [amountInput(), mobileBar()!, screen.getAllByRole('button', { name: labels().showQr })[0]]) {
        expect(el.closest('.print\\:hidden')).not.toBeNull();
      }
    });
    fireEvent.click(screen.getByRole('button', { name: labels().printPoster }));
    expect(print).toHaveBeenCalledOnce();
  });

  it('names downloads with the file-safe fallback and the open-amount segment', async () => {
    seed({ token: 'usdc', chain: 'optimism', storeName: ' / ', productName: '  ' });
    renderQr();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: labels().modeStatic }));
    openQr();
    const downloads: string[] = [];
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:r11b';
      static revokeObjectURL = () => undefined;
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    });
    fireEvent.click(screen.getByRole('button', { name: labels().downloadSvg }));
    expect(downloads).toEqual(['openpay-usdc-optimism-open.svg']);
  });
});
