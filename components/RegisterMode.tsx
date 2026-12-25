'use client';

// 簡易レジモード (複数商品カート MVP): 商品プリセット選択 or 手入力で商品をカートに追加し、
// 行ごとに数量/単価/税率/メモを編集、小計/税額/合計を即時計算して、明細付き /checkout の QR を
// 生成する。決済画面 (/checkout) で内訳がレシート風に表示され、CheckoutForm が履歴に売上明細
// (lineItems) + per-item 税/管理番号を保存する。
//
// レイアウトは POS レジ風: デスクトップ/タブレットは左右2カラム (左=操作スクロール / 右=会計
// サマリ sticky)、モバイルは1カラム + 画面下部固定の会計バー (合計 + QR ボタン)。
//
// - 受取先/token/chain/gas/mode は QR タブと同じ useQrSettings を共有 (住所再入力不要)。
// - 同一カートは単一通貨 (最初の商品で通貨確定・異通貨プリセットは警告)。チェーンは既存ロジック維持。
// - 本格 POS ではなくイベント販売・少量販売向け。値引/在庫/カテゴリ/レシート印刷/日報は対象外。
//   税額は税込金額からの内税の目安 (記帳補助)。最終的な会計処理は会計ソフト・税理士側で確認。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'next-intl';
import { useQuery } from '@tanstack/react-query';
import { formatUnits, getAddress, type Address } from 'viem';
import { Pencil, Plus, QrCode as QrCodeIcon, Star } from 'lucide-react';
import { AccountingSection } from './AccountingSection';
import { ShopSettingsSection, ShopSettingsSheet } from './ShopSettingsSheet';
import { ShopSummaryRow } from './ShopSummaryRow';
import { ChainChooser } from './ChainChooser';
import { QrReceiptPosterFields, QrReceiverFields, QrStoreNameField } from './qr/QrReceiverSection';
import { QrSettingsSection } from './qr/QrSettingsSection';
import { RegisterCartLine } from './register/RegisterCartLine';
import { MobileOrderBridge, useMobileOrderBridgeDismissed } from './register/MobileOrderBridge';
import { QrPreviewModal } from './QrPreviewModal';
import { StoreGasWalletPanel } from './StoreGasWalletPanel';
import { StoreDeviceRegisterStatus } from './StoreDeviceRegisterStatus';
import { useStoreDeviceMode } from './StoreDeviceProvider';
import { qrBillNotices, useQrBillKey } from '@/hooks/useQrBillKey';
import { useMerchantQrTracking } from '@/hooks/useMerchantQrTracking';
import { merchantPay } from '@/lib/merchantTrack';
import {
  STORE_DEVICE_MIN_AMOUNT_WEI,
  formatStoreDeviceAmount,
  storeDeviceChainConfig,
  storeDeviceChainNames,
} from '@/lib/storeDevicePayment';
import { storePaysActive, storePaysRequested } from '@/lib/storePaysMode';
import { saveStoreDeviceSaleSnapshot } from '@/lib/storeDeviceSaleSnapshot';
import { ExternalImage } from './ExternalImage';
import { ProductPresetManager } from './ProductPresetManager';
import { switchTokenKeepingPrefs, useQrSettings, withChain } from '@/hooks/useQrSettings';
import { useReceiverAutofill, type ReceiverSource } from '@/hooks/useReceiverAutofill';
import { useResolveAddress } from '@/hooks/useResolveAddress';
import { useProductPresets, type ProductPreset } from '@/hooks/useProductPresets';
import { useImageBusyKeys } from '@/hooks/useImageUpload';
import { presetsToMenu } from '@/hooks/useMobileOrderDraft';
import { useShopLive } from '@/hooks/useShopLive';
import { useSiweSession } from '@/hooks/useSiweSession';
import { randomId } from '@/lib/id';
import { useOrigin } from '@/hooks/useOrigin';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { pickEffectiveAddress, shortAddress } from '@/lib/format';
import { isLikelyName } from '@/lib/nameDetection';
import { resolveJpycGaslessProvider } from '@/lib/jpycGaslessProvider';
import { jpycForwarderFor } from '@/lib/relay/forwarderConfig';
import { chainForSlug, JPYC_CHAINS, USDC_CHAINS } from '@/lib/chains';
import { env } from '@/lib/env';
import { safeHttpUrl } from '@/lib/mobileOrder';
import { composeLineName, effectiveUnitPrice, type OptionChoice } from '@/lib/menuOptions';
import { OptionSelectModal } from './OptionSelectModal';
import { DiscountField } from './DiscountField';
import { DEFAULT_CHAIN_FOR_SYMBOL, deploymentForSlug } from '@/lib/tokens';
import {
  buildCheckoutUrl,
  calcCheckoutTotal,
  CHECKOUT_MAX_ITEMS,
  DECIMAL_PATTERN,
  exceedsTokenPrecision,
  parseSplitDrafts,
  type CheckoutItem,
} from '@/lib/url';
import { groupAmountDigits } from '@/lib/amount';
import { lineItemsTax, taxDisplayDecimals, type TaxCategory } from '@/lib/tax';
import { buildCheckoutLineItems } from '@/lib/checkoutLineItems';
import { useDiscountInput } from '@/hooks/useDiscountInput';
import { categoryColorClasses } from '@/lib/categoryColor';
import type { ShopLiveState } from '@/lib/shopLive';
import { fetchMyHandles, myHandlesQueryKey } from '@/lib/handleMine';
import { NotReadyHint, firstInputUnder, jumpToField } from './NotReadyHint';

type CartLine = {
  id: string;
  name: string;
  unitPrice: string;
  quantity: number;
  taxRate: number | null;
  taxCategory: TaxCategory | null;
  memo: string;
  presetId?: string;
};

type RegisterModeProps = {
  /** モバイル注文タブへ移る (page が渡す・モバイル注文が使えるときだけ)。レジの商品がそのままメニューになる。 */
  onStartMobileOrder?: () => void;
};

type RegisterShopLive = {
  state: ShopLiveState;
  toggleSoldOut: (itemId: string, value: boolean) => void;
  isPending: boolean;
};

/**
 * オプションの選択から作る行 (表示名・単価) と、その選択をまとめる先の行の探し方。行を足す所 (addOptionLine) と、
 * 行が上限のときに「足せるか」を決める所 (オプションのモーダルのボタン) が、同じ 1 つの判定を使う。
 */
function optionLineFor(p: ProductPreset, choices: OptionChoice[]) {
  const name = composeLineName(p.name, choices);
  const unitPrice = effectiveUnitPrice(p.unitPrice, choices);
  // 行の単価が、いま足す選択の単価と同じ額か。行の単価は手で書き換えられる文字列なので、表記の揺れ
  // (「700」と「700.0」) を effectiveUnitPrice の正規化 (同じ額は同じ文字列) で揃えてから比べる。数字でない
  // 入力の途中 (空・「7.」) は、どの額とも同じにしない (effectiveUnitPrice は数字でないものを 0 と読むため)。
  const samePrice = (linePrice: string) =>
    DECIMAL_PATTERN.test(linePrice) && effectiveUnitPrice(linePrice, []) === unitPrice;
  return {
    name,
    unitPrice,
    // まとめる先 = 同じ商品・同じ表示名・同じ単価の行 (無ければ undefined)。表示名は選択肢の label をつないだもの
    // なので、別のグループの同じ label (「肉増し: あり +200」と「トッピング: あり +150」) は、表示名が同じで単価が
    // 違うことがある。単価を比べないと、後の選択が先の行の単価で数えられて合計がずれる。足す選択の名前・額と
    // 違う行にはまとめない (行の名前や単価を書き換えた結果が、足す名前・額と同じなら、まとまる)。
    // 単価の違う選択を別の行に持つので、その分だけ行の上限 (CHECKOUT_MAX_ITEMS) に早く届く。分かれた行を後から
    // 同じ額に書き換えても、行は 1 つに戻らない (行を空けるには、行を消す)。
    mergeTarget: (lines: CartLine[]) =>
      lines.find((l) => l.presetId === p.id && l.name === name && samePrice(l.unitPrice)),
  };
}

/**
 * オプションの無い品を足し込む先の行 = 同じ商品の行 (無ければ undefined・名前や単価を書き換えた行にも足し込む)。
 * 行を足す所 (addFromPreset) と、行が上限のときに商品のタイルを押せるかを決める所が、同じ 1 つの判定を使う。
 */
function presetMergeTarget(p: ProductPreset, lines: CartLine[]) {
  return lines.find((l) => l.presetId === p.id);
}

export function RegisterMode(props: RegisterModeProps) {
  // flag OFF では SIWE / handle / live の query を一切起動せず、従来のレジ依存境界を保つ。
  return env.enableShopLive ? (
    <RegisterModeWithShopLive {...props} />
  ) : (
    <RegisterModeContent {...props} />
  );
}

