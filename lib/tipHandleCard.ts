import 'server-only';
// チップのリンクの `handle=` (lib/tipHandle.ts) の照会と照合。@handle の記録から小さい写し (受取先・アバター・名前) を作り、
// handle ごとに共有キャッシュ (Vercel Data Cache・unstable_cache) に 1 時間ためる。
//
// - KV の読みを表示の回数でなく handle の数に比例させる (Upstash の予算・月 45 万の線)。同じ handle のリンクは何回
//   表示されても、1 時間に 1 回ほどしか KV を読まない (目安の下限: Data Cache の追い出しや無効化の直後の同時の表示で
//   増えることはある)。handle= の無いリンクは、ここを一切通らない (KV もキャッシュも 0)。
// - プロフが無い ({ found: false }) もためる (消えた handle を指す埋め込みが、表示のたびに KV を読まないように)。
//   KV の失敗はためない (例外で unstable_cache を抜け、次の表示でまた試す・storeListingCache と同じ型)。
// - 持ち主がプロフを保存・解放したら (POST /api/handle の created・updated と DELETE の released)、
//   invalidateTipHandleCard でその handle の写しを捨てる (次の表示で読み直す)。運営が Upstash で記録を直接直した・
//   消したときは、1 時間を過ぎた後の**最初の 1 回の表示まで**前の写しが出る (unstable_cache は期限切れの値をそのまま
//   返して裏で読み直す・見られていない handle なら何日後でも)。消すときは docs/DEPLOY_CHECKLIST.md §20.5 の手順で。
// - 写しの形を変えるときはキーの v1 を上げる (Data Cache はデプロイをまたいで残る)。
// - 運営の掲載外し (AI エージェント検索・M-05) は見ない: 外しても /@handle のページはそのまま使える約束なので、
//   チップのリンクのアバターも /@handle のページと同じく出す。
import { unstable_cache, revalidateTag } from 'next/cache';
import { after } from 'next/server';
import { isAddress } from 'viem';
import { env } from '@/lib/env';
import { isValidHandleFormat, normalizeHandle } from '@/lib/handle';
import { resolveHandle } from '@/lib/handleStore';
import { warnThrottled } from '@/lib/warnThrottle';

export const TIP_HANDLE_CARD_REVALIDATE_SEC = 3600;
/** 値が無いときの照会を打ち切る時間。kvGet の上限 (5 秒) より短くする。 */
export const TIP_HANDLE_CARD_WAIT_MS = 1500;
export const TIP_HANDLE_CARD_CACHE_KEY = 'tip-handle-card:v1';

export function tipHandleCardTag(handle: string): string {
  return `tip-handle-card:${handle}`;
}

/** キャッシュに入れる写し。owner・bio・リンク・お店の設定などは入れない (1 件 1 KB 未満)。 */
export type TipHandleCard =
  | { found: true; to: string; avatar?: string; name?: string }
  | { found: false };

export type TipHandleMatch =
  | { status: 'match'; avatar?: string; name?: string }
  | { status: 'mismatch' }
  | { status: 'not_found' };

class TipHandleCardUnavailable extends Error {}

async function loadTipHandleCard(handle: string): Promise<TipHandleCard> {
  const resolved = await resolveHandle(handle);
  if (!resolved.ok) throw new TipHandleCardUnavailable();
  const record = resolved.record;
  if (!record) return { found: false };
  // to は保存時に getAddress を通った checksum。比べるときは小文字どうし。
  const card: { found: true; to: string; avatar?: string; name?: string } = {
    found: true,
    to: record.config.to.toLowerCase(),
  };
  // profile.avatar は読むとき (parseHandleRecord の isHttpsUrl) に https (大文字の HTTPS:// も含む)・512 字以内だけが残る。
  // 解いた形 (URL.href) で写す: `https:cdn.example/a.png` (// なし) も検証を通るが、そのまま <img src> に渡すと
  // このページからの相対の path に解かれる。
  const avatar = record.profile?.avatar;
  if (avatar) card.avatar = new URL(avatar).href;
  const name = record.config.name?.trim();
  if (name) card.name = name;
  return card;
}

