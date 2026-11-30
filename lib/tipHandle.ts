// チップのリンク (/[locale]/tip/[address]) の `handle=` (任意)。ブラウザと server の両方で使う。
//
// `handle=<@handle>` を付けたリンクは、その @handle のプロフのチップの受取先がリンクの受取先 (URL の address) と
// 同じときだけ、ヘッダーの丸にプロフのアバターを出す (照会と照合は server 専用の lib/tipHandleCard.ts)。見た目だけで、
// 送る先・金額・送信には使わない。
//
// `handle` は TipParams に入れない: TipParams は送る先・通貨・金額の材料で、tipParamsToConfig 経由で @handle の保存の
// config にも流れる型。見た目だけの照会の鍵を混ぜない。lib/url/tip.ts (parseTipParams / buildTipPath) の出力も
// 変えない (handle= の無いリンク・既存の埋め込みは一字一句今と同じ)。lib/url/* からこの module を import しない
// (`@/lib/handle` は `@/lib/url` を import しているので、逆向きは循環する)。
import { isValidHandleFormat, normalizeHandle } from '@/lib/handle';
import type { SearchParamsLike } from '@/lib/url';

export const TIP_HANDLE_PARAM = 'handle';

/**
 * URL の `handle=` を正規化して返す。無い・形式が違う (英小文字・数字・_ の 3〜30 字でない) ときは undefined。
 * 形式の違う値はエラーにせず無視する (color・theme と同じ扱い・リンクは今までどおり開く・照会もしない)。
 * 予約語は弾かない (今の /@handle のページと同じ扱い)。
 */
export function parseTipHandleParam(searchParams: SearchParamsLike): string | undefined {
  const raw = searchParams.get(TIP_HANDLE_PARAM);
  if (raw === null) return undefined;
  const handle = normalizeHandle(raw);
  return isValidHandleFormat(handle) ? handle : undefined;
}

/**
 * 作った URL の末尾に `handle=<handle>` を足す (作る画面が、確かめて一致したときだけ使う)。handle は正規化して形式を
 * 見る。無い・形式が違う・URL が空のときは引数の文字列をそのまま返す (handle= を付けない)。区切りは URL に `?` が
 * あれば `&`、無ければ `?` (今の buildTipUrl は常に `?token=` を持つので `&handle=`)。handle は [a-z0-9_] だけなので
 * エンコードは要らない。
 */
export function withTipHandle(tipUrl: string, rawHandle: string | undefined): string {
  if (!tipUrl || !rawHandle) return tipUrl;
  const handle = normalizeHandle(rawHandle);
  if (!isValidHandleFormat(handle)) return tipUrl;
  return `${tipUrl}${tipUrl.includes('?') ? '&' : '?'}${TIP_HANDLE_PARAM}=${handle}`;
}

/** 作る画面の確かめ (GET /api/handle/{handle}/tip-card?to=) の応答。一致したときだけ名前とアバターを返す。 */
export type TipHandleCardResponse =
  | { ok: true; status: 'match'; name?: string; avatar?: string }
  | { ok: true; status: 'mismatch' }
  | { ok: true; status: 'not_found' }
  | { ok: false; error: 'not_found' | 'invalid_handle' | 'invalid_to' | 'unavailable' };

export function tipHandleCardPath(handle: string, to: string): string {
  return `/api/handle/${encodeURIComponent(handle)}/tip-card?to=${encodeURIComponent(to)}`;
}
