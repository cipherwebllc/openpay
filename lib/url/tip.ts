// /tip/[address] クエリ仕様:
//   token   ("jpyc" | "usdc")        必須
//   chain   ChainSlug (任意、規則は /pay と同じ)
//   name    (任意, 表示名 60 文字まで切詰)
//   message (任意, 説明文 200 文字まで切詰)
//   color   (任意, "#rrggbb" 形式)
//   preset  (任意, "100|☕ コーヒー1杯,500,1000|🍰 ケーキ" カンマ区切り、最大 6 件)
//   handle  (任意, @handle。プロフのチップの受取先がこの address と同じときだけ、ヘッダーの丸にプロフのアバターを出す。
//            見た目だけ。読み書きは lib/tipHandle.ts・照会は lib/tipHandleCard.ts。TipParams には入れない)
//
// Tip widget は gas=customer 固定 (preset セマンティクス: クリエイターが preset 額から運営手数料控除後を受け取る、ファンが gas を上乗せ支払い)。
import { isArcTipEnabled } from '../env';
import type { PayMode } from '../fee';
import { getAddress, isAddress, zeroAddress } from 'viem';
import type { Address } from 'viem';
import { removeControlChars } from '../sanitize';
import { isHandleTheme, type HandleTheme } from '../handleThemeKey';
import {
  isJpycChainSlug,
  type ChainSlug,
  type JpycChainSlug,
} from '../chains';
import {
  DEFAULT_CHAIN_FOR_SYMBOL,
  deploymentForSlug,
  isGaslessSupported,
  isValidTokenSymbol,
  symbolHasDeployment,
  type TokenSymbol,
} from '../tokens';
import {
  DECIMAL_PATTERN,
  crossChainAllowed,
  resolveChainSlugParam,
  sanitizeText,
  sanitizeUrl,
  urlFail,
  type SearchParamsLike,
  type UrlError,
} from './shared';

// ---------------------------------------------------------------------------
// /tip/[address] helpers
// ---------------------------------------------------------------------------

export function resolveTipCapability(
  token: TokenSymbol,
  chainSlug: ChainSlug,
):
  | { ok: true; mode: PayMode }
  | { ok: false; reason: 'unsupported-pair' | 'gasless-required' } {
  // 不正な組合せを deployment lookup の例外へ波及させず、URL/settings 共通の拒否結果にする。
  if (!symbolHasDeployment(token, chainSlug)) {
    return { ok: false, reason: 'unsupported-pair' };
  }
  if (isGaslessSupported(deploymentForSlug(token, chainSlug))) {
    return { ok: true, mode: 'gasless' };
  }
  if (token === 'usdc' && chainSlug === 'arc' && isArcTipEnabled()) {
    return { ok: true, mode: 'standard' };
  }
  return { ok: false, reason: 'gasless-required' };
}

export type TipParams = {
  mode: PayMode;
  to: Address;
  token: TokenSymbol;
  // chain slug (PayParams と同じ規則)。省略時は token の default。
  chain?: ChainSlug;
  name?: string;
  message?: string;
  color?: string;
  theme?: HandleTheme;
  presets?: string[];
  // 送信成功時に表示するサンキューメッセージ (200 文字まで)
  thanks?: string;
  // 送信成功時に表示するリンク URL (例: 限定 Discord 招待 / Patreon ページ)
  thanksUrl?: string;
  // 旧 `webhook` (送信成功時に外部 URL へ POST) は退役 (2026-10 user 裁定 R1)。#655 の CSP
  // (connect-src) でブラウザがすべて遮断していた。旧リンクの `webhook=` は parse で読まずに無視する。
  // cross-chain 受信を許可するかの flag (Circle Gateway / CCTP V2 経由)。
  // default true (creator 側で許可、fan が target chain 以外で USDC を持っている
  // 時に TipForm が代替 path を提示する)。false 時のみ URL に `crossChain=false`
  // として出力 (default URL は不変、既存 embed snippet との互換性維持)。
  // USDC のみ意味があり、JPYC では TipForm が無視する。
  crossChain?: boolean;
};

