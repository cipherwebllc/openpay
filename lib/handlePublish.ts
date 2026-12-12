// @handle ビルダーの公開 payload と、その公開済み baseline を扱う純関数。
// publish 送信・dirty 比較は必ず buildPublishPayload の同じ正規形を使い、UI 側に
// trim/filter の別実装を作らない。React / fetch / localStorage には依存しない。

import { getAddress, isAddress } from 'viem';
import type { HandleProfileDraft } from '@/lib/handleProfileDraft';
import {
  isHandleEmbedUrl,
  isHandleFont,
  isHandleLinkLayout,
  MAX_LINK_IMAGE_URL_LEN,
  MAX_PROFILE_EMBEDS,
  MAX_PROFILE_LINKS,
  MAX_SOCIAL_LINKS,
  type HandleLink,
  type HandleProfile,
  type HandleReceiveMethod,
  type HandleTipConfigUpdate,
} from '@/lib/handle';
import { COLOR_PATTERN, DECIMAL_PATTERN, TIP_PRESET_MAX, resolveTipCapability } from '@/lib/url';
import { crossChainAllowed } from '@/lib/url/shared';
import { isHttpsUrl } from '@/lib/typeGuards';

export interface HandlePublishPayload {
  config: HandleTipConfigUpdate;
  profile: HandleProfile;
}

export interface BuildPublishPayloadOptions {
  /** ENS 解決後または生 0x 入力の受取先。未解決なら null。 */
  receiver: string | null;
  enableJpycAvalanche: boolean;
  arcTip?: boolean;
}

export function buildPublishProfile(draft: HandleProfileDraft): HandleProfile {
  let featuredTaken = false;
  let embedCount = 0;
  const links: HandleLink[] = [];
  for (const entry of draft.links) {
    if (links.length >= MAX_PROFILE_LINKS) break;
    const label = entry.label.trim();
    if (entry.kind === 'heading') {
      if (!label) continue;
      // JSON.stringify の canonical キー順を {kind,label,emoji} に固定する。
      const heading: HandleLink = { kind: 'heading', label };
      const emoji = entry.emoji?.trim();
      if (emoji) heading.emoji = emoji;
      links.push(heading);
      continue;
    }
    const url = entry.url.trim();
    if (!label || !isHttpsUrl(url)) continue;
    const link: HandleLink = { label, url };
    const emoji = entry.emoji?.trim();
    if (emoji) link.emoji = emoji;
    const imageUrl = entry.imageUrl?.trim();
    if (
      imageUrl &&
      imageUrl.length <= MAX_LINK_IMAGE_URL_LEN &&
      isHttpsUrl(imageUrl)
    ) {
      link.imageUrl = imageUrl;
    }
    if (entry.featured && !featuredTaken) {
      link.featured = true;
      featuredTaken = true;
    }
    if (
      entry.embed === true &&
      embedCount < MAX_PROFILE_EMBEDS &&
      isHandleEmbedUrl(url)
    ) {
      link.embed = true;
      embedCount += 1;
    }
    links.push(link);
  }

  const socials = draft.socials
    .map((entry) => entry.trim())
    .filter((entry) => isHttpsUrl(entry))
    .slice(0, MAX_SOCIAL_LINKS);
  const avatar = draft.avatar.trim();
  const cover = draft.cover.trim();

  // キー順も従来の Builder インライン実装と一致させる。JSON.stringify 時に undefined は
  // 省略されるため、publish request のバイト列を変更しない。
  return {
    bio: draft.bio.trim() || undefined,
    avatar: avatar && isHttpsUrl(avatar) ? avatar : undefined,
    cover: cover && isHttpsUrl(cover) ? cover : undefined,
    socials: socials.length > 0 ? socials : undefined,
    links: links.length > 0 ? links : undefined,
    theme: draft.theme,
    ...(isHandleFont(draft.font) && draft.font !== 'sans' ? { font: draft.font } : {}),
    ...(isHandleLinkLayout(draft.linkLayout) && draft.linkLayout !== 'list' ? { linkLayout: draft.linkLayout } : {}),
  };
}

export function buildPublishMethods(
  draft: HandleProfileDraft,
  options: { enableJpycAvalanche: boolean; arcTip?: boolean },
): HandleReceiveMethod[] {
  const { enableJpycAvalanche } = options;
  const methods: HandleReceiveMethod[] = [];
  if (draft.jpycPolygon) methods.push({ token: 'jpyc', chain: 'polygon' });
  if (draft.jpycKaia) methods.push({ token: 'jpyc', chain: 'kaia' });
  if (enableJpycAvalanche && draft.jpycAvalanche) {
    methods.push({ token: 'jpyc', chain: 'avalanche' });
  }
  // USDC は Base 固定 (2026-08-17 復活・user 決定)。crossChain: true は旧レコードと同形で、
  // 支払者が他チェーンの USDC からでも CCTP 経由で応援できる (着金は常に Base の同一アドレス)。
  if (draft.usdcBase) {
    methods.push({ token: 'usdc', chain: 'base', crossChain: true });
  }
  // 無効化された公開済み Arc を silently drop しない。資格検証は公開直前で全件行う。
  // Arc の cross-chain (他チェーン → Arc の forwarding) は flag 連動。OFF なら false で公開する。
  if (draft.usdcArc) methods.push({ token: 'usdc', chain: 'arc', crossChain: crossChainAllowed('arc') });
  return methods.map((method) => {
    const capability = resolveTipCapability(method.token, method.chain);
    // 無効な保存済み方法を drop すると再公開で消失する。保持し、公開直前の全件検証で止める。
    if (!capability.ok) return method;
    return capability.mode === 'standard' ? { ...method, crossChain: crossChainAllowed(method.chain) } : method;
  });
}

