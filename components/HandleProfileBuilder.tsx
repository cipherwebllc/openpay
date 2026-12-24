'use client';

// 「プロフ」タブ: @handle の link-in-bio ページを組み立てるビルダー。受取先 + 受取方法
// (JPYC Polygon / JPYC Kaia) + 見た目 (名前/色/金額プリセット) + プロフィール
// (bio/avatar/SNSアイコン/links) を編集し、SIWE で取得/更新 (HandleClaimPanel)。
// USDC は Base か Arc のどちらか 1 つを選ぶ (2026-08-17 Base 復活・2026-09-17 Arc 追加+排他化:
// 両方公開すると公開ページに同種の受取ボタンが 2 つ並ぶため)。旧レコードで両方持つ場合は
// 明示通知して選び直させる (黙って落とさない)。
// レイアウトは他タブ (チップ/レジ) と同じ 2 カラム: 左=編集・右=ライブプレビュー+公開
// (lg で sticky 追従)。下書きは useHandleProfileDraft (localStorage・チップタブとは分離)。
// flag OFF で何も描画しない。
// 状態 (下書き・編集中の handle・公開の基準・シートの開閉・公開ボタンの帯の置き場・並べ替え) はすべてここが持ち、
// 各節の描画は components/handle-profile-builder/* に分けている (各節は props で受け取って描画と操作の中継だけを行う)。
// 画像の欄 (アップロード・持ち主の GET の imageUpload が true のときだけ) の状態は handle-profile-builder/imageUploads。

import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { AtSign } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useAccount } from 'wagmi';
import { getAddress, isAddress, type Address } from 'viem';
import { env, isArcTipEnabled } from '@/lib/env';
import { resolveTipCapability } from '@/lib/url/tip';
import { HandleClaimPanel } from '@/components/HandleClaimPanel';
import { LinkQrModal } from '@/components/LinkQrModal';
import { SectionCard } from '@/components/SectionCard';
import { needsChainDisambiguation } from '@/components/ReceiveMethodPicker';
import {
  useHandleProfileDraft,
  DEFAULT_PROFILE_DRAFT,
  isPristineProfileDraft,
  sameProfileDraft,
} from '@/hooks/useHandleProfileDraft';
import {
  handlePreviewBackground,
} from '@/lib/handleTheme';
import { readLandingLook, withoutLandingLook } from '@/lib/landingProfilePreset';
import { useLandingLookSeed } from '@/hooks/useLandingLookSeed';
import { useOrigin } from '@/hooks/useOrigin';
import { getPublicHandleUrl } from '@/lib/publicHandleUrl';
import { useCopyToClipboard } from '@/hooks/useCopyToClipboard';
import { useResolveAddress } from '@/hooks/useResolveAddress';
import { isLikelyName } from '@/lib/nameDetection';
import { useDragReorderList } from '@/hooks/useDragReorderList';
import { COLOR_PATTERN, sanitizeUrl } from '@/lib/url';
import type { HandleTipConfig, HandleProfile } from '@/lib/handle';
import {
  buildPublishMethods,
  buildPublishPayload,
  buildPublishProfile,
  EMPTY_HANDLE_PUBLISH_BASELINE,
  formatPublishedRelativeTime,
  handlePublishBaselineReducer,
  hasDroppedProfileUrl,
  hasUnpublishedHandleChanges,
  type PublishedHandleSnapshot,
} from '@/lib/handlePublish';
import { draftFromPublished } from './handle-profile-builder/draft';
import { useImageBusyKeys, useProfileImageUploads } from './handle-profile-builder/imageUploads';
import { HandleMiniPreview } from './handle-profile-builder/MiniPreview';
import { PreviewSection } from './handle-profile-builder/PreviewSection';
import { ProfileSection } from './handle-profile-builder/ProfileSection';
import { PageLink } from './handle-profile-builder/PageLink';
import { ReceiveSection, ReceiveSettingsSheet } from './handle-profile-builder/ReceiveSection';
import { safeGet, safeRemove, safeSet } from '@/lib/storage';