const TIP_NAME_MAX = 60;
const TIP_MESSAGE_MAX = 200;
const TIP_THANKS_MAX = 200;
// preset の最大件数。URL builder/parser と generator UI / settings hook の
// 単一 source of truth (重複定義を避ける)。
export const TIP_PRESET_MAX = 6;
// preset ラベルは Unicode コードポイント単位で最大 12 文字。絵文字の surrogate pair を
// 途中で切らず、URL builder/parser と generator settings が同じ上限を参照する。
export const TIP_PRESET_LABEL_MAX = 12;
// qrcode.react が長い URL で throw しないための Tip 共有 QR 上限。generator と URL 長
// フェンステストで共有し、ラベル追加後もガード内に収まることを固定する。
export const QR_MAX_URL_LEN = 1200;
export const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export type ParsedTipPreset = {
  amount: string;
  label?: string;
};

export function sanitizeTipPresetLabel(
  raw: string,
  options: { trim?: boolean } = {},
): string | undefined {
  // `|` は構文 delimiter のためラベル本文から除去。sanitizeText と同じ制御文字除去・trim
  // を通した後、要件どおり UTF-16 code unit ではなく Unicode code point で切り詰める。
  const withoutDelimiter = raw.replace(/\|/g, '');
  const cleaned =
    options.trim === false
      ? removeControlChars(withoutDelimiter)
      : sanitizeText(withoutDelimiter, withoutDelimiter.length);
  if (!cleaned) return undefined;
  return [...cleaned].slice(0, TIP_PRESET_LABEL_MAX).join('') || undefined;
}

// preset 要素の唯一の構文パーサ。`金額` と additive な `金額|ラベル` を同じ入口で
// 正規化し、TipForm / URL builder / URL parser の解釈ずれを防ぐ。
export function parseTipPreset(
  raw: string,
  options: { trimAmount?: boolean } = {},
): ParsedTipPreset | undefined {
  const separator = raw.indexOf('|');
  const amountRaw = separator === -1 ? raw : raw.slice(0, separator);
  // URL parser は従来どおり前後空白を許容する。builder は trimAmount=false を渡し、
  // 旧 builder が空白付き金額を reject していた挙動を維持する。
  const amount = options.trimAmount === false ? amountRaw : amountRaw.trim();
  if (!DECIMAL_PATTERN.test(amount) || Number(amount) <= 0) return undefined;
  const label =
    separator === -1
      ? undefined
      : sanitizeTipPresetLabel(raw.slice(separator + 1));
  return label ? { amount, label } : { amount };
}

// `,` は URL で候補どうしの区切りなので、ラベルの中では全角にする (`1,500` が 2 つの候補に分かれないように)。入力のたびではなく
// ここで替える: 入力中に替えるとカーソルが末尾へ飛び、保存した設定も書き換わる。
export function formatTipPreset(preset: ParsedTipPreset): string {
  return preset.label ? `${preset.amount}|${preset.label.replace(/,/g, '，')}` : preset.amount;
}

function normalizePresets(
  values: readonly string[],
  options: { trimAmount?: boolean } = {},
): string[] | undefined {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of values) {
    const parsed = parseTipPreset(value, options);
    if (!parsed || seen.has(parsed.amount)) continue;
    seen.add(parsed.amount);
    normalized.push(formatTipPreset(parsed));
    if (normalized.length >= TIP_PRESET_MAX) break;
  }
  return normalized.length > 0 ? normalized : undefined;
}

function sanitizePresets(raw: string): string[] | undefined {
  // カンマ区切り。空白を許容、不正トークンは捨て、上限件数で切る。
  return normalizePresets(raw.split(','));
}

// mode は能力解決で導出し、URL には保存しない。既存 builder caller は指定不要。
type TipLinkParams = Omit<TipParams, 'mode'> & { mode?: PayMode };