/**
 * Builder の生 draft を publish request と dirty 比較で共有する canonical payload にする。
 * 受取先未解決または受取方法 0 件は publish 不可なので null。
 */
export function buildPublishPayload(
  draft: HandleProfileDraft,
  options: BuildPublishPayloadOptions,
): HandlePublishPayload | null {
  if (!options.receiver || !isAddress(options.receiver)) return null;

  const methods = buildPublishMethods(draft, options);
  if (methods.length === 0) return null;

  const presets = draft.presetsJpyc
    .map((entry) => entry.trim())
    .filter((entry) => DECIMAL_PATTERN.test(entry) && Number(entry) > 0)
    .slice(0, TIP_PRESET_MAX);

  // config/profile のキー順は旧 publish body と同一。これを変更すると意味が同じでも
  // request body のバイト列が変わるため、tests/lib/handlePublish.test.ts で固定する。
  return {
    config: {
      to: getAddress(options.receiver),
      name: draft.name.trim() || undefined,
      color: COLOR_PATTERN.test(draft.color) ? draft.color : undefined,
      theme: draft.theme,
      methods,
      presets: { jpyc: presets },
      // 未編集の旧 draft は省略のまま保持し、フォームで空にした値は null として送る。
      ...(draft.message !== undefined ? { message: draft.message.trim() || null } : {}),
      ...(draft.thanks !== undefined ? { thanks: draft.thanks.trim() || null } : {}),
      ...(draft.thanksUrl !== undefined ? { thanksUrl: draft.thanksUrl.trim() || null } : {}),
    },
    profile: buildPublishProfile(draft),
  };
}

export function hasDroppedProfileUrl(draft: HandleProfileDraft): boolean {
  const avatar = draft.avatar.trim();
  const cover = draft.cover.trim();
  return (
    (!!avatar && !isHttpsUrl(avatar)) ||
    (!!cover && !isHttpsUrl(cover)) ||
    draft.socials.some((entry) => {
      const value = entry.trim();
      return !!value && !isHttpsUrl(value);
    }) ||
    draft.links.some((entry) => {
      if (entry.kind === 'heading') return false;
      const value = entry.url.trim();
      const imageUrl = entry.imageUrl?.trim() ?? '';
      return (
        (!!value && !isHttpsUrl(value)) ||
        (!!imageUrl && !isHttpsUrl(imageUrl))
      );
    })
  );
}

export interface PublishedHandleSnapshot {
  handle: string;
  /**
   * 公開中の内容を、この画面が公開する形に組んだもの (下書きと比べる相手)。読み込んだ記録をこの画面の形に組めない
   * (この画面で表せない受け取る方法だけ・API で作った USDC の Polygon だけ等) ときは null。そのときも updatedAt は持つ。
   */
  payload: HandlePublishPayload | null;
  /** GET/POST /api/handle が返した保存済み record の版。client clock で生成しない。 */
  updatedAt: number;
}

export interface HandlePublishBaselineState {
  baseline: PublishedHandleSnapshot | null;
}

export const EMPTY_HANDLE_PUBLISH_BASELINE: HandlePublishBaselineState = {
  baseline: null,
};

export type HandlePublishBaselineAction =
  | { type: 'loaded'; snapshot: PublishedHandleSnapshot }
  | { type: 'published'; snapshot: PublishedHandleSnapshot }
  | { type: 'discarded' };

export function handlePublishBaselineReducer(
  state: HandlePublishBaselineState,
  action: HandlePublishBaselineAction,
): HandlePublishBaselineState {
  switch (action.type) {
    case 'loaded':
    case 'published':
      return { baseline: action.snapshot };
    case 'discarded':
      return state.baseline === null ? state : EMPTY_HANDLE_PUBLISH_BASELINE;
  }
}

export function publishPayloadsEqual(
  left: HandlePublishPayload,
  right: HandlePublishPayload,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function hasUnpublishedHandleChanges(
  state: HandlePublishBaselineState,
  editingHandle: string | null,
  currentPayload: HandlePublishPayload | null,
): boolean {
  const baseline = state.baseline;
  if (!baseline || baseline.handle !== editingHandle) return false;
  // 組めない記録 (この画面で表せない内容) は、この画面が組める公開の内容と必ず違う。組める下書きになったら未公開の変更。
  if (!baseline.payload) return currentPayload !== null;
  return !currentPayload || !publishPayloadsEqual(baseline.payload, currentPayload);
}

export interface RelativePublishedTime {
  dateTime: string;
  label: string;
}

/** Intl.RelativeTimeFormat だけで updatedAt を短い相対時刻へ変換する。 */
export function formatPublishedRelativeTime(
  updatedAt: number | undefined,
  locale: string,
  now = Date.now(),
): RelativePublishedTime | null {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return null;

  const seconds = (updatedAt - now) / 1_000;
  const absoluteSeconds = Math.abs(seconds);
  let divisor = 1;
  let unit: Intl.RelativeTimeFormatUnit = 'second';
  if (absoluteSeconds >= 365 * 24 * 60 * 60) {
    divisor = 365 * 24 * 60 * 60;
    unit = 'year';
  } else if (absoluteSeconds >= 30 * 24 * 60 * 60) {
    divisor = 30 * 24 * 60 * 60;
    unit = 'month';
  } else if (absoluteSeconds >= 24 * 60 * 60) {
    divisor = 24 * 60 * 60;
    unit = 'day';
  } else if (absoluteSeconds >= 60 * 60) {
    divisor = 60 * 60;
    unit = 'hour';
  } else if (absoluteSeconds >= 60) {
    divisor = 60;
    unit = 'minute';
  }

  return {
    dateTime: date.toISOString(),
    label: new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
      Math.round(seconds / divisor),
      unit,
    ),
  };
}
