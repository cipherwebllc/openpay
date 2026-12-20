import 'server-only';

import { timingSafeEqual } from 'node:crypto';
import type { Address, Hex } from 'viem';
import { kvGet, kvSet } from '@/lib/kv';

// x402 facilitator の「予約の token ↔ その token の settle が送った取引」の記録。
//
// status は「この authorization が決済された」までしか答えない。同じ支払いを別の要求・別の入口が先に送ると、
// あとから来た settle も「送り済み」の 202 を受け取るので、settled だけでは「自分の settle が送った決済か」が
// 分からない (verify の token を持つ売り手が、1 回の支払いで 2 回答える穴)。そこで、verify の token で予約を
// 使い (consume が 'consumed')、しかも冪等の鍵を取って自分で送った settle だけが、送った直後にこの記録を書く
// (書くのは route が settleViaForwarder に渡す onRelayHash)。status は reservationToken が来たときだけ読む。
//
// 鍵は支払い (chainId・from・authorization の nonce) ごと。status は署名済みの本文から求めた支払いで引き、
// token は記録の中身と突き合わせる (token だけで引かない = 別の支払いの token では一致しない)。
// 期限は書いた時から 30 分 (冪等の記録 IDEM_TTL_SEC と同じ値)。予約の記録 (validBefore で消える) とは別に置き、
// settle が validBefore の直前に終わっても、そのあとの問い合わせで読めるようにする。
// 冪等の記録と同じ値であることは tests/lib/x402/facilitatorSettleBinding.test.ts が固定する
// (lib/relay/relayGuards を import すると、relayGuards を部分的に mock するテストで値が消えるので、ここに数で置く)。
const BINDING_PREFIX = 'x402fac:binding:v1:';
export const SETTLE_BINDING_TTL_SEC = 30 * 60;

type BindingIdentity = {
  chainId: number;
  from: Address;
  nonce: Hex;
};

type BindingRecord = {
  version: 1;
  token: string;
  txHash: Hex;
};

export type ReadSettleBindingResult =
  | { state: 'found'; token: string; txHash: Hex }
  | { state: 'missing' }
  | { state: 'unavailable' };

type BindingKv = {
  get: (
    key: string,
  ) => Promise<{ ok: true; value: string | null } | { ok: false; reason: string }>;
  set: (
    key: string,
    value: string,
    options?: { ttlSec?: number },
  ) => Promise<{ ok: true; value: 'OK' | null } | { ok: false; reason: string }>;
};

const DEFAULT_KV: BindingKv = {
  get: (key) => kvGet(key),
  set: (key, value, options) => kvSet(key, value, options),
};

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

export function settleBindingKey({ chainId, from, nonce }: BindingIdentity): string {
  return `${BINDING_PREFIX}${chainId}:${from.toLowerCase()}:${nonce.toLowerCase()}`;
}

// 送った取引を token に結びつけて書く。同じ settle が置き換えの取引を見たとき (poll) にも呼ばれ、新しい hash で
// 上書きする (呼ぶのは冪等の鍵を取った settle だけなので、別の settle の記録を上書きすることはない)。
// 書けたら true。KV の失敗は false で返す (呼出側は settle の応答を変えずに観測のログだけ残す)。
export async function recordSettleBinding(
  input: BindingIdentity & { token: string; txHash: Hex },
  store: BindingKv = DEFAULT_KV,
): Promise<boolean> {
  const record: BindingRecord = {
    version: 1,
    token: input.token,
    txHash: input.txHash,
  };
  const result = await store.set(settleBindingKey(input), JSON.stringify(record), {
    ttlSec: SETTLE_BINDING_TTL_SEC,
  });
  return result.ok && result.value === 'OK';
}

// 記録を読む。壊れた・形の違う記録は missing と同じに扱う (matched の根拠にしない)。
export async function readSettleBinding(
  identity: BindingIdentity,
  store: BindingKv = DEFAULT_KV,
): Promise<ReadSettleBindingResult> {
  const result = await store.get(settleBindingKey(identity));
  if (!result.ok) return { state: 'unavailable' };
  if (result.value === null) return { state: 'missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.value);
  } catch {
    return { state: 'missing' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { state: 'missing' };
  const record = parsed as Partial<BindingRecord>;
  if (
    record.version !== 1 ||
    typeof record.token !== 'string' ||
    record.token.length === 0 ||
    typeof record.txHash !== 'string' ||
    !TX_HASH_RE.test(record.txHash)
  ) {
    return { state: 'missing' };
  }
  return { state: 'found', token: record.token, txHash: record.txHash as Hex };
}

// 問い合わせの token が記録の token と同じか。token は verify が出す秘密の乱数なので、比べる時間で
// 中身を推し量られないよう、長さをそろえてから定数時間で比べる。
export function settleBindingTokenMatches(recorded: string, given: unknown): boolean {
  if (typeof given !== 'string' || given.length === 0) return false;
  const a = Buffer.from(recorded, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