export function buildTipPath(params: TipLinkParams): string {
  const sp = new URLSearchParams();
  sp.set('token', params.token);
  if (params.chain && params.chain !== DEFAULT_CHAIN_FOR_SYMBOL[params.token]) {
    sp.set('chain', params.chain);
  }
  if (params.name) {
    const v = sanitizeText(params.name, TIP_NAME_MAX);
    if (v) sp.set('name', v);
  }
  if (params.message) {
    const v = sanitizeText(params.message, TIP_MESSAGE_MAX);
    if (v) sp.set('message', v);
  }
  if (params.color && COLOR_PATTERN.test(params.color)) {
    sp.set('color', params.color.toLowerCase());
  }
  // clean は「テーマ無し=従来描画と完全一致」(lib/handleTheme 設計原則) のため URL には
  // 載せない = 生成 URL を正準・最短に保ち、テーマ導入前の URL と同一形を維持する。
  if (isHandleTheme(params.theme) && params.theme !== 'clean') {
    sp.set('theme', params.theme);
  }
  if (params.presets && params.presets.length > 0) {
    const valid = normalizePresets(params.presets, { trimAmount: false });
    if (valid) sp.set('preset', valid.join(','));
  }
  if (params.thanks) {
    const v = sanitizeText(params.thanks, TIP_THANKS_MAX);
    if (v) sp.set('thanks', v);
  }
  if (params.thanksUrl) {
    const v = sanitizeUrl(params.thanksUrl);
    if (v) sp.set('thanksUrl', v);
  }
  // PayParams と同型: default (undefined / true) は URL に出さず旧 embed と互換、
  // false (= creator が cross-chain 拒否) を明示するときだけ出力。
  // Arc は cross-chain flag OFF のときだけ強制 false (ON なら他チェーン → Arc の forwarding を受ける)。
  if (!crossChainAllowed(params.chain ?? DEFAULT_CHAIN_FOR_SYMBOL[params.token], params.crossChain !== false)) {
    sp.set('crossChain', 'false');
  }
  return `/tip/${params.to}?${sp.toString()}`;
}

export function buildTipUrl(origin: string, params: TipLinkParams): string {
  return `${origin}${buildTipPath(params)}`;
}

export type ParsedTipParams =
  | { ok: true; params: TipParams }
  | { ok: false; error: string; urlError: UrlError };

export function parseTipParams(
  addressParam: string,
  searchParams: SearchParamsLike,
): ParsedTipParams {
  if (!addressParam) {
    return { ok: false, ...urlFail('missingRecipient') };
  }
  if (!isAddress(addressParam)) {
    return { ok: false, ...urlFail('invalidRecipient') };
  }
  const token = searchParams.get('token');
  if (!token || !isValidTokenSymbol(token)) {
    return { ok: false, ...urlFail('invalidToken') };
  }
  const chainRaw = searchParams.get('chain');
  const chainResult = resolveChainSlugParam(chainRaw, token);
  if (!chainResult.ok) {
    return { ok: false, error: chainResult.error, urlError: chainResult.urlError };
  }
  const chainSlug = chainResult.slug;
  const capability = resolveTipCapability(token, chainSlug);
  if (!capability.ok) return {
    ok: false,
    ...urlFail(capability.reason === 'unsupported-pair' ? 'tokenNotOnChain' : 'tipWidgetUnsupported', { token, chain: chainSlug }),
  };

  const name = searchParams.get('name');
  const message = searchParams.get('message');
  const color = searchParams.get('color');
  const theme = searchParams.get('theme');
  const preset = searchParams.get('preset');
  const thanks = searchParams.get('thanks');
  const thanksUrl = searchParams.get('thanksUrl');
  // `webhook=` (退役) は読まない: 配布済みの QR / 埋め込みリンクはエラーにせずそのまま開ける。
  const crossChainRaw = searchParams.get('crossChain');

  const sanitizedColor =
    color && COLOR_PATTERN.test(color) ? color.toLowerCase() : undefined;

  // PayParams と同仕様: 明示的 "false" のみ false、それ以外 (未指定 / "true" /
  // 不明値) は default の true として扱う。既存 embed snippet は影響なし。
  // standard (Arc) でも cross-chain は flag 連動 (crossChainAllowed が Arc の flag を見る)。
  const crossChain = crossChainAllowed(chainSlug, crossChainRaw !== 'false');

  return {
    ok: true,
    params: {
      to: getAddress(addressParam),
      token,
      mode: capability.mode,
      chain: chainSlug,
      name: name ? sanitizeText(name, TIP_NAME_MAX) : undefined,
      message: message ? sanitizeText(message, TIP_MESSAGE_MAX) : undefined,
      color: sanitizedColor,
      ...(isHandleTheme(theme) ? { theme } : {}),
      presets: preset ? sanitizePresets(preset) : undefined,
      thanks: thanks ? sanitizeText(thanks, TIP_THANKS_MAX) : undefined,
      thanksUrl: thanksUrl ? sanitizeUrl(thanksUrl) : undefined,
      crossChain,
    },
  };
}

