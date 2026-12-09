import 'server-only';

import { createHash } from 'node:crypto';
import { kvLrange } from '@/lib/kv';
import type { SettleLedgerEntry, SettleLedgerSource } from '@/lib/x402/settleLedger';
import { normalizeAgentAddress } from './purchaseAddress';

// 索引の導入日 = B-1 (#554) の本番デプロイ日を **UTC** で (行の `at` は UTC の ISO)。JST の日付で書くと、
// JST 0〜9 時の購入が「導入日より前」と判定されて一覧から消える (2026-09-23 05:00 JST に実機で発覚)。
export const AGENT_PURCHASES_SINCE = '2026-09-22';
export const AGENT_PURCHASES_MAX = 200;
const ORIGINS = {
  'usdc-vanilla': 'first-party',
  'usdc-dual-rail': 'listed',
  'jpyc-facilitator': 'claimed',
} as const;

export type PurchaseItem = Pick<SettleLedgerEntry, 'at' | 'source' | 'network' | 'asset' | 'amount' | 'fee' | 'tx'> & {
  resource: { host: string | null; path: string | null; pathTag?: string };
  resourceOrigin: 'first-party' | 'listed' | 'claimed';
};

// Same URL projection as MCP history.urlFields: query/fragment never leave storage.
// A row for a per-job URL (reviewed path rule) stores the URL with its job ID cut short, plus the tag
// computed from the full pathname before the cut (lib/x402/settleLedger.ts). Hashing the stored URL
// would give a tag that no longer matches the buyer's local history, and the same tag for every job
// sharing those first characters, so the stored tag is used when the row has one.
function resourceFields(resource: string, storedPathTag: unknown): PurchaseItem['resource'] {
  try {
    const parsed = new URL(resource);
    if (!parsed.hostname) return { host: null, path: null };
    return {
      host: parsed.hostname.slice(0, 253),
      path: parsed.hostname === 'open-pay.jp' ? parsed.pathname.slice(0, 512) : null,
      ...(parsed.hostname === 'open-pay.jp' ? {} : {
        pathTag: typeof storedPathTag === 'string' && /^[0-9a-f]{8}$/.test(storedPathTag)
          ? storedPathTag
          : createHash('sha256').update(parsed.pathname).digest('hex').slice(0, 8),
      }),
    };
  } catch {
    // An invalid recorded URL must not expose its raw value or hide other purchases.
    return { host: null, path: null };
  }
}

function parsePurchase(raw: string, address: string): PurchaseItem | null {
  try {
    const row = JSON.parse(raw);
    if (!row || normalizeAgentAddress(row.payer) !== address || typeof row.at !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T/.test(row.at) || !Number.isFinite(Date.parse(row.at)) ||
        typeof row.source !== 'string' || !Object.hasOwn(ORIGINS, row.source) || typeof row.network !== 'string' ||
        (row.asset !== 'USDC' && row.asset !== 'JPYC') || typeof row.resource !== 'string' ||
        typeof row.amount !== 'string' || !/^\d+(?:\.\d+)?$/.test(row.amount) ||
        (row.fee !== undefined && (typeof row.fee !== 'string' || !/^\d+(?:\.\d+)?$/.test(row.fee))) ||
        (row.tx !== null && typeof row.tx !== 'string')) return null;
    // Explicit projection: neither payTo nor arbitrary stored fields reach the caller.
    return {
      at: row.at, source: row.source, network: row.network, asset: row.asset, amount: row.amount,
      ...(row.fee === undefined ? {} : { fee: row.fee }),
      resource: resourceFields(row.resource, row.pathTag), resourceOrigin: ORIGINS[row.source as SettleLedgerSource], tx: row.tx,
    };
  } catch {
    // Corrupt/partial rows are ancillary hints; they must not break the remaining history.
    return null;
  }
}

export async function readPayerPurchases(address: string): Promise<
  { ok: true; since: string; items: PurchaseItem[]; truncated: boolean } | { ok: false; reason: 'storage_error' }
> {
  const normalized = normalizeAgentAddress(address);
  if (!normalized) return { ok: false, reason: 'storage_error' };
  try {
    const result = await kvLrange(`x402:settle:payer:${normalized}`, 0, AGENT_PURCHASES_MAX);
    if (!result.ok) return { ok: false, reason: 'storage_error' };
    const items = result.value.map((line) => parsePurchase(line, normalized))
      .filter((row): row is PurchaseItem => row !== null)
      // 索引の導入日より前の行は出さない (導入直前の月バケットからの遡及は無いので、通常は該当なし)。
      .filter((row) => row.at >= AGENT_PURCHASES_SINCE)
      .sort((left, right) => Date.parse(right.at) - Date.parse(left.at))
      .slice(0, AGENT_PURCHASES_MAX);
    return { ok: true, since: AGENT_PURCHASES_SINCE, items, truncated: result.value.length > AGENT_PURCHASES_MAX };
  } catch {
    // Never present a storage outage as an empty purchase history.
    return { ok: false, reason: 'storage_error' };
  }
}