function cachedTipHandleCard(handle: string): Promise<TipHandleCard> {
  return unstable_cache(() => loadTipHandleCard(handle), [TIP_HANDLE_CARD_CACHE_KEY, handle], {
    revalidate: TIP_HANDLE_CARD_REVALIDATE_SEC,
    tags: [tipHandleCardTag(handle)],
  })();
}

/**
 * handle の写し。形式の違う handle・KV の失敗・キャッシュの失敗はすべて 'unavailable' (reject しない)。
 * 何の波及を断つか: アバターの照会 (付帯) の失敗を、チップのページ (お金を送る入口) と作る画面に波及させない。
 */
export async function readTipHandleCard(rawHandle: string): Promise<TipHandleCard | 'unavailable'> {
  const handle = normalizeHandle(rawHandle);
  if (!isValidHandleFormat(handle)) return 'unavailable';
  try {
    return await cachedTipHandleCard(handle);
  } catch (error) {
    warnThrottled('tip.handle_card.unavailable', {
      reason: error instanceof TipHandleCardUnavailable ? 'kv' : 'cache',
    });
    return 'unavailable';
  }
}

/**
 * handle の写しと受取先 (to) を照合する。チップのページと作る画面の確かめ (API) が共有する唯一の照合。
 * 一致したときだけアバターと名前を返す (違うときに記録の受取先は返さない)。to が address でなければ mismatch。
 */
export async function matchTipHandleCard(
  rawHandle: string,
  to: string,
): Promise<TipHandleMatch | 'unavailable'> {
  const card = await readTipHandleCard(rawHandle);
  if (card === 'unavailable') return 'unavailable';
  if (!card.found) return { status: 'not_found' };
  if (!isAddress(to, { strict: false }) || card.to !== to.toLowerCase()) {
    return { status: 'mismatch' };
  }
  return {
    status: 'match',
    ...(card.avatar ? { avatar: card.avatar } : {}),
    ...(card.name ? { name: card.name } : {}),
  };
}

/**
 * チップのページ用: 一致したときのアバター (https) だけを返す。それ以外 (不一致・無い・失敗・遅い・flag OFF) は undefined
 * (= TipForm は頭文字の丸)。reject しない。
 * 値が無いときの照会は TIP_HANDLE_CARD_WAIT_MS で打ち切る。何の波及を断つか: アバターの照会 (付帯) の遅れを、
 * チップのページ (お金を送る入口) の表示に波及させない。打ち切った読みがキャッシュに入るとは限らない
 * (応答の後に関数が止まり得る・次の表示でまた試す)。
 */
export async function tipHandleAvatarFor(handle: string, to: string): Promise<string | undefined> {
  if (!env.enableHandles) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), TIP_HANDLE_CARD_WAIT_MS);
  });
  try {
    const result = await Promise.race([matchTipHandleCard(handle, to), timeout]);
    if (result === 'timeout' || result === 'unavailable') return undefined;
    return result.status === 'match' ? result.avatar : undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 持ち主がプロフを保存・解放した後に、その handle の写しを捨てる (次の表示で読み直す)。throw しない。
 * 何の波及を断つか: キャッシュの無効化 (付帯) の失敗を、プロフの保存・解放 (本体) の応答に波及させない。
 * - route の中で revalidateTag を直接呼ぶと、Next は応答の本文を送り終える前にタグの無効化を待つ (応答の書き込みの
 *   waitUntil)。無効化が失敗すると、KV の保存は成功しているのに応答が途中で切れる。そこで after() に入れて、
 *   応答を閉じた後に呼ぶ (after の中の revalidateTag は Next が callback の後にまとめて実行する・
 *   next/dist/server/after/after-context.js の runCallbacks)。その失敗は Next が記録し、応答には届かない。
 * - 失敗したときは、1 時間を過ぎた後の最初の 1 回の表示まで前の写しが出て、その次から直る。
 */
export function invalidateTipHandleCard(rawHandle: string): void {
  const handle = normalizeHandle(rawHandle);
  if (!isValidHandleFormat(handle)) return;
  try {
    after(() => {
      revalidateTag(tipHandleCardTag(handle));
    });
  } catch {
    // after() は request の外 (テスト・スクリプト) では throw する。保存・解放の応答には波及させない。
    warnThrottled('tip.handle_card.invalidate_failed');
  }
}