// ---------------------------------------------------------------------------
// /tip native (POL / KAIA) — ネイティブトークンの応援 (Tip)
// ---------------------------------------------------------------------------
//
// ERC20 (jpyc/usdc) の TipForm とは別系統。ネイティブ送金は approval / relay /
// gasless が無く、送り手が自分のガス (POL/KAIA) を払うだけで OpenPay は徴収も
// 負担もしない。`TokenSymbol` に pol/kaia を足すと deployment/fee 全体へ波及する
// ため、native は token とは独立した別パラメタとして扱う。
//
// URL: /tip/{address}?native=polygon|kaia (&name &message &color &preset)
//   native = チェーン slug (polygon=POL / kaia=KAIA)。native があれば NativeTipForm を
//            描画し、token パラメタは無視する (tip page で分岐)。
export type NativeTipParams = {
  to: Address;
  // ネイティブ POL / KAIA を持つ chain (= JpycChainSlug: polygon | kaia)。
  chain: JpycChainSlug;
  name?: string;
  message?: string;
  color?: string;
  presets?: string[];
};

export type ParsedNativeTipParams =
  | { ok: true; params: NativeTipParams }
  | { ok: false; error: string; urlError: UrlError };

export function parseNativeTipParams(
  addressParam: string,
  searchParams: SearchParamsLike,
): ParsedNativeTipParams {
  // ゼロアドレスは不正な宛先と同じ扱いにする。ネイティブ通貨の送金は宛先が誰のものでなくても成立し、送った額は
  // 誰にも取り出せない (ERC-20 はトークンの契約が revert するので、parseTipParams には同じ検査を置かない)。
  if (!addressParam || !isAddress(addressParam) || addressParam.toLowerCase() === zeroAddress) {
    return { ok: false, ...urlFail('invalidRecipient') };
  }
  const native = searchParams.get('native');
  if (!native || !isJpycChainSlug(native)) {
    return { ok: false, ...urlFail('invalidNative') };
  }
  const name = searchParams.get('name');
  const message = searchParams.get('message');
  const color = searchParams.get('color');
  const preset = searchParams.get('preset');
  const nativePresets = preset
    ? sanitizePresets(preset)?.map((entry) => parseTipPreset(entry)!.amount)
    : undefined;
  const sanitizedColor =
    color && COLOR_PATTERN.test(color) ? color.toLowerCase() : undefined;
  return {
    ok: true,
    params: {
      to: getAddress(addressParam),
      chain: native,
      name: name ? sanitizeText(name, TIP_NAME_MAX) : undefined,
      message: message ? sanitizeText(message, TIP_MESSAGE_MAX) : undefined,
      color: sanitizedColor,
      // ラベル UI は ERC20 TipForm 専用。native は従来の金額配列へ明示的に落とす。
      presets: nativePresets,
    },
  };
}

// 通貨ごとの既定 preset (URL に preset 指定がない時に使う)。
// tip 文脈で違和感のない常用額レンジを起点に置く。クリエイターは
// TipEmbedGenerator で任意の preset を上書き可能、ファンも custom amount で
// 100 JPYC / 1 USDC のようなカジュアル tip を送れる。
export const DEFAULT_TIP_PRESETS: Record<TokenSymbol, string[]> = {
  jpyc: ['300', '1000', '3000'],
  usdc: ['5', '20', '50'],
};
