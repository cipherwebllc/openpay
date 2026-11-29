import 'server-only';

// 運営の画面 (/admin/shops) の一覧: AI 向けのお店の検索の掲載の枠と、運営が外した掲載 (外部の監査 M-05)。
// handle の record は読まない: record は最大 256 KiB で、500 件を MGET すると最悪 128 MB になり、攻撃者が大きい
// record で枠を埋めると運営の一覧が読めなくなる (片づけられなくなる)。summary と印だけで作る (4 コマンド)。

import {
  AGENT_SHOP_DELISTED_KEY,
  AGENT_SHOP_DELISTED_META_KEY,
  AGENT_SHOP_DELIST_REASONS,
  AGENT_SHOP_INDEX_KEY,
  AGENT_SHOP_INDEX_MAX,
  agentShopSummaryKey,
  type AgentShopDelistReason,
} from '@/lib/handleStore';
import { kvHgetall, kvLrange, kvMget } from '@/lib/kv';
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

/** KV を読めないときは null (空の一覧に見せない)。 */
export async function readAdminShopsSnapshot(): Promise<AdminShopsSnapshot | null> {
  const index = await kvLrange(AGENT_SHOP_INDEX_KEY, 0, -1);
  if (!index.ok) return null;
  const handles = [...new Set(index.value)];
  // 枠が空なら MGET を送らない (kvMget が 0 件で返す)。
  const summaries = await kvMget(handles.map(agentShopSummaryKey));
  if (!summaries.ok) return null;
  const [marks, metas] = await Promise.all([
    kvHgetall(AGENT_SHOP_DELISTED_KEY),
    kvHgetall(AGENT_SHOP_DELISTED_META_KEY),
  ]);
  if (!marks.ok || !metas.ok) return null;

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

  const delisted: AdminDelistedShop[] = [...marks.value].map(([handle, owner]) => ({
    handle,
    owner,
    ...parseDelistMeta(metas.value.get(handle)),
    currentlyListed: listedSet.has(handle),
  }));
  delisted.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.handle.localeCompare(b.handle));

  return { max: AGENT_SHOP_INDEX_MAX, count: index.value.length, listed, delisted };
}