// この端末で公開して編集していた @handle (共有の下書きとは別のキー)。共有の下書きには編集の内容を書かないので、編集して公開した
// 後に開き直すと、共有の下書きは公開中と違い、下書きの比べ方では自動で編集に戻らない (古い内容が新規作成の形で出る)。公開が成功
// したら付け、編集をやめたら外す (編集に入っただけでは付けない: 新規作成の入力の途中で「編集」に入り、公開せずに開き直したら、
// その入力を新規作成のまま見せる)。持っている @handle が 1 つでこの印と同じなら自動で編集に入る (今の下書きは退避され、編集を
// やめれば戻る)。
const EDITING_HANDLE_KEY = 'openpay:handle-profile-editing:v1';

type MethodKind = { token: string; chain: string };

/**
 * 公開中の受け取る方法と、この画面が公開する形が「同じ通貨とチェーンの並びで、細かい値 (crossChain 等) だけ」違うか。
 * 方法そのものが欠ける (この画面で表せない方法が公開中にある) ときは false: 変更なしで押せるようにすると、押しただけで
 * その方法が公開ページから消える。
 */
function methodDetailsDiffer(rebuilt: readonly MethodKind[], published: readonly MethodKind[]): boolean {
  const sameKinds =
    rebuilt.length === published.length &&
    rebuilt.every((method, i) => method.token === published[i].token && method.chain === published[i].chain);
  if (!sameKinds) return false;
  // キーの順と undefined は無視して比べる。
  const canon = (methods: readonly MethodKind[]) =>
    JSON.stringify(
      methods.map((method) =>
        Object.entries(method)
          .filter(([, value]) => value !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
    );
  return canon(rebuilt) !== canon(published);
}

export function HandleProfileBuilder({
  onPublishedHandleChange,
}: {
  onPublishedHandleChange?: (handle: string | null) => void;
}) {
  const t = useTranslations('HandleProfile');
  const tb = useTranslations('HandleProfileBuilder');
  const tc = useTranslations('HandleClaim');
  const locale = useLocale();
  // 画像をアップロード中の欄 (アバター・カバー・リンクの行)。1 つでもあれば公開を止め、別のタブの下書きを取り込まない。
  const { busy: imageBusy, setBusy: setImageBusy } = useImageBusyKeys();
  // 下書きは複数のタブで共有する (新規作成の下書き)。@handle を編集している間と、新しい @handle の公開を待つ間は、このタブだけの
  // 下書きにして、その内容を共有の下書きに書かず、別のタブの下書きも取り込まない (共有の下書きには「どの @handle の下書きか」が
  // 無く、別のタブの別の @handle の受取先が混ざったまま公開を更新してしまう)。hooks/useLocalStorageSettings の own (共有の下書き
  // には、編集に入る前の新規作成の下書きを退避として書く)。編集中の未公開の変更は再読み込みやタブの切り替えで残らない。
  const {
    settings: draft,
    setSettings,
    hydrated,
    enterOwn,
    holdOwn,
    leaveOwn,
    releaseOwn,
    settled,
  } = useHandleProfileDraft(imageBusy);
  // 画像の欄 (アップロード) を出すか: 持ち主の GET /api/handle の imageUpload (段階・権限・設定がそろったとき) を、その GET を
  // 読む HandleClaimPanel が知らせる。下書きを読み込むまでは出さない (読み込みで下書きが入れ替わるため)。false なら今の URL の欄。
  // 値はアップロードに付ける本人 (セッションのアドレス)。null なら欄を出さない。
  const [imageUploadWallet, setImageUploadWallet] = useState<string | null>(null);
  const images = useProfileImageUploads({
    enabled: hydrated && imageUploadWallet !== null,
    wallet: imageUploadWallet,
    links: draft.links,
    setBusy: setImageBusy,
    // リンクの行の画像は最新の下書きに重ねる (描画のときの links を丸ごと書き戻さない)。
    updateLinks: (updateLinksOf) =>
      setSettings((s) => {
        const links = updateLinksOf(s.links);
        return links === s.links ? s : { ...s, links };
      }),
  });
  const { address: connected } = useAccount();
  const origin = useOrigin();
  const linkCopy = useCopyToClipboard();
  // 新しく取ろうとしている @handle (形式が正しいときだけ・claim panel が知らせる)。上のミニプレビューに見せる
  // (打った名前ではなく「@handle」という見本の文字が残らないように)。
  const [typedHandle, setTypedHandle] = useState<string | null>(null);
  // 表示用のホスト名 (https:// は付けない・スマホの幅で @handle の欄を押し出さない)。
  const displayHost = (origin || 'https://open-pay.jp').replace(/^https?:\/\//, '');
  // 「あなたのページ」の QR モーダル開閉 (編集中 handle のフル URL を提示)。
  const [showQr, setShowQr] = useState(false);
  // どの @handle を編集中か (null = 新規作成)。「編集」でフォームが黙って書き換わるのが
  // 混乱源だったため、ヘッダのバッジ + パネルのバナーで対象を常時明示する。
  const [editingHandle, setEditingHandleState] = useState<string | null>(null);
  // 同じ値を ref にも持つ。自動で編集に入るときは子 (HandleClaimPanel) の effect が先に onEdit を呼び、同じ描画の
  // 親の effect は古い editingHandle (null) を見てしまう。受取先の自動補完と入力欄の切り替えはこの ref を実行時に
  // 読み、読み込んだ公開中の受取先を接続中のウォレットで上書きしない (公開中の着金先が黙って変わる事故を断つ)。
  const editingRef = useRef<string | null>(null);
  const setEditingHandle = (handle: string | null) => {
    editingRef.current = handle;
    setEditingHandleState(handle);
  };
  // 新規作成から「編集」で入ったか。そうなら、編集をやめたときに編集に入る直前の下書き (未公開の新規入力・hook が退避した下書き)
  // を丸ごと戻し、確認なしの上書きで作業が消えるのを防ぐ。新しい @handle の公開の成功から編集に移ったときは、新規作成の空の下書き
  // に戻す (公開した内容は @handle に残っている)。
  const restorePreEditRef = useRef(false);
  // 下書きを丸ごと入れ替えた回数 (編集に入る・やめる)。claim panel は公開・競合の再読込を押したときの描画の値 (draftRevision)
  // を持ち、結果が届いたときに最新の値 (draftOperation・入れ替えの中で同期に進める) と比べる。違えばその結果を今の下書きに
  // 当てない (入れ替えた後の下書きを、別の @handle の編集として送らない = 受取先の取り違え)。押したときの値を描画から取るのは、
  // 入れ替えを始めてから描画が確定するまでの間に押されても、画面に出ていた下書きの値と組にするため。
  const draftOperation = useRef(0);
  const [draftRevision, setDraftRevision] = useState(0);
  const markDraftReplaced = () => {
    draftOperation.current += 1;
    setDraftRevision(draftOperation.current);
  };
  const headingRef = useRef<HTMLDivElement>(null);
  const [publishBaseline, dispatchPublishBaseline] = useReducer(
    handlePublishBaselineReducer,
    EMPTY_HANDLE_PUBLISH_BASELINE,
  );
  // 読み込んだ公開中の受け取る方法が、この画面が公開する形と細かい値だけ違う (crossChain が違う古い形など)。
  // そのときは画面の表示と公開中の内容が食い違うので、変更が無くても「公開を更新」を押せるままにする。
  const [loadedMethodsDiffer, setLoadedMethodsDiffer] = useState(false);

  useEffect(() => {
    // 接続 wallet が変わった後に旧 owner の handle を商品共有へ渡し続ける波及を断つ。
    // 新 wallet で公開済み handle を明示選択 / 公開するまでは共有導線を隠す。
    onPublishedHandleChange?.(null);
  }, [connected, onPublishedHandleChange]);

  // SNS / リンクのドラッグ並べ替え (HTML5 DnD)。list ごとに 1 インスタンス — 各々が独自の
  // dragIndex を持つため drag はそのリスト内へ自然にスコープされる (別リストへは落とせない)。
  const socialsReorder = useDragReorderList(draft.socials, (socials) =>
    setSettings((s) => ({ ...s, socials })),
  );
  const linksReorder = useDragReorderList(draft.links, (links) =>
    setSettings((s) => ({ ...s, links })),
  );

  const colorValid = COLOR_PATTERN.test(draft.color);

  const methods = useMemo(
    () => buildPublishMethods(draft, {
      enableJpycAvalanche: env.enableJpycAvalanche,
      arcTip: isArcTipEnabled(),
    }),
    [draft],
  );

  // 受取先: 生 0x アドレスは**入力値を最優先**で採用する (前に解決した別のアドレスで上書きしない・誤送金防止)。
  // ENS 名のときは、受け取りの設定シート (その中の AddressInput) を開いていなくても名前を解決しておき、この解決結果
  // だけを使う (シートの AddressInput も同じ query を見る)。シートから受け取った解決値を別に持つと、閉じた後の
  // 再解決が届かず古いアドレスのまま公開される (着金先のずれ)。
  const toName = draft.to.trim();
  const ens = useResolveAddress(isLikelyName(toName) ? toName : '');
  const effectiveReceiver = useMemo<Address | null>(() => {
    const raw = draft.to.trim();
    if (isAddress(raw)) return getAddress(raw);
    // 再解決に失敗しても react-query は前回の解決結果を残すので、失敗中は使わない (古い着金先で公開しない)。
    return ens.error ? null : ens.data?.address ?? null;
  }, [draft.to, ens.data, ens.error]);

  // publish 送信と dirty 比較の単一情報源。旧 Builder のインライン trim/filter は
  // lib/handlePublish.ts へ移し、request body の形とキー順を保っている。
  const publishPayload = useMemo(
    () =>
      buildPublishPayload(draft, {
        receiver: effectiveReceiver,
        enableJpycAvalanche: env.enableJpycAvalanche,
        arcTip: isArcTipEnabled(),
      }),
    [draft, effectiveReceiver],
  );
  const config = publishPayload?.config ?? null;
  // 受取先が未確定でも profile preview は描画するため、profile だけは同じ canonical helper で作る。
  const profile = useMemo(() => buildPublishProfile(draft), [draft]);
  const hasInsecure = useMemo(() => hasDroppedProfileUrl(draft), [draft]);
  // 不正 URL が server で省略扱いになり旧値を保持するため、保存成功の誤表示へ波及させない。
  const invalidThanksUrl = !!draft.thanksUrl?.trim() && !sanitizeUrl(draft.thanksUrl);
  const callbackUrlError = invalidThanksUrl ? tb('callbackUrlInvalid') : undefined;
  const isDirty = hasUnpublishedHandleChanges(
    publishBaseline,
    editingHandle,
    publishPayload,
  );
  const activeBaseline =
    publishBaseline.baseline?.handle === editingHandle
      ? publishBaseline.baseline
      : null;
  const relativeUpdatedAt = formatPublishedRelativeTime(
    activeBaseline?.updatedAt,
    locale,
  );

  const inactivePublishedArc = !isArcTipEnabled() &&
    !!activeBaseline?.payload?.config.methods.some((m) => m.chain === 'arc');
  const capableMethods = methods.filter((m) => resolveTipCapability(m.token, m.chain).ok);
  const previewWithChain = needsChainDisambiguation(capableMethods);

  // 受け取り (受取先・受け取る方法) の設定シートと、公開ボタンの帯を描く場所 (スマホの下部バー・PC のプレビュー下)。
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [mobileBarSlot, setMobileBarSlot] = useState<HTMLDivElement | null>(null);
  const [desktopBarSlot, setDesktopBarSlot] = useState<HTMLDivElement | null>(null);

  // 受取先が未設定のときは、公開に欠かせないので受け取りカードの中に入力欄を直接出す (決済QR と同じ型)。読み込み後に
  // 未設定だったら出し、入力の途中で消さない (シートで受取先を決めて閉じたら要約に戻す)。シートを開いている間は
  // 切り替えない (シートの入力欄を空にした瞬間に欄が裏へ移り、focus を失って打ち直せなくなるため)。
  // 下の「接続中のウォレットで埋める」effect より前に置く: 埋めたときは欄ではなく要約 (0x…・接続中のウォレット) を
  // 見せるので、同じ描画で「未設定だから欄を出す」が後から勝たないようにする。
  const [receiverInline, setReceiverInline] = useState(false);
  useEffect(() => {
    if (hydrated && !receiveOpen && draft.to.trim() === '' && editingRef.current === null) setReceiverInline(true);
  }, [hydrated, receiveOpen, draft.to, editingHandle]);

  // 受取先が空なら接続中のウォレットで 1 回だけ埋める (user 裁定 A)。ウォレットを切り替えても追いかけない
  // (公開中の @handle の着金先が黙って変わる事故を防ぐ)・編集中は触らない・消した人には入れ直さない。
  // 一度でも受取先が入っていたら (保存済み・手入力・公開中の読み込み) 自分で決めた人なので、以後は埋めない。
  const autoFilledTo = useRef(false);
  useEffect(() => {
    if (autoFilledTo.current || !hydrated) return;
    // 編集中に読み込んだ公開中の受取先も「入っていた」に数える (編集をやめて空の下書きに戻っても埋めない)。
    if (draft.to.trim() !== '') {
      autoFilledTo.current = true;
      return;
    }
    if (editingRef.current !== null || !connected || !isAddress(connected)) return;
    autoFilledTo.current = true;
    setSettings((s) => ({ ...s, to: connected }));
    // 受取先は決まった (接続中のウォレット) ので、長いアドレスの欄ではなく要約を見せる。変えるのは「設定」から。
    setReceiverInline(false);
  }, [hydrated, editingHandle, draft.to, connected, setSettings]);

  // トップの見本で選んだテーマと色 (`?theme=…&color=…`・plans/lp-polish-2026-11.md P6) を入れるかを決めたか。URL に無い人
  // (ほとんど) は最初から決まっている (今までと同じ)。この部品は作成画面が ssr:false で読むので、最初の描画から URL を読める。
  const [lookPending, setLookPending] = useState(() => readLandingLook(window.location.search) !== null);
  // このタブが見本から入れたテーマと色 (タブごとの sessionStorage・下書きには入れない)。今のテーマと色がこの値のままなら、
  // 手付かずの判定 (自動編集・ミニプレビュー) でテーマと色を既定と同じに数える。
  const [lookSeed, setLookSeed] = useLandingLookSeed();
  // 今のテーマか色が印と違う値になったら、その時点で印を消す (後で同じ値に戻しても、手付かずとは数えない)。
  // 下の「入れる」effect より前に置く: 同じ描画で入れ直した新しい印を、古い印の食い違いで消さないため。
  useEffect(() => {
    if (hydrated && lookSeed && (draft.theme !== lookSeed.theme || draft.color !== lookSeed.color)) setLookSeed(null);
  }, [hydrated, lookSeed, draft.theme, draft.color, setLookSeed]);
  // 下書きを読み込んだ後に 1 回だけ決める。入れるのは、まだ手を入れていない下書き (このタブで前に見本から入れた値のままを
  // 含む) で、どの @handle も編集していないときだけ (書きかけの下書きや、読み込んだ公開中の内容に見本の値を重ねない)。
  // 入れるのはテーマと色だけで、受取先や名前は変えない。入れた値はこのタブの印に残す。
  // 読んだら theme と color だけを URL から消す (再読み込み・戻る・タブの往復で二重に入れない。tab と hash は残す)。
  useEffect(() => {
    if (!hydrated || !lookPending) return;
    const look = readLandingLook(window.location.search);
    if (look) {
      window.history.replaceState(null, '', withoutLandingLook(window.location.pathname, window.location.search, window.location.hash));
      if ((look.theme || look.color) && editingRef.current === null && isPristineProfileDraft(draft, connected, lookSeed)) {
        // 下書きの更新は、その時点の最新の下書きでもう一度確かめる。入れなかったときは、残した印が今の値と食い違うので、
        // 上の effect がすぐ消す。
        setSettings((s) => (editingRef.current !== null || !isPristineProfileDraft(s, connected, lookSeed) ? s : { ...s, ...look }));
        setLookSeed({ theme: look.theme ?? draft.theme, color: look.color ?? draft.color });
      }
    }
    setLookPending(false);
  }, [hydrated, lookPending, draft, connected, lookSeed, setSettings, setLookSeed]);

  // 戻ってきた人: 持っている @handle (1 つだけのとき) の編集に自動で入ってよいか。この端末の下書きがまだ既定のまま
  // か、公開中の内容から組み直した下書きとすべての項目で同じなら、入っても失うものが無い。公開に載らない入力途中の値
  // (空の URL のリンク行・ENS 名の受取先) も比べるので、それが残っている下書きでは入らない (受取先の解決を待たずに決まる)。
  // この端末でその @handle を公開して編集していた (EDITING_HANDLE_KEY・編集して公開した後の再読み込み・タブを戻ったとき) ときも入る
  // (今の下書きは退避され、編集をやめれば戻る)。
  // 見本のテーマと色を入れるかが決まるまでは渡さない: HandleClaimPanel は判定が false でも「試した」にして二度と試さない
  // ので、入れる前の下書きで判定させない (入れた後なら、見本の値のままの下書きは手付かずと数える)。
  const canAutoEdit = hydrated && editingHandle === null && !lookPending
    ? (c: HandleTipConfig, p: HandleProfile | undefined, handle: string) =>
      isPristineProfileDraft(draft, connected, lookSeed) ||
      sameProfileDraft(draftFromPublished(c, p), draft) ||
      safeGet<string | null>(EDITING_HANDLE_KEY, null) === handle
    : undefined;

  if (!env.enableHandles) return null;

  const update = (patch: Partial<typeof draft>) =>
    setSettings((s) => ({ ...s, ...patch }));

  // テーマピッカーのミニプレビュー用アクセント (無効色は既定ブルー)。
  const pickerAccent = colorValid ? draft.color : '#2563eb';
  // ライブプレビューカードの地色 (clean は undefined = 従来の白)。night は暗背景。
  const previewBg = handlePreviewBackground(pickerAccent, draft.theme);
  const previewDark = draft.theme === 'night';

  const onUseConnected = () => {
    if (connected && isAddress(connected)) {
      update({ to: connected });
    }
  };

  // 編集をやめて新規作成へ。「編集」で入ったなら、編集に入る直前の下書きを戻す (作業を消さない)。新しい @handle の公開の
  // 成功から編集に移ったときは既定へ (受取先は使い回せるので保持)。
  const onStopEditing = () => {
    // 下書きを入れ替える前に、画像の欄の送信を無効にする (前の下書きに向けた画像を、戻した下書きに入れない)。
    images.draftReplaced();
    markDraftReplaced();
    setEditingHandle(null);
    onPublishedHandleChange?.(null);
    dispatchPublishBaseline({ type: 'discarded' });
    const restorePreEdit = restorePreEditRef.current;
    restorePreEditRef.current = false;
    safeRemove(EDITING_HANDLE_KEY);
    // 戻す元は、このタブだけの下書きにした時の下書き (受取先も)。編集中の @handle の受取先を新規作成の下書きに持ち込まない
    // (共有の下書きに書かれ、別のタブの新しい @handle の受取先になる)。
    leaveOwn((stashed) => (restorePreEdit ? stashed : { ...DEFAULT_PROFILE_DRAFT, to: stashed.to }));
  };

  const onEditExisting = (
    handle: string,
    c: HandleTipConfig,
    p?: HandleProfile,
    updatedAt?: number,
  ) => {
    // 新規作成モードから編集に入る初回のみ、編集をやめたときに今の下書きを戻す (退避は hook が行い、編集→別編集の連続では
    // 退避済みの「編集前」を保つ)。
    if (editingHandle === null) restorePreEditRef.current = true;
    // 下書きを入れ替える前に、画像の欄の送信を無効にする (前の下書きに向けた画像を、読み込んだ @handle に入れない)。
    images.draftReplaced();
    markDraftReplaced();
    // 公開中の内容を読み込んだので、このタブの見本の印は消す (編集をやめて戻した下書きは、手を入れたものと数える)。
    setLookSeed(null);
    setEditingHandle(handle);
    onPublishedHandleChange?.(handle);
    // パネル (右カラム/モバイルは下部) から押すとフォームの書き換わりが見えないため、
    // フォーム先頭へスクロールして「いま編集している」ことを視覚的に伝える。
    headingRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    const loadedReceiver = isAddress(c.to) ? getAddress(c.to) : null;
    // 公開中の受取先を読み込んだので、受け取りのカードは入力欄ではなく要約に戻す。
    if (c.to.trim()) setReceiverInline(false);
    const loadedDraft = draftFromPublished(c, p);
    enterOwn(loadedDraft);
    const loadedPayload = buildPublishPayload(loadedDraft, {
      receiver: loadedReceiver,
      enableJpycAvalanche: env.enableJpycAvalanche,
      arcTip: isArcTipEnabled(),
    });
    setLoadedMethodsDiffer(!!loadedPayload && methodDetailsDiffer(loadedPayload.config.methods, c.methods));
    // 読み込んだ記録をこの画面の形に組めない (この画面で表せない受け取る方法だけ等) ときも、記録の更新時刻は捨てない。
    // 捨てると次の公開が時刻なしで送られ、いつも競合になり (更新できない)、公開の途中に削除されたら作り直す。組める下書き
    // になれば公開中と必ず違うので、未公開の変更として扱う (hasUnpublishedHandleChanges)。
    if (typeof updatedAt === 'number') {
      dispatchPublishBaseline({
        type: 'loaded',
        snapshot: { handle, payload: loadedPayload, updatedAt },
      });
    } else {
      dispatchPublishBaseline({ type: 'discarded' });
    }
  };

  // プレビューは受取先が未確定でも常時表示 (config が組めない間は draft から見た目だけ組む)。
  const previewConfig: HandleTipConfig = config ? {
    ...config,
    methods: capableMethods,
    message: config.message ?? undefined,
    thanks: config.thanks ?? undefined,
    thanksUrl: config.thanksUrl ?? undefined,
  } : {
    to: effectiveReceiver ?? '',
    name: draft.name.trim() || undefined,
    color: colorValid ? draft.color : undefined,
    methods: capableMethods,
  };

  const publicHandleUrl = editingHandle
    ? getPublicHandleUrl(origin, editingHandle)
    : '';
  const publishedName = activeBaseline?.payload?.config.name;
  const xShareText = editingHandle
    ? publishedName
      ? t('shareTextNamed', { name: publishedName, handle: editingHandle })
      : t('shareTextGeneric', { handle: editingHandle })
    : '';
  const xShareHref =
    editingHandle && publicHandleUrl
      ? `https://twitter.com/intent/tweet?text=${encodeURIComponent(xShareText)}&url=${encodeURIComponent(publicHandleUrl)}`
      : '';

  return (
    <div className="space-y-6">
      {/* 2 カラム: 左 = あなたのページ (取得・公開) / 受け取り / プロフィール (page scroll)、
          右 = プレビュー (lg で sticky 追従・公開ボタンの帯つき)。番号付き手順は使わない (user 裁定 C)。 */}
      <div className="lg:grid lg:grid-cols-[1fr_minmax(300px,360px)] lg:items-start lg:gap-6">
        <div className="min-w-0 space-y-5">
          {/* 上のミニプレビューは、この端末で手を入れ始めたか編集中のときだけ (何も触っていない新規の状態で
              ダミーの「@handle」「H」を貼り付けない)。 */}
          {hydrated && (!isPristineProfileDraft(draft, connected, lookSeed) || editingHandle !== null) && (
            <HandleMiniPreview
              draftName={draft.name}
              // 欄に打っている @handle (新規・「新しい @handle を取得」) があればそれを見せる (公開のボタンの対象と同じ)。
              editingHandle={typedHandle ?? editingHandle}
              font={draft.font}
              previewBg={previewBg}
              previewDark={previewDark}
              pickerAccent={pickerAccent}
              cover={profile.cover}
              avatar={profile.avatar}
            />
          )}
          {/* あなたのページ: 取得・公開 (取得済みの一覧・編集・削除・新しい @handle)。編集中は公開状態を見出しの下に。 */}
          <div ref={headingRef} className="scroll-mt-4 lg:!mt-0">
            <SectionCard title={t('pageHeading')} headingId="handle-page-heading" icon={AtSign}>
              {/* 編集中: リンク・公開の状態・共有の操作をカードの先頭に 1 か所 (公開した直後にまず使うのは共有)。 */}
              {editingHandle ? (
                <PageLink
                  handle={editingHandle}
                  host={displayHost}
                  publicHandleUrl={publicHandleUrl}
                  relativeUpdatedAt={relativeUpdatedAt}
                  isDirty={isDirty}
                  xShareHref={xShareHref}
                  linkCopy={linkCopy}
                  onShowQr={() => setShowQr(true)}
                />
              ) : null}
              <HandleClaimPanel
                payload={publishPayload}
                missingMethods={!!effectiveReceiver && methods.length === 0}
                publishBlockedReason={inactivePublishedArc ? tb('arcPublishDisabled') : callbackUrlError}
                onEdit={onEditExisting}
                editingHandle={editingHandle}
                expectedUpdatedAt={activeBaseline?.updatedAt}
                isDirty={isDirty}
                // 公開中の内容と同じ (読み込んだ基準があり、変更が無い) なら、更新するものが無い。
                isClean={activeBaseline !== null && !isDirty && !loadedMethodsDiffer}
                host={displayHost}
                onStopEditing={onStopEditing}
                onTargetHandleChange={setTypedHandle}
                canAutoEdit={canAutoEdit}
                barSlots={[mobileBarSlot, desktopBarSlot]}
                onPublished={(snapshot: PublishedHandleSnapshot) => {
                  safeSet(EDITING_HANDLE_KEY, snapshot.handle);
                  setEditingHandle(snapshot.handle);
                  onPublishedHandleChange?.(snapshot.handle);
                  dispatchPublishBaseline({ type: 'published', snapshot });
                  // 今この画面が公開した形なので、食い違いは無い。
                  setLoadedMethodsDiffer(false);
                }}
                onPublishStart={() => {
                  // 新しい @handle の公開: 送る下書きをこのタブだけのものにする (成功すると、この下書きのまま編集に移る)。編集中の
                  // @handle の更新は、もうこのタブだけの下書き。
                  if (editingRef.current === null) holdOwn();
                }}
                onPublishEnd={() => {
                  // 成功は onPublished (編集対象が入る) の後に呼ばれる。編集に移った後は、このタブだけの下書きのまま。新しい
                  // @handle の公開が失敗した (編集に移っていない) ときだけ、新規作成の下書きの同期に戻す。
                  if (editingRef.current === null) releaseOwn();
                }}
                onImageUploadChange={setImageUploadWallet}
                imageUploadBusy={imageBusy}
                draftRevision={{ rendered: draftRevision, latest: draftOperation }}
                draftSettled={settled}
              />
            </SectionCard>
          </div>

          {/* 受け取り: 受取先と受け取る方法は一度決めたら変えないので、要約 + 「設定」(シート)。 */}
          <ReceiveSection
            draft={draft}
            update={update}
            connected={connected}
            onUseConnected={onUseConnected}
            effectiveReceiver={effectiveReceiver}
            methods={methods}
            receiverInline={receiverInline}
            receiveOpen={receiveOpen}
            onOpenSettings={() => setReceiveOpen(true)}
          />
          <ReceiveSettingsSheet
            draft={draft}
            update={update}
            connected={connected}
            onUseConnected={onUseConnected}
            methods={methods}
            open={receiveOpen}
            onClose={() => {
              setReceiveOpen(false);
              // シートで受取先を決めたら、受け取りカードの欄は要約に戻す (同じ欄を 2 か所に出さない)。
              if (effectiveReceiver) setReceiverInline(false);
            }}
          />

          {/* プロフィール: 表示名・ひとこと・アバターは常に。見た目・SNS・リンク・高度な設定は任意なので畳む。 */}
          <ProfileSection
            draft={draft}
            update={update}
            colorValid={colorValid}
            pickerAccent={pickerAccent}
            socialsReorder={socialsReorder}
            linksReorder={linksReorder}
            hasInsecure={hasInsecure}
            invalidThanksUrl={invalidThanksUrl}
            callbackUrlError={callbackUrlError}
            images={images}
          />
        </div>

        <PreviewSection
          hydrated={hydrated}
          previewBg={previewBg}
          previewDark={previewDark}
          previewConfig={previewConfig}
          profile={profile}
          usdcArc={draft.usdcArc}
          capableMethods={capableMethods}
          previewWithChain={previewWithChain}
          desktopBarRef={setDesktopBarSlot}
        />
      </div>

      {/* スマホの公開ボタンの帯 (決済QR・レジの会計バーと同じ見た目・sticky)。 */}
      <div
        ref={setMobileBarSlot}
        className="sticky bottom-14 z-20 -mx-4 border-t border-slate-200/70 bg-white/85 px-4 py-2.5 backdrop-blur-md supports-[backdrop-filter]:bg-white/75 md:bottom-0 lg:hidden print:hidden"
      />

      {/* 編集中 handle のリンク QR (一覧に常時並べると縦長で読みにくいためボタン経由)。 */}
      <LinkQrModal
        open={showQr && editingHandle !== null}
        value={
          editingHandle
            ? origin
              ? `${origin}/@${editingHandle}`
              : `/@${editingHandle}`
            : ''
        }
        title={editingHandle ? `@${editingHandle}` : ''}
        closeLabel={tc('qrClose')}
        onClose={() => setShowQr(false)}
      />
    </div>
  );
}
