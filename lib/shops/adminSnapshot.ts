import 'server-only';

// 運営の画面 (/admin/shops) の一覧: AI 向けのお店の検索の掲載の枠と、運営が外した掲載 (外部の監査 M-05)。
// handle の record は読まない: record は最大 256 KiB で、500 件を MGET すると最悪 128 MB になり、攻撃者が大きい
// record で枠を埋めると運営の一覧が読めなくなる (片づけられなくなる)。summary と印だけで作る。
// 枠と印と記録は 1 本の読み取りの EVAL で同じ時点に読む (EVAL 1 + 3)。別々に読むと、読む間に外す操作が挟まったとき
// 有効な印を「別の持ち主の古い印 (currentlyListed)」と取り違えて運営に見せるため。summary は後から MGET (1)。

import {
  AGENT_SHOP_DELISTED_KEY,
  AGENT_SHOP_DELISTED_META_KEY,
  AGENT_SHOP_DELIST_REASONS,
  AGENT_SHOP_INDEX_KEY,
  AGENT_SHOP_INDEX_MAX,
  agentShopSummaryKey,
  type AgentShopDelistReason,
} from '@/lib/handleStore';
import { kvEval, kvMget } from '@/lib/kv';
import { parseShopSummary } from '@/lib/shops/query';

export type AdminListedShop = {
  handle: string;
  /** summary が無い・読めないときは null (検索には出ないが枠は使っている)。 */
  name: string | null;
  itemCount?: number;
  minPrice?: string;
  maxPrice?: string;
  updatedAt?: number;
};

export type AdminDelistedShop = {
  handle: string;
  /** 外したときの持ち主 (小文字)。運営にだけ返す。 */
  owner: string;
  /** 記録が無い・壊れているときは null (印の hash を正とし、一覧を 503 にしない)。 */
  at: number | null;
  by: string | null;
  reason: AgentShopDelistReason | null;
  note: string | null;
  /** 今の枠に居るか。居るなら、その印は手放された後に別の持ち主が取った handle の古い印。 */
  currentlyListed: boolean;
};

export type AdminShopsSnapshot = {
  max: number;
  /** 枠の list の長さそのまま (重複も数える = Lua の満杯の判定と同じ数)。 */
  count: number;
  /** 枠の順 (新しく保存した順)・重複は 1 行に。 */
  listed: AdminListedShop[];
  /** 外した日時の新しい順 (日時の分からないものは最後)。 */
  delisted: AdminDelistedShop[];
};

type DelistMeta = { at: number | null; by: string | null; reason: AgentShopDelistReason | null; note: string | null };
const NO_META: DelistMeta = { at: null, by: null, reason: null, note: null };

function parseDelistMeta(raw: string | undefined): DelistMeta {
  if (typeof raw !== 'string') return NO_META;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return NO_META;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return NO_META;
  const record = value as Record<string, unknown>;
  return {
    at: typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : null,
    by: typeof record.by === 'string' ? record.by : null,
    reason: AGENT_SHOP_DELIST_REASONS.includes(record.reason as AgentShopDelistReason)
      ? (record.reason as AgentShopDelistReason)
      : null,
    note: typeof record.note === 'string' ? record.note : null,
  };
}

// 読むだけ (書かない)。戻り = { 枠の list・印の hash (平たい配列)・記録の hash (平たい配列) }。
const READ_LISTING_STATE =
  "return {redis.call('LRANGE',KEYS[1],0,-1),redis.call('HGETALL',KEYS[2]),redis.call('HGETALL',KEYS[3])}";

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

// HGETALL の平たい配列 (field と値を交互) → Map。長さが奇数なら null (対応を取り違えて読ませない)。
function flatHash(value: string[]): Map<string, string> | null {
  if (value.length % 2 !== 0) return null;
  const map = new Map<string, string>();
  for (let i = 0; i < value.length; i += 2) map.set(value[i], value[i + 1]);
  return map;
}

/** KV を読めないときは null (空の一覧に見せない)。 */
export async function readAdminShopsSnapshot(): Promise<AdminShopsSnapshot | null> {
  const state = await kvEval<unknown>(
    READ_LISTING_STATE,
    [AGENT_SHOP_INDEX_KEY, AGENT_SHOP_DELISTED_KEY, AGENT_SHOP_DELISTED_META_KEY],
    [],
  );
  if (!state.ok || !Array.isArray(state.value) || state.value.length !== 3) return null;
  const [rawIndex, rawMarks, rawMetas] = state.value as unknown[];
  if (!isStringArray(rawIndex) || !isStringArray(rawMarks) || !isStringArray(rawMetas)) return null;
  const marks = flatHash(rawMarks);
  const metas = flatHash(rawMetas);
  if (!marks || !metas) return null;
  const handles = [...new Set(rawIndex)];
  // 枠が空なら MGET を送らない (kvMget が 0 件で返す)。
  const summaries = await kvMget(handles.map(agentShopSummaryKey));
  if (!summaries.ok) return null;

  const listedSet = new Set(handles);
  const listed: AdminListedShop[] = handles.map((handle, i) => {
    const summary = parseShopSummary(summaries.value[i]);
    if (!summary || summary.handle !== handle) return { handle, name: null };
    return {
      handle,
      name: summary.name,
      itemCount: summary.menu.itemCount,
      minPrice: summary.menu.minPrice,
      maxPrice: summary.menu.maxPrice,
      updatedAt: summary.updatedAt,
    };
  });

  const delisted: AdminDelistedShop[] = [...marks].map(([handle, owner]) => ({
    handle,
    owner,
    ...parseDelistMeta(metas.get(handle)),
    currentlyListed: listedSet.has(handle),
  }));
  delisted.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.handle.localeCompare(b.handle));

  return { max: AGENT_SHOP_INDEX_MAX, count: rawIndex.length, listed, delisted };
}