function RegisterModeWithShopLive(props: RegisterModeProps) {
  const { isSignedIn, sessionAddress } = useSiweSession();
  const mine = useQuery({
    // 取得と返り値の形は lib/handleMine.ts に 1 つ (他の画面・トップと同じ cache を共有する)。
    queryKey: myHandlesQueryKey(sessionAddress),
    enabled: env.enableHandles && env.enableShopLive && isSignedIn,
    queryFn: fetchMyHandles,
  });
  const liveHandle = mine.data?.handles.find((h) => h.storefront)?.handle ?? '';
  const { live, patch, patchPending } = useShopLive(liveHandle);

  // handle/live の障害をレジ本来の会計・商品選択 UI へ波及させないため、取得成功時だけ付加 UI を渡す。
  const shopLive: RegisterShopLive | undefined =
    isSignedIn && mine.isSuccess && liveHandle && live.isSuccess && !patch.isError
      ? {
          state: live.data,
          toggleSoldOut: (itemId, value) =>
            patch.mutate({ op: 'soldOut', itemId, value }),
          isPending: patchPending,
        }
      : undefined;

  return <RegisterModeContent {...props} shopLive={shopLive} />;
}

function RegisterModeContent({
  shopLive,
  onStartMobileOrder,
}: RegisterModeProps & { shopLive?: RegisterShopLive }) {
  const t = useTranslations('RegisterMode');
  const tQr = useTranslations('QrGenerator');
  const [cart, setCart] = useState<CartLine[]>([]);
  // レジの QR も即時表示せず「QRコードを表示する」→ 全画面モーダルで提示。
  const [qrModalOpen, setQrModalOpen] = useState(false);
  // お店負担の QR (受け渡しを作った時点の会計で組み立てたもの・null = 出していない)。
  const [storeQr, setStoreQr] = useState<{ id: string; url: string } | null>(null);
  // 会計の途中 (カートに商品がある・QR を見せている) は、別のタブで変えた通貨・受取先を取り込まない。カートの単価は
  // 通貨を持たない数字なので、取り込むと同じ数字のまま別の通貨の QR になり、「1 カート 1 通貨」の守り
  // (addFromPreset) も素通りする。会計が終わったら取り込む (hooks/useLocalStorageSettings)。
  const { settings, setSettings, hydrated } = useQrSettings({
    holdImport: cart.length > 0 || qrModalOpen || storeQr !== null,
  });
  // 商品の画像をアップロード中の欄 (商品の編集のシート)。1 つでもあれば、別のタブの商品の取り込みを保留する (届いた画像の入れ先の
  // 行が見えないまま入れ替わらないように・終わったら 1 度取り込む)。会計の値 (金額・カート・QR) には関わらない。
  const presetImages = useImageBusyKeys();
  const presetStore = useProductPresets({ holdImport: presetImages.busy });
  const origin = useOrigin();
  const { copied, copy } = useCopyToClipboard();

  const [receiptNo, setReceiptNo] = useState('');
  const [resolvedReceiver, setResolvedReceiver] = useState<Address | null>(null);
  // 「お店の設定」シート・商品の編集シート・開いているカートの行 (2026-10 磨き上げ P3)。
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [productsOpen, setProductsOpen] = useState(false);
  const [openLineId, setOpenLineId] = useState<string | null>(null);
  const [currencyWarning, setCurrencyWarning] = useState(false);
  // オプション付き preset をタップしたとき表示する選択モーダル (flag 裏)。
  const [optionModalPreset, setOptionModalPreset] = useState<ProductPreset | null>(null);
  const qrRef = useRef<HTMLDivElement>(null);
  const totalBarRef = useRef<HTMLDivElement>(null);

  // お店の端末で送る (flag 裏・端末ごとの切替・plans/store-gas-wallet.md P2b-2・§19)。状態は作成ページの両タブの外
  // (StoreDeviceProvider) に 1 つ (タブを切り替えても送信と「次の QR を出せない間」が続く)。flag OFF・切替 OFF では
  // 通信も effect も起こさず、QR・URL・ボタンの動きは今のまま。
  const {
    setOn: setStoreDeviceOn,
    gasAddress,
    setGasAddress,
    chainIds: sdChainIds,
    blocked: sdBlocked,
    enabled: sdEnabled,
    device,
  } = useStoreDeviceMode();
  // 「通常の QR を出す」を店員が選んだ (お店の端末で送るの QR を作れない・読み取れないとき)。
  const [forceNormalQr, setForceNormalQr] = useState(false);
  // 決済モードの 3 つ目「お店がガス代を肩代わりして送る」(決済QRタブで選び、レジは引き継ぐ・§19)。
  // 選んでいる (requested) と、いまの通貨・チェーンで使える (active) を分ける (通貨が暗黙に切り替わっても設定は消さない)。
  const storeRequested = storePaysRequested(settings);
  const storeCfgActive = storePaysActive(settings);
  useEffect(() => {
    // 設定を読み込む前の既定値 (OFF) で、送っている支払いの「次の QR を出せない間」や「もう一度送る」を消さない。
    // 選んでいるか (requested) で知らせる。いまの通貨・チェーンで使えるかは会計ごとに止める (理由 'token') ので、レジの
    // 商品で USDC に暗黙に切り替わっても送る設定は OFF にしない (送れなかった支払いの「もう一度送る」を黙って消さない)。
    if (hydrated) setStoreDeviceOn(storeRequested);
  }, [hydrated, storeRequested, setStoreDeviceOn]);

  const effectiveReceiver = pickEffectiveAddress(settings.receiver, resolvedReceiver);
  const setReceiver = useCallback(
    (value: string, source: ReceiverSource) =>
      setSettings((s) => ({ ...s, receiver: value, receiverSource: source })),
    [setSettings],
  );
  // 受取先は決済QRタブと共有 (useQrSettings)。autofill は接続ウォレットからの受取先自動補完と、
  // 受取先の欄の「接続中のウォレットを使う」に使う。
  const autofill = useReceiverAutofill({
    receiver: settings.receiver,
    receiverSource: settings.receiverSource,
    effectiveReceiver,
    hydrated,
    setReceiver,
  });

  // レジは受取先を読み取り表示するため AddressInput を介さない。ENS/.base.eth の
  // 名前解決は AddressInput と同じ hook で自前に行い resolvedReceiver を満たす
  // (これが無いと名前建ての受取先で effectiveReceiver が null のままになり QR が出ない)。
  const receiverName = isLikelyName(settings.receiver.trim())
    ? settings.receiver.trim()
    : '';
  const resolveQuery = useResolveAddress(receiverName);
  useEffect(() => {
    // 再解決に失敗しても react-query は前回の解決結果 (data) を残す。名前の向き先が変わったあとに
    // 失敗した場合の古いアドレスを着金先にしない (AddressInput と同じ扱い・第 7 回レビュー G1)。
    setResolvedReceiver(
      receiverName && !resolveQuery.error && resolveQuery.data ? resolveQuery.data.address : null,
    );
  }, [receiverName, resolveQuery.data, resolveQuery.error]);
  // 受取先の欄 (AddressInput) も名前を解決して知らせてくるが、レジは上の useResolveAddress を正本にする
  // (同じ hook で同じ値・二重に state を持たない)。
  const ignoreResolved = useCallback(() => {}, []);

  // 受取先が未設定のときは会計画面に受取先の欄を出す。読み込み後に未設定だったら出し、入力し終えても消さない
  // (打っている途中で欄が消えない・次に開いたときは保存済みなので出ない)。
  const [receiverInline, setReceiverInline] = useState(false);
  useEffect(() => {
    if (hydrated && !effectiveReceiver && !receiverName) setReceiverInline(true);
  }, [hydrated, effectiveReceiver, receiverName]);
  // 支払い方法の区切りは自動分配を出さないので、空の分配で渡す (レジの明細 QR は分配しない)。
  const noSplits = useMemo(() => parseSplitDrafts([], null), []);

  const deployment = deploymentForSlug(settings.token, settings.chain);
  // この会計のチェーンでお店負担に使う値 (JPYC・forwarder・手数料受取口・使えないチェーンなら null)。
  const sdConfig = storeDeviceChainConfig(deployment.chainId);
  const symbol = deployment.displaySymbol;
  // 決済QRタブから継承する設定に stale な gasMode が残っていても、経路ごとに正規化する:
  //   JPYC free (relay・無徴収): 負担者の概念が無いため gas=customer 相当 (決済側 useRelay
  //     && !useRecover と同条件)。
  //   JPYC recover (forwarder 設定済): 確定モデルで店舗が手数料を吸収する固定 (gas=merchant)。
  //     CheckoutForm 側も recover では URL の gas を無視して merchant に倒すが、URL とポリシー
  //     表示も merchant に揃えて齟齬を無くす。
  const isFreeGasless =
    settings.payMode === 'gasless' &&
    resolveJpycGaslessProvider(deployment, deployment.chainId) ===
      'eip3009-relay' &&
    jpycForwarderFor(deployment.chainId) === null;
  const isJpycRecover =
    settings.payMode === 'gasless' &&
    settings.token === 'jpyc' &&
    resolveJpycGaslessProvider(deployment, deployment.chainId) ===
      'eip3009-relay' &&
    jpycForwarderFor(deployment.chainId) !== null;
  // 通常の QR に OpenPay 利用料 (店舗負担・回収) が掛かるか = 支払い側が回収の経路 (PaymentForm の useRecover) を通るか。
  // forwarder があっても EIP-3009 relay が無効・標準なら回収しないので、「利用料がかかります」と言わない。
  const normalQrHasFee = isJpycRecover;
  // URL・ポリシー表示の実効 gasMode (free=customer / JPYC recover=merchant / 他=店主選択)。
  const effectiveGasMode = isFreeGasless
    ? 'customer'
    : isJpycRecover
      ? 'merchant'
      : settings.gasMode;
  const taxDec = taxDisplayDecimals(settings.token);

  // レジ表示設定 (Phase 1・flag 裏)。flag OFF では従来どおり = 画像常時表示・絞り込みなし。
  const showImages = !env.enableShopLive || settings.showPresetImages !== false;
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const presetCategories = useMemo(() => {
    const out: string[] = [];
    for (const p of presetStore.enabledPresets) {
      const c = p.category?.trim();
      if (c && !out.includes(c)) out.push(c);
    }
    return out;
  }, [presetStore.enabledPresets]);
  // 絞り込み中のカテゴリーが (編集で) 消えたら「すべて」に戻す (空グリッドで取り残さない)。
  // flag OFF では絞り込み UI を出さないので常に null (= 全件表示)。
  const effectiveCatFilter =
    env.enableShopLive && catFilter && presetCategories.includes(catFilter)
      ? catFilter
      : null;
  const visiblePresets = effectiveCatFilter
    ? presetStore.enabledPresets.filter(
        (p) => (p.category?.trim() ?? '') === effectiveCatFilter,
      )
    : presetStore.enabledPresets;
  // モバイル注文のメニューになる商品があるか (メニューを作る presetsToMenu そのもので数える = 条件を二重に持たない)。
  const hasMenuItem = useMemo(() => presetsToMenu(presetStore.presets).length > 0, [presetStore.presets]);
  // モバイル注文への橋 (使えて・メニューにできる商品があり・閉じていないときだけ)。PC とスマホで置き場所が違うので
  // 閉じた状態はここで 1 つ持つ。
  const [bridgeDismissed, dismissBridge] = useMobileOrderBridgeDismissed();
  const startMobileOrder =
    env.enableMobileOrder && hasMenuItem && !bridgeDismissed ? onStartMobileOrder : undefined;
  const soldOut = useMemo(
    () => new Set(shopLive?.state.soldOut ?? []),
    [shopLive?.state.soldOut],
  );

  // カートと通貨の違う品か (同一カート単一通貨)。押すと通貨の案内を出して、行は足さない。
  const currencyClash = (p: ProductPreset) => cart.length > 0 && p.token !== settings.token;
  // 押しても行が入らず、何も出ない場合 = 行が上限で、足し込む先の行 (target) が無い。このときは押せなくする
  // (商品のタイル・オプションのモーダルのボタン)。押せるままだと、入っていないことに気づけない。
  // 通貨の違う品は止めない (押すと通貨の案内が出る)。
  const noRoomFor = (p: ProductPreset, target: CartLine | undefined) =>
    cart.length >= CHECKOUT_MAX_ITEMS && !currencyClash(p) && target === undefined;

  function addFromPreset(p: ProductPreset) {
    // 異通貨プリセットはカート非空時に警告 (同一カート単一通貨)。空なら通貨を切替。
    if (currencyClash(p)) {
      setCurrencyWarning(true);
      return;
    }
    setCurrencyWarning(false);
    if (cart.length === 0 && p.token !== settings.token) {
      setSettings((s) => switchTokenKeepingPrefs(s, p.token));
    }
    setCart((c) => {
      const existing = presetMergeTarget(p, c);
      if (existing) {
        // 同じプリセットの再追加は数量 +1 (レジとして自然)。
        return c.map((l) =>
          l.id === existing.id ? { ...l, quantity: Math.min(999, l.quantity + 1) } : l,
        );
      }
      // 最後の守り。行が上限で、足し込む先の無い品は、タイルを押せなくしてある (noRoomFor)。
      if (c.length >= CHECKOUT_MAX_ITEMS) return c;
      return [
        ...c,
        {
          id: randomId(),
          name: p.name,
          unitPrice: p.unitPrice,
          quantity: 1,
          taxRate: p.taxRate,
          taxCategory: p.taxCategory,
          memo: p.memo ?? '',
          presetId: p.id,
        },
      ];
    });
  }

  const hasPresetOptions = (p: ProductPreset) =>
    env.enableMenuOptions && (p.options?.length ?? 0) > 0;

  // オプション付き preset: モーダルで選択 → 実効単価 + サフィックス名の行を足す (同じ商品・同じ表示名・同じ単価の
  // 行があれば数量 +1・行は通常どおり編集可)。通貨ガードは addFromPreset と同じ。
  function addOptionLine(p: ProductPreset, choices: OptionChoice[]) {
    setOptionModalPreset(null);
    if (currencyClash(p)) {
      setCurrencyWarning(true);
      return;
    }
    setCurrencyWarning(false);
    if (cart.length === 0 && p.token !== settings.token) {
      setSettings((s) => switchTokenKeepingPrefs(s, p.token));
    }
    const { name, unitPrice, mergeTarget } = optionLineFor(p, choices);
    setCart((c) => {
      // まとめる先の行 (optionLineFor) があれば qty+1 (10 行上限の浪費防止)。無ければ新しい行。
      const existing = mergeTarget(c);
      if (existing) {
        return c.map((l) =>
          l.id === existing.id ? { ...l, quantity: Math.min(999, l.quantity + 1) } : l,
        );
      }
      // 最後の守り。行が上限で、まとめる先の無い選択は、モーダルのボタンを押せなくしてある (noRoomFor・下の canAdd)。
      if (c.length >= CHECKOUT_MAX_ITEMS) return c;
      return [
        ...c,
        {
          id: randomId(),
          name,
          unitPrice,
          quantity: 1,
          taxRate: p.taxRate,
          taxCategory: p.taxCategory,
          memo: p.memo ?? '',
          presetId: p.id,
        },
      ];
    });
  }

  function addEmptyLine() {
    setCurrencyWarning(false);
    if (cart.length >= CHECKOUT_MAX_ITEMS) return;
    // 自由入力の行は名前と単価を入れてもらうので、開いた状態で足す。
    const id = randomId();
    setOpenLineId(id);
    setCart((c) =>
      c.length >= CHECKOUT_MAX_ITEMS
        ? c
        : [
            ...c,
            {
              id,
              name: '',
              unitPrice: '',
              quantity: 1,
              taxRate: null,
              taxCategory: null,
              memo: '',
            },
          ],
    );
  }

  function updateLine(id: string, patch: Partial<CartLine>) {
    setCart((c) => c.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  }
  function removeLine(id: string) {
    setCart((c) => c.filter((l) => l.id !== id));
  }
  function setQty(id: string, qty: number) {
    updateLine(id, { quantity: Math.max(1, Math.min(999, qty)) });
  }

  // プリセット → カート投入数の合計 (POS タイルのバッジ用)。オプション付きで複数行に
  // 分かれても presetId 単位で合算し、そのプリセットが「今いくつ入っているか」を1目で示す。
  const presetQty = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of cart) {
      if (l.presetId) m.set(l.presetId, (m.get(l.presetId) ?? 0) + l.quantity);
    }
    return m;
  }, [cart]);

  // 各行を検証・金額/税額を算出。
  const lines = cart.map((l) => {
    const priceValid =
      DECIMAL_PATTERN.test(l.unitPrice) &&
      Number(l.unitPrice) > 0 &&
      !exceedsTokenPrecision(l.unitPrice, deployment.decimals);
    const valid = l.name.trim().length > 0 && priceValid && l.quantity >= 1;
    const amountWei = valid
      ? calcCheckoutTotal(
          [{ name: l.name, qty: l.quantity, price: l.unitPrice }],
          deployment.decimals,
        )
      : 0n;
    const amountHuman = formatUnits(amountWei, deployment.decimals);
    return { l, valid, amountHuman };
  });

  // 右サマリ用: 確定 (valid) 行のみの読み取りリスト。
  const summaryLines = lines.filter((x) => x.valid);

  const validItems: CheckoutItem[] = lines
    .filter((x) => x.valid)
    .map(({ l }) => ({
      name: l.name.trim(),
      qty: l.quantity,
      price: l.unitPrice,
      taxRate: l.taxRate ?? undefined,
      taxCategory: l.taxCategory ?? undefined,
      memo: l.memo.trim() || undefined,
    }));

  // 小計 (値引き前) と値引き。値引きは入力があるときだけ確かめる (率は円未満切り捨て)。
  const subtotalWei = calcCheckoutTotal(validItems, deployment.decimals);
  // 値引き (任意・1 会計に 1 つ・plans/discount-common.md)。入力と計算は共通の hook (決済QR と同じ)。
  const discount = useDiscountInput(subtotalWei, deployment.decimals, taxDec);
  const { wei: discountWei, invalid: discountInvalid, param: discountParam, reset: resetDiscount } = discount;
  // お支払い合計 = 小計 − 値引き (QR・お店の端末で送る受け渡しの額・最低額の判定はこの額)。
  const totalWei = subtotalWei - (discountWei ?? 0n);
  const totalHuman = formatUnits(totalWei, deployment.decimals);
  const subtotalHuman = formatUnits(subtotalWei, deployment.decimals);
  // うち税額: 値引きを税率ごと → 明細へ按分した後の、税率ごとの合計から税率ごとに 1 回丸める
  // (控え・インボイス・履歴・CSV と同じ関数・lib/tax.ts の lineItemsTax)。
  const totalTax = lineItemsTax(
    buildCheckoutLineItems({
      items: validItems,
      ...(discountParam ? { discount: discountParam } : {}),
      token: settings.token,
      decimals: deployment.decimals,
    }),
    deployment.decimals,
    taxDec,
  ).totalTax;
  // 会計が空になったら (次のお客様) 値引きと管理番号を外す。管理番号は手で入れたものも「採番」のものも同じ扱い。
  // 外さないと、カートが空の間は欄が消え、次の品で欄は閉じたまま出直すので、店員に見えないまま次の会計の URL
  // (rcpt) に前の番号が乗る。採番の連番 (presetStore.nextReceiptNo) は進めも戻しもしない。
  useEffect(() => {
    if (cart.length > 0) return;
    resetDiscount();
    setReceiptNo('');
  }, [cart.length, resetDiscount]);

  // WebKit (モバイル Safari・SNS アプリ内ブラウザ) では position:sticky な下部会計バーの
  // 子テキストを JS で書き換えても合成レイヤーが再ラスタライズされず、合計が古いまま残る
  // ことがある (スクロール等の別トリガーで初めて反映 = ユーザ報告「モバイルだけ合計反映が
  // 遅い」)。合計が変わるたび transform を 1 フレームだけ入れてレイヤーの再描画を強制する。
  useEffect(() => {
    const el = totalBarRef.current;
    if (!el) return;
    el.style.transform = 'translateZ(0)';
    const id = requestAnimationFrame(() => {
      if (el) el.style.transform = '';
    });
    return () => cancelAnimationFrame(id);
  }, [totalHuman, totalTax]);

  const checkoutUrl =
    hydrated && effectiveReceiver && origin && validItems.length > 0 && !discountInvalid
      ? buildCheckoutUrl(origin, {
          to: effectiveReceiver,
          token: settings.token,
          chain: settings.chain,
          gas: effectiveGasMode,
          mode: settings.payMode,
          items: validItems,
          receiptNo: receiptNo || undefined,
          // 店名とインボイス登録番号 (QR タブの共通設定)。顧客の控えに出す表示専用の値で、
          // 金額・受取先・手数料には関与しない (形式外の番号は buildCheckoutUrl が出さない)。
          storeName: settings.storeName.trim() || undefined,
          invoiceNo: settings.invoiceNo || undefined,
          ...(discountParam ? { discount: discountParam } : {}),
        })
      : '';

  // この会計でお店の端末で送るを使えるか (JPYC・対象チェーン・受取先・最低 1 JPYC)。使えないときは理由を出し、
  // 通常の QR を出す (黙って切り替えない)。
  const sdSaleBlocked:
    | 'token'
    | 'receiver'
    | 'min_amount'
    | 'no_wallet'
    | 'no_locks'
    | 'config'
    | null = !storeRequested
    ? null
    : !storeCfgActive
      ? 'token'
      : sdBlocked !== null
        ? sdBlocked
        : gasAddress === null
          ? 'no_wallet'
          : effectiveReceiver &&
              [sdConfig?.forwarder, sdConfig?.feeReceiver].some(
                (a) => a && a.toLowerCase() === effectiveReceiver.toLowerCase(),
              )
            ? 'receiver'
            : validItems.length > 0 && totalWei < STORE_DEVICE_MIN_AMOUNT_WEI
              ? 'min_amount'
              : null;
  const storeDeviceForSale = sdEnabled && sdSaleBlocked === null;
  // お店負担を選んでいて使えるはずだが、まだ準備中 (ガス用ウォレットの確認待ち等) → QR は出さない
  // (黙って通常の QR を出さない)。
  const storeDeviceNotReady = storeRequested && sdSaleBlocked === null && !storeDeviceForSale;
  // お店の端末で送るの QR に載せる会計 (receiptNo 等は通常と同じ・feeKind は付けない = parse が fail-closed で弾くため)。
  // 受け渡しの id は作った後に足す。
  const storeCheckout =
    storeDeviceForSale && checkoutUrl && effectiveReceiver
      ? {
          to: effectiveReceiver,
          token: settings.token,
          chain: settings.chain,
          gas: effectiveGasMode,
          mode: settings.payMode,
          items: validItems,
          receiptNo: receiptNo || undefined,
          storeName: settings.storeName.trim() || undefined,
          invoiceNo: settings.invoiceNo || undefined,
          ...(discountParam ? { discount: discountParam } : {}),
          submit: 'store' as const,
        }
      : null;
  // QR を出す判断の時点と、受け渡しを作り終えた時点で会計・設定が同じか (作っている間にカートや設定を変えたら、
  // その QR は出さずに受け渡しを締め切る = 請求額の違う QR・黙って通常の QR にしない)。
  const storeOpenKey = JSON.stringify([
    storeRequested,
    storeDeviceForSale,
    totalWei.toString(),
    storeCheckout,
    checkoutUrl,
  ]);
  const storeOpenKeyRef = useRef(storeOpenKey);
  useEffect(() => {
    storeOpenKeyRef.current = storeOpenKey;
  }, [storeOpenKey]);
  // QR を閉じたら進める (出し直しの途中で閉じたとき、遅れて返った受け渡しで QR を開き直さない)。
  const storeOpenAttemptRef = useRef(0);
  // 表示中のお店負担の QR は、受け渡しを作った時点の会計で組み立てた写しから出す (後から変わっても混ぜない)。
  const storeQrActive = storeQr !== null && !forceNormalQr;
  const qrValue = storeQrActive ? storeQr.url : checkoutUrl;
  // 会計ごとの印 (bill key) を、画面に表示中の通常の QR にだけ載せる: JPYC の回収 (forwarder のあるチェーンのガスレス) と
  // JPYC の通常決済 (mode=standard・forwarder の有無を問わない)。お店負担の QR・USDC・forwarder の無いチェーンのガスレスには
  // 載せない。URL の表示とコピーは checkoutUrl のまま (hooks/useQrBillKey.ts)。入金は、お店の端末がチェーンで確かめて取引履歴に
  // 書き、書いたら表示中のこの会計の QR の画面に出す (billConfirmed)。通常決済の QR の bill key は、払う側 (/checkout) が
  // transfer の calldata の後ろに付ける印の元になる (hooks/useStdBillMark.ts。送金の宛先・額は変わらない)。
  const isJpycStandard = settings.payMode === 'standard' && settings.token === 'jpyc';
  const { screenUrl: screenQrValue, confirmed: billConfirmed } = useQrBillKey({
    kind: 'checkout',
    url: isJpycRecover || isJpycStandard ? checkoutUrl : '',
    shown: qrModalOpen && !storeQrActive,
  });
  const sdState = device.state;
  // 店舗側の計測: QR の画面が出た・出ている QR で入金を確かめた (読むだけで表示と決済を変えない・hooks/useMerchantQrTracking.ts)。
  // レジには受取先の残高の見張りが無いので、入金は会計の印で確認したときだけ。
  useMerchantQrTracking({
    surface: 'register',
    visible: qrModalOpen && !!checkoutUrl,
    pay: merchantPay(settings.token, settings.chain),
    rail: storeQrActive ? 'store' : settings.payMode,
    paidSignal: billConfirmed !== null ? 'bill' : null,
  });
  // お店の端末で送る状態の表示 (使える / 使えない理由 / 送っている・結果待ち)。
  const sdStatusShown = storeDeviceForSale || sdSaleBlocked !== null || (sdState.phase !== 'idle' && !qrModalOpen);
  // QR を薄くする: この QR の受け渡しが署名を待っている (受付時間が十分残る) とき以外 (署名を受け取った後・受付時間の
  // 終わり・出し直しの途中 = 次のお客様に読ませない)。
  const storeQrDimmed =
    storeQrActive &&
    !(sdState.phase === 'waiting' && !sdState.stale && sdState.session.id === storeQr.id);

  /** 受け渡しを作り、作った時点の会計で QR を組み立てて出す。作る間に会計・設定が変わった・閉じたら出さずに締め切る。 */
  async function openStoreQr(): Promise<boolean> {
    if (!effectiveReceiver || !storeCheckout) return false;
    const key = storeOpenKeyRef.current;
    const attempt = storeOpenAttemptRef.current;
    const checkout = storeCheckout;
    // チェーンは QR の写し (storeCheckout) と同じもの (この会計のチェーン)。
    const s = await device.start(getAddress(effectiveReceiver), totalWei, deployment.chainId);
    // 作れなかった (理由は状態に出る)・前の会計の署名の送信を優先した → QR は開かない。
    if (!s) return false;
    if (storeOpenKeyRef.current !== key || storeOpenAttemptRef.current !== attempt) {
      device.stop();
      return false;
    }
    // QR に載せる会計を写す (入金を確かめたときの、お店の取引履歴の行の明細の元・失敗しても QR は出す)。
    saveStoreDeviceSaleSnapshot(s.id, checkout);
    setStoreQr({ id: s.id, url: buildCheckoutUrl(origin, { ...checkout, handoffId: s.id }) });
    setQrModalOpen(true);
    return true;
  }

  async function openQr() {
    // 受け取った署名を送っている・結果を待っている間は次の QR を出さない (二重払いにしない)。
    if (device.busy || storeDeviceNotReady) return;
    setForceNormalQr(false);
    if (storeDeviceForSale && effectiveReceiver) {
      await openStoreQr();
      return;
    }
    if (env.enableStoreGasWallet) {
      // 通常の QR: 前の受け渡し (切替を OFF にする前のものも) を締め切ってから出す。署名が入っていたら
      // 端末が送るので、通常の QR は出さない。受け渡しが無ければ通信せずにすぐ出す。締め切りを待つ間に
      // 会計・設定が変わったら出さない (押し直してもらう)。
      const key = storeOpenKeyRef.current;
      if (!(await device.releaseForNormal()) || storeOpenKeyRef.current !== key) return;
      setStoreQr(null);
    }
    setQrModalOpen(true);
  }

  function closeQr() {
    storeOpenAttemptRef.current += 1;
    setQrModalOpen(false);
    setForceNormalQr(false);
    if (storeQr) {
      // 署名を待っていたセッションは締め切る (署名が入っていれば送る・結果は会計ボタンの下に出る)。
      device.stop();
      setStoreQr(null);
    }
  }
  // 出している間に QR を出せなくなった (受取先の名前の再解決の失敗 = 着金先を確かめられない等・checkoutUrl が空) とき
  // は、画面から消えるだけにせず「閉じる」と同じ終了処理を通す (モーダルの状態・お店負担の QR の写し・受け渡しの締め切り)。
  // 残したままだと、お店の設定で受取先を直した瞬間に前の受取先宛の受け渡しの QR が勝手に出直る (Codex 再レビュー P1・
  // 決済QR と同じ経路)。閉じると qrModalOpen が false になるので、同じ失敗で 2 回は走らない。
  useEffect(() => {
    if (!qrModalOpen || checkoutUrl) return;
    closeQr();
    // closeQr は描画ごとに作り直すが、中身は state の setter・ref・device だけを使う。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qrModalOpen, checkoutUrl]);

  async function showNormalQr() {
    // 会計が QR を出せる状態でない (値引きを直している途中など) なら出さない。開いておくと、直した瞬間に
    // 途中の額の QR が勝手に開いて入力の focus を奪う。
    if (!checkoutUrl) return;
    // 署名を待っていた受け渡しを締め切ってから。署名が入っていたら端末が送る (通常の QR は出さない)。
    const attempt = storeOpenAttemptRef.current;
    const key = storeOpenKeyRef.current;
    // 締め切りを待つ間に閉じた・会計や設定を変えた → 開かない (押し直してもらう)。
    if (
      !(await device.releaseForNormal()) ||
      storeOpenAttemptRef.current !== attempt ||
      storeOpenKeyRef.current !== key
    ) {
      return;
    }
    setStoreQr(null);
    setForceNormalQr(true);
    setQrModalOpen(true);
  }

  async function reissueStoreQr() {
    // 出し直す間は前の (薄くした) QR のまま。出せなければ閉じる (通常の QR に変えない)。閉じた後 (会計ボタンの下)
    // から出し直したときも、新しい QR を見せる (QR の無い「署名待ち」を残さない)。
    if (!(await openStoreQr())) {
      setStoreQr(null);
      setQrModalOpen(false);
    }
  }

  const storeDeviceStatus = (
    <StoreDeviceRegisterStatus
      state={sdState}
      formatAmount={formatStoreDeviceAmount}
      onCheckNow={() => void device.checkNow()}
      onRetry={device.retry}
      onReissue={() => void reissueStoreQr()}
      onShowNormal={checkoutUrl ? () => void showNormalQr() : undefined}
      // JPYC の通常の QR は回収 (OpenPay 利用料・店舗負担)。USDC の通常の QR には OpenPay の利用料がかからない。
      // 通常の QR に利用料 (店舗負担) が掛かるのは JPYC の回収経路 (forwarder あり) のときだけ (開示と同じ条件)。
      normalQrFeeNote={normalQrHasFee ? t('storeDevice.normalQrFeeNote') : undefined}
      onDismiss={device.dismiss}
    />
  );

  // 押せない理由 (未入力の項目)。商品 → 受取先の順に 1 つだけ。
  // 受取先が無いのが初めての店の本当の壁なので、受取先を先に出す (2026-10 磨き上げ P5・Fable 監査)。
  const notReadyKey = checkoutUrl
    ? null
    : !effectiveReceiver && !receiverName
      ? 'receiver'
      : validItems.length === 0
        ? 'items'
        : discountInvalid
          ? 'discount'
          : null;
  const notReady = notReadyKey ? t(`notReady.${notReadyKey}`) : null;
  // 下部バーは幅が狭いので短い言い方 (「受取先が未設定」・会計画面の要約と同じ言葉)。
  const notReadyShort = notReadyKey ? t(`notReadyShort.${notReadyKey}`) : null;
  // 会計バーの理由を押したら直す欄へ (受取先の欄・商品・値引きの欄・components/NotReadyHint.tsx)。
  // 受取先の欄は読み込みの後に出るので、出るまでは押せる案内にしない (押しても動かない案内を出さない)。
  // 商品が 0 件でも、入れかけの行 (自由入力の名前か単価が空) があれば、その行を開いて空の欄へ (商品の一覧ではない)。
  const unfinishedLine = notReadyKey === 'items' ? lines.find((x) => !x.valid)?.l : undefined;
  const jumpToNotReady =
    !notReadyKey || (notReadyKey === 'receiver' && !receiverInline)
      ? undefined
      : notReadyKey === 'items' && unfinishedLine
        ? () => {
            // 開いた行の欄へクリックの中で focus する (iPhone のキーボード) ので、開くのを先に描く。
            flushSync(() => setOpenLineId(unfinishedLine.id));
            const field = unfinishedLine.name.trim() ? 'price' : 'name';
            jumpToField(document.getElementById(`cart-line-${unfinishedLine.id}-${field}`));
          }
        : () =>
            jumpToField(
              notReadyKey === 'discount'
                ? discount.inputRef.current
                : notReadyKey === 'receiver'
                  ? firstInputUnder('register-receiver-inline-heading')
                  : document.getElementById('register-products-heading'),
            );
  const lineCount = cart.reduce((n, l) => n + l.quantity, 0);
  const qrDisabled = !checkoutUrl || device.busy || storeDeviceNotReady;
  const qrLabel = sdSaleBlocked ? t('storeDevice.showNormalQr') : t('showQr');

  return (
    <div className="space-y-4">
      {/* 2026-10 磨き上げ P3: 決済QR と同じ骨格 (左 = 操作 / 右 = 注文パネル / スマホ = 下部の会計バー)。
          受取先・チェーン・支払い方法は「お店の設定」シート (決済QR タブと同じ部品・同じ設定を共有)。 */}
      {/* PC: 注文パネルは 2 行にまたがり、1 行目は商品の高さに合わせる (ガス用ウォレットが商品のすぐ下に来る)。 */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(320px,380px)] lg:grid-rows-[auto_1fr] lg:items-start lg:gap-6">
        {/* ── LEFT: 商品 ── */}
        <div className="min-w-0 space-y-4">
          <section
            aria-labelledby="register-products-heading"
            className="rounded-2xl bg-white shadow-card ring-1 ring-slate-200/70"
          >
            <div className="border-b border-slate-100 px-5 py-4">
              <ShopSummaryRow
                storeName={settings.storeName}
                receiver={effectiveReceiver}
                token={settings.token}
                tokenLabel={symbol}
                chainSlug={settings.chain}
                chainName={chainForSlug(settings.chain).name}
                payLabel={
                  storeRequested
                    ? tQr('storeDevice.posterBadge')
                    : settings.payMode === 'gasless'
                      ? tQr('posterPayModeGasless')
                      : tQr('shopSummary.payStandard')
                }
                payTone={storeRequested || settings.payMode === 'gasless' ? 'gasless' : 'standard'}
                onOpenSettings={() => setSettingsOpen(true)}
                labels={{
                  settings: tQr('shopSettings.open'),
                  noStoreName: tQr('shopSummary.noStoreName'),
                  noReceiver: tQr('shopSummary.noReceiver'),
                }}
              />
            </div>
            <div className="px-5 pb-5 pt-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 id="register-products-heading" tabIndex={-1} className="text-sm font-semibold text-slate-700">
                  {t('presetsLabel')}
                </h2>
                {/* 文字だけのボタンは after: で押せる範囲を上下に広げ (高さ 44px)、見た目は変えない。 */}
                <button
                  type="button"
                  onClick={() => setProductsOpen(true)}
                  className="relative inline-flex items-center gap-1 py-0.5 text-xs font-semibold text-brand after:absolute after:-inset-x-2 after:-inset-y-3 after:content-[''] hover:underline"
                >
                  <Pencil className="h-3.5 w-3.5" aria-hidden />
                  {t('presetManagerTitle')}
                </button>
              </div>
              {/* カテゴリー絞り込み (flag 裏・カテゴリーを 1 つ以上付けた店舗のみ表示)。 */}
              {env.enableShopLive && presetCategories.length > 0 && (
                <div className="mb-3 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setCatFilter(null)}
                    aria-pressed={effectiveCatFilter === null}
                    className={`inline-flex min-h-11 items-center rounded-full border px-3.5 text-sm font-medium transition ${
                      effectiveCatFilter === null
                        ? 'border-brand bg-brand text-white'
                        : 'border-slate-300 text-slate-600 hover:border-brand'
                    }`}
                  >
                    {t('filterAll')}
                  </button>
                  {presetCategories.map((c) => {
                    const colors = categoryColorClasses(c);
                    return (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setCatFilter(c)}
                        aria-pressed={effectiveCatFilter === c}
                        className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium transition ${
                          effectiveCatFilter === c
                            ? 'border-brand bg-brand text-white'
                            : 'border-slate-300 text-slate-600 hover:border-brand'
                        }`}
                      >
                        <span
                          className={`h-2 w-2 rounded-full ${colors.dot}`}
                          aria-hidden
                        />
                        {c}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {visiblePresets.map((p) => {
                  // 商品画像 (https のみ・任意)。管理で入れた image をプリセットのカードにもサムネ表示する
                  // (モバイルオーダーのメニュー画像と同じ image を共有)。https 以外は描画しない (二重防御)。
                  // 読込失敗は onError で隠し、名前+価格のテキスト表示へフォールバック (グリッドを壊さない)。
                  const presetImg = safeHttpUrl(p.image);
                  const category = p.category?.trim() ?? '';
                  const categoryColors = category ? categoryColorClasses(category) : null;
                  const isSoldOut = soldOut.has(p.id);
                  // このプリセットが今カートにいくつ入っているか (0 = 未投入)。
                  const qty = presetQty.get(p.id) ?? 0;
                  const inCart = qty > 0;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => (hasPresetOptions(p) ? setOptionModalPreset(p) : addFromPreset(p))}
                      // 行が上限で、この品の行も無いときは押せない (押しても入らない)。この品の行があれば押せて数量 +1。
                      // 通貨の違う品は別で、上限でも押せる (押すと通貨の案内が出る・行は入らない)。
                      // オプションつきの品は選ぶ画面を開く (足せるかは選択で変わるので、その画面のボタンが決める)。
                      disabled={!hasPresetOptions(p) && noRoomFor(p, presetMergeTarget(p, cart))}
                      className={`relative flex min-h-[76px] flex-col justify-center rounded-xl border bg-white px-3 py-3 text-left transition hover:border-brand active:scale-[0.98] active:bg-brand/5 disabled:cursor-not-allowed disabled:opacity-50 ${categoryColors ? `border-l-4 ${categoryColors.border}` : ''} ${
                        inCart
                          ? 'border-brand ring-2 ring-brand/15'
                          : 'border-slate-200'
                      }`}
                    >
                      {/* カート投入数バッジ (POS の要・右上)。タップごとに +1 され、何個入れたかを一目で。 */}
                      {inCart && (
                        <span
                          className="absolute -right-1.5 -top-1.5 z-10 inline-flex h-6 min-w-[1.5rem] items-center justify-center rounded-full bg-brand px-1.5 text-xs font-bold tabular-nums text-white shadow-[0_2px_8px_-2px_rgba(37,99,235,0.6)]"
                          aria-hidden
                        >
                          {qty}
                        </span>
                      )}
                      {env.enableShopLive && p.recommended && (
                        <span
                          className="absolute left-1.5 top-1.5 z-10 inline-flex items-center rounded-full bg-amber-100 px-1 py-0.5"
                          title={t('recommendedBadge')}
                        >
                          <Star className="h-3 w-3 fill-amber-400 text-amber-400" aria-hidden />
                          <span className="sr-only">{t('recommendedBadge')}</span>
                        </span>
                      )}
                      {isSoldOut && (
                        <span className="mb-1 inline-flex w-fit rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                          {t('soldOutBadge')}
                        </span>
                      )}
                      {showImages && presetImg && (
                        <ExternalImage
                          src={presetImg}
                          alt=""
                          referrerPolicy="no-referrer"
                          loading="lazy"
                          decoding="async"
                          // 第三者画像の読込失敗を壊れ画像 icon として商品ボタンに出さない。URL を直すと
                          // ExternalImage が node を作り直すので、この display:none は新 URL に残らない。
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                          className={`mb-2 h-16 w-full rounded-lg object-cover ${isSoldOut ? 'grayscale' : ''}`}
                        />
                      )}
                      <div className="truncate text-sm font-semibold text-slate-800">
                        {p.name}
                      </div>
                      <div className="text-xs tabular-nums text-slate-500">
                        {groupAmountDigits(p.unitPrice)}{' '}
                        {deploymentForSlug(p.token, DEFAULT_CHAIN_FOR_SYMBOL[p.token])
                          .displaySymbol}
                      </div>
                      {inCart && <span className="sr-only">{t('presetInCart', { count: qty })}</span>}
                    </button>
                  );
                })}
                {/* 自由入力 (空行) — プリセットと同サイズの末尾セル。 */}
                <button
                  type="button"
                  onClick={addEmptyLine}
                  disabled={cart.length >= CHECKOUT_MAX_ITEMS}
                  className="flex min-h-[76px] flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-slate-300 text-sm font-medium text-slate-500 transition hover:border-brand hover:text-brand-dark active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Plus className="h-5 w-5" aria-hidden />
                  {t('addLine')}
                </button>
              </div>
              {currencyWarning && (
                <p className="mt-3 text-xs text-amber-700">
                  {t('currencyMismatch', { symbol })}
                </p>
              )}
              {/* 行が上限の間、押せないタイルと「自由入力」の理由を出す (押せる / 押せないは、上の disabled が決める)。
                  出た瞬間に読み上げられるよう role="status" (下の storeDevice.saleBlocked と同じ形)。 */}
              {cart.length >= CHECKOUT_MAX_ITEMS && (
                <p role="status" className="mt-3 text-xs text-amber-700">
                  {t('cartFull', { max: CHECKOUT_MAX_ITEMS })}
                </p>
              )}
              {/* レジの商品 (有効な JPYC 商品) はそのままモバイル注文のメニュー。メニューにできる商品があるときだけ橋を出す。
                  PC はここ (商品カードの中)・スマホはご注文の後ろ (タイル → ご注文の間に挟まない)。 */}
              {startMobileOrder && (
                <MobileOrderBridge
                  onStart={startMobileOrder}
                  onDismiss={dismissBridge}
                  className="mt-4 max-lg:hidden"
                />
              )}
            </div>
          </section>

          {/* 受取先が未設定のときだけ、会計画面に受取先の欄を出す (QR を出す前提・設定済みならシートの中)。 */}
          {receiverInline && (
            <section
              aria-labelledby="register-receiver-inline-heading"
              className="rounded-2xl bg-white p-5 shadow-card ring-1 ring-slate-200/70"
            >
              <h2 id="register-receiver-inline-heading" className="text-sm font-semibold text-slate-800">
                {tQr('receiverInline.title')}
              </h2>
              <p className="mb-3 mt-0.5 text-xs text-slate-500">{tQr('receiverInline.hint')}</p>
              <QrReceiverFields
                settings={settings}
                deployment={deployment}
                chain={chainForSlug(settings.chain)}
                effectiveReceiver={effectiveReceiver}
                receiverValid={effectiveReceiver !== null}
                autofill={autofill}
                handleResolved={ignoreResolved}
                bare
                labelledBy="register-receiver-inline-heading"
              />
            </section>
          )}
        </div>

        {/* ── RIGHT: 注文パネル (カート = ご注文・PC は sticky・スマホは商品の下) ── */}
        <aside className="min-w-0 self-start lg:sticky lg:top-20 lg:row-span-2">
          <section
            aria-labelledby="register-order-heading"
            className="flex flex-col overflow-hidden rounded-2xl bg-white shadow-card ring-1 ring-slate-200/70 lg:max-h-[calc(100vh-6rem)]"
          >
            <div className="flex items-baseline justify-between border-b border-slate-100 px-5 py-4">
              <h2 id="register-order-heading" className="text-sm font-semibold text-slate-800">
                {t('orderSummaryTitle')}
              </h2>
              {lineCount > 0 && (
                <span className="text-xs tabular-nums text-slate-500">{t('itemCount', { count: lineCount })}</span>
              )}
            </div>

            <div className="min-h-[3rem] flex-1 overflow-y-auto">
              {cart.length === 0 ? (
                <p className="px-5 py-6 text-center text-sm text-slate-500">{t('cartEmpty')}</p>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {lines.map(({ l, amountHuman, valid }) => (
                    <RegisterCartLine
                      key={l.id}
                      line={l}
                      amountText={valid ? `${groupAmountDigits(amountHuman)} ${symbol}` : '—'}
                      symbol={symbol}
                      open={openLineId === l.id}
                      onToggle={() => setOpenLineId((id) => (id === l.id ? null : l.id))}
                      onUpdate={(patch) => updateLine(l.id, patch)}
                      onRemove={() => removeLine(l.id)}
                      onQty={(q) => setQty(l.id, q)}
                    />
                  ))}
                </ul>
              )}
            </div>

            {/* 小計 / 税額 / 合計 (大)。空のカートでは 0 を並べない。 */}
            {cart.length > 0 && (
            <>
            <div className="border-t border-slate-100 bg-slate-50/70 px-5 py-4">
              <dl className="space-y-1.5 text-sm">
                <div className="flex justify-between">
                  <dt className="text-slate-500">{t('subtotal')}</dt>
                  <dd className="tabular-nums text-slate-800">
                    {groupAmountDigits(subtotalHuman)} {symbol}
                  </dd>
                </div>
                {/* 値引き (任意)。使わない店には「値引きを追加」の 1 行だけ (DiscountField)。 */}
                <DiscountField discount={discount} idPrefix="register" symbol={symbol} decimals={deployment.decimals} />
                {totalTax !== '0' && !discountInvalid && (
                  <div className="flex justify-between">
                    <dt className="text-slate-500">{t('taxAmount')}</dt>
                    <dd className="tabular-nums text-slate-600">
                      {groupAmountDigits(totalTax)} {symbol}
                    </dd>
                  </div>
                )}
                <div className="flex items-baseline justify-between border-t border-slate-200 pt-2">
                  <dt className="text-sm font-semibold text-slate-700">{t('total')}</dt>
                  <dd className="text-2xl font-bold tabular-nums tracking-tight text-slate-900">
                    {/* 値引きを直している間は合計を決めない (値引き前の額を払う額と読ませない)。 */}
                    {discountInvalid ? '—' : `${groupAmountDigits(totalHuman)} ${symbol}`}
                  </dd>
                </div>
              </dl>
              <p className="mt-2 text-[11px] text-slate-500">{t('taxInclusiveNote')}</p>
            </div>

            {/* ▸ 管理番号 (任意): 商品名・税はカート明細から自動で記録されるので、手入力は管理番号だけ。 */}
            <div className="border-t border-slate-100 px-5 py-3">
              <AccountingSection
                variant="cart"
                bare
                receiptNo={receiptNo}
                onReceiptNoChange={setReceiptNo}
                onGenerateReceiptNo={() => setReceiptNo(presetStore.nextReceiptNo())}
                labels={{
                  title: t('accountingTitle'),
                  receiptNo: t('receiptNoLabel'),
                  receiptNoPlaceholder: t('receiptNoPlaceholder'),
                  generate: t('receiptNoGenerate'),
                  cartAutoNote: t('cartAutoNote'),
                }}
              />
            </div>
            </>
            )}

            {/* PC の QR ボタン (パネルの最下部)。スマホは下部の会計バー。 */}
            <div className="hidden border-t border-slate-100 p-4 lg:block">
              <button
                type="button"
                onClick={() => void openQr()}
                disabled={qrDisabled}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-brand px-5 py-4 text-base font-bold text-white shadow-card transition-[transform,box-shadow] hover:-translate-y-0.5 hover:bg-brand-dark hover:shadow-card-hover active:translate-y-0 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 disabled:shadow-none disabled:hover:translate-y-0"
              >
                <QrCodeIcon className="h-5 w-5" aria-hidden />
                {/* お店負担を選んでいるがこの会計では使えない → 店員が通常の QR を選ぶ (黙って切り替えない)。 */}
                {qrLabel}
              </button>
              {notReady && <p className="mt-2 text-center text-xs text-slate-500">{notReady}</p>}
            </div>
          </section>
        </aside>

        {startMobileOrder && (
          <MobileOrderBridge onStart={startMobileOrder} onDismiss={dismissBridge} className="lg:hidden" />
        )}

        {/* お店の端末で送る (ガス代の肩代わり) の状態とガス用ウォレット。PC は左列の商品の下、スマホは注文の下。
            ガス用ウォレットは支払い方法が「お店がガス代を肩代わりして送る」のときだけ (決済QR と同じ)。送っている・結果を
            待っている支払いの表示は、切替を外しても残す。 */}
        {env.enableStoreGasWallet && (storeRequested || sdStatusShown) && (
          <div className="min-w-0 space-y-4 lg:col-start-1">
            {sdStatusShown && (
              <div className="space-y-2">
                {storeDeviceForSale && (
                  <p className="text-xs font-semibold text-emerald-800">{t('storeDevice.badge')}</p>
                )}
                {sdSaleBlocked && (
                  <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
                    {t(`storeDevice.saleBlocked.${sdSaleBlocked}`, { chain: storeDeviceChainNames(sdChainIds) })}{' '}
                    {/* 通常の QR が回収 (OpenPay 利用料・店舗負担) のときだけ、その旨を添える (第 7 回レビュー D4・条件は開示と同じ)。 */}
                    {normalQrHasFee ? t('storeDevice.saleBlockedHintFee') : t('storeDevice.saleBlockedHint')}
                  </p>
                )}
                {/* 切替を OFF にしても、送っている・結果を待っている支払いの表示は残す (次の QR を出せない理由)。 */}
                {sdState.phase !== 'idle' && !qrModalOpen && storeDeviceStatus}
              </div>
            )}
            {/* お店の端末のガス用ウォレット (flag OFF では出さない・plans/store-gas-wallet.md)。 */}
            {storeRequested && <StoreGasWalletPanel onAddressChange={setGasAddress} />}
          </div>
        )}
      </div>

      {/* モバイル下部固定 会計バー (合計 + QR ボタン)。lg では注文パネルのボタンを使う。下のナビと 1 枚に見えるよう
          同じ半透明の白・影なし (user 裁定: ナビは残して一体化)。< md は bottom-14 で nav 分浮かせ、md 以上は bottom-0。 */}
      <div
        ref={totalBarRef}
        className="sticky bottom-14 z-20 -mx-4 flex items-center gap-3 border-t border-slate-200/70 bg-white/85 px-4 py-2.5 backdrop-blur-md supports-[backdrop-filter]:bg-white/75 md:bottom-0 lg:hidden"
      >
        <div className="min-w-0 flex-1">
          {/* 押せないときは見出しを外し、短い理由だけを出す。 */}
          {notReadyShort ? (
            <NotReadyHint text={notReadyShort} onJump={jumpToNotReady} />
          ) : (
            <>
              <div className="text-[11px] text-slate-500">{t('total')}</div>
              <div className="truncate text-lg font-bold tabular-nums text-slate-900">
                {groupAmountDigits(totalHuman)} {symbol}
              </div>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={() => void openQr()}
          disabled={qrDisabled}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-brand px-4 py-3 text-base font-bold text-white transition-transform hover:bg-brand-dark active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
        >
          <QrCodeIcon className="h-5 w-5" aria-hidden />
          {qrLabel}
        </button>
      </div>

      {/* お店の設定 (決済QR タブと同じ部品・同じ設定を共有・user 裁定)。レジでは通貨は商品で決まるのでチェーンだけ選ぶ。
          売上の自動分配・他チェーンからの受取はレジの明細 QR (checkout) で使わないので出さない。 */}
      <ShopSettingsSheet
        open={settingsOpen}
        onClose={() => {
          setSettingsOpen(false);
          // シートで受取先を決めたら、会計画面の受取先の欄は役目を終える (同じ欄を 2 か所に出さない)。
          if (effectiveReceiver) setReceiverInline(false);
        }}
        title={tQr('shopSettings.title')}
        doneLabel={tQr('shopSettings.done')}
      >
        <ShopSettingsSection title={tQr('shopSettings.sections.receive')}>
          <QrReceiverFields
            settings={settings}
            deployment={deployment}
            chain={chainForSlug(settings.chain)}
            effectiveReceiver={effectiveReceiver}
            receiverValid={effectiveReceiver !== null}
            autofill={autofill}
            handleResolved={ignoreResolved}
          />
          <QrStoreNameField settings={settings} setSettings={setSettings} />
        </ShopSettingsSection>
        <ShopSettingsSection title={tQr('shopSettings.sections.currency')}>
          <p className="text-xs text-slate-500">{t('currencyFromProducts', { symbol })}</p>
          <ChainChooser
            slugs={settings.token === 'usdc' ? USDC_CHAINS : JPYC_CHAINS}
            selected={settings.chain}
            onSelect={(slug) => setSettings((s) => withChain(s, slug))}
            gridClassName="grid grid-cols-2 gap-2"
            showId={false}
          />
        </ShopSettingsSection>
        <ShopSettingsSection title={tQr('shopSettings.sections.payment')}>
          <QrSettingsSection
            settings={settings}
            setSettings={setSettings}
            deployment={deployment}
            hideGasMode={isFreeGasless || isJpycRecover}
            isJpycRecover={isJpycRecover}
            isStandard={settings.payMode === 'standard'}
            splitParsed={noSplits}
            splitsForUrl={undefined}
            showSplitAndCrossChain={false}
          />
        </ShopSettingsSection>
        <ShopSettingsSection title={tQr('shopSettings.sections.receipt')}>
          <QrReceiptPosterFields settings={settings} setSettings={setSettings} />
        </ShopSettingsSection>
      </ShopSettingsSheet>

      {/* 商品の編集 (モバイル注文のメニューと同じ商品)。 */}
      <ShopSettingsSheet
        open={productsOpen}
        onClose={() => setProductsOpen(false)}
        title={t('productsSheetTitle')}
        doneLabel={tQr('shopSettings.done')}
      >
        {env.enableMobileOrder && (
          <p className="px-1 text-xs leading-relaxed text-slate-600">{t('mobileOrderBridge.sheetNote')}</p>
        )}
        {env.enableShopLive && (
          <label className="flex min-h-11 items-center gap-2 px-1 text-xs text-slate-600">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={showImages}
              onChange={(e) =>
                setSettings((s) => ({ ...s, showPresetImages: e.target.checked }))
              }
            />
            {t('showImagesLabel')}
          </label>
        )}
        <div className="rounded-2xl bg-white p-4 ring-1 ring-slate-200/70">
          <ProductPresetManager
            presets={presetStore.presets}
            addPreset={presetStore.addPreset}
            updatePreset={presetStore.updatePreset}
            removePreset={presetStore.removePreset}
            movePreset={presetStore.movePreset}
            shopLive={shopLive}
            hydrated={presetStore.hydrated}
            onImageBusyChange={presetImages.setBusy}
          />
        </div>
      </ShopSettingsSheet>

      {/* 全画面プレビュー (ポスター調 + 印刷/URLコピー + × 閉じる)。決済QRと共通コンポーネント。 */}
      {checkoutUrl && (
        <QrPreviewModal
          open={qrModalOpen}
          onClose={closeQr}
          labels={{
            title: t('qrModalTitle'),
            close: t('qrModalClose'),
            eyebrow: t('qrPosterEyebrow'),
            copy: t('copyUrl'),
            copied: t('copied'),
            // お店負担の QR は端末が通信して送るので「圏外でも提示できます」は出さない。
            localGenNote: storeQrActive ? undefined : t('qrLocalGenNote'),
            payTo: tQr('qrPayTo'),
            showUrl: tQr('qrShowUrl'),
            // お客様向けの 3 ステップ (決済QR と同じ・2026-10 磨き上げ P5 でレジにも)。
            step1: tQr('posterStepScan'),
            step2: tQr('posterStepConfirm'),
            step3: tQr('posterStepDone'),
          }}
          convertExpired={storeQrDimmed}
          // お客様に見せる画面の支払い方法のピル (決済QR と同じ語・2026-10 磨き上げ P5 でレジにも)。
          payModeBadge={
            storeQrActive
              ? { text: t('storeDevice.badge'), tone: 'gasless' }
              : settings.payMode === 'gasless'
                ? { text: tQr('posterPayModeGasless'), tone: 'gasless' }
                : {
                    text:
                      settings.chain === 'arc'
                        ? tQr('posterPayModeArc')
                        : tQr('posterPayModeStandard', {
                            nativeToken: chainForSlug(settings.chain).nativeCurrency.symbol,
                          }),
                    tone: 'standard',
                  }
          }
          deviceStatus={env.enableStoreGasWallet && sdState.phase !== 'idle' ? storeDeviceStatus : undefined}
          qrValue={qrValue}
          {...(screenQrValue !== undefined ? { screenQrValue } : {})}
          {...(billConfirmed ? qrBillNotices(tQr, billConfirmed) : {})}
          qrRef={qrRef}
          storeName={settings.storeName.trim() || t('qrPosterDefaultStoreName')}
          amountText={`${groupAmountDigits(totalHuman)} ${symbol}`}
          note={settings.posterNote.trim() || tQr('posterDefaultNote')}
          chainText={`${symbol} · ${chainForSlug(settings.chain).name}`}
          // 決済QR の全画面表示と同じトークン/チェーンロゴ行を出す (視認性)。
          asset={{
            tokenSymbol: settings.token,
            chainSlug: settings.chain,
            chainLabel: chainForSlug(settings.chain).name,
          }}
          receiverShort={effectiveReceiver ? shortAddress(effectiveReceiver) : ''}
          // お店負担の QR は画面に表示している間だけ使える (URL の表示・コピーは出さない・決済QRタブと同じ)。
          {...(storeQrActive
            ? { hideUrl: true, actionsNote: tQr('storeDevice.actionsNote') }
            : { copied, onCopy: () => copy(qrValue) })}
        />
      )}

      {/* オプション選択モーダル (flag ON + options 付き preset をタップ)。確定で実効単価の行を追加。 */}
      {optionModalPreset && (
        <OptionSelectModal
          open
          itemName={optionModalPreset.name}
          basePrice={optionModalPreset.unitPrice}
          options={optionModalPreset.options ?? []}
          symbol={
            deploymentForSlug(
              optionModalPreset.token,
              DEFAULT_CHAIN_FOR_SYMBOL[optionModalPreset.token],
            ).displaySymbol
          }
          // 行が上限のときは、まとめる先の行がある選択だけ足せる (数量 +1)。新しい行になる選択は、押しても入らずに
          // モーダルだけ閉じる (入ったように見える) ので、ボタンを押せなくする。判定は addOptionLine と同じ optionLineFor。
          // 通貨の違う品は別で、上限でも押せる (押すと通貨の案内が出てモーダルは閉じる・行は入らない)。
          canAdd={(choices) =>
            !noRoomFor(optionModalPreset, optionLineFor(optionModalPreset, choices).mergeTarget(cart))
          }
          // 選ぶ画面は全面を覆い、タイルの下の案内が見えないので、押せない理由をボタンの上にも出す (同じ文)。
          addBlockedNotice={t('cartFull', { max: CHECKOUT_MAX_ITEMS })}
          onConfirm={(choices) => addOptionLine(optionModalPreset, choices)}
          onClose={() => setOptionModalPreset(null)}
        />
      )}
    </div>
  );
}
