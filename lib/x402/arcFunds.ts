import 'server-only';

// Arc (Circle Gateway) の支払いを通す前に、支払い者の Gateway 残高を確かめる (relay と first-party の共通の部品)。
//
// 何の波及を断つ防御か (掟 13): 残高の足りない支払いで content / 出品者の上流を動かさない。
//
// 支払い者ごとに「処理中の金額」(枠) を KV に持ち、自分までの合計を残高と比べる。枠は出品・経路 (relay / first-party) を
// またいで 1 つ。
//   1. Gateway の verify が isValid:true を返したあとに呼ぶ (枠は署名を確かめた支払い者にだけ置く)。
//   2. **枠を取ってから残高を読む**。逆にすると、読んだあとに別の支払いの settle が済んで枠が消えたとき、減る前の残高で
//      通してしまう。
//   3. 生きている枠は、同じ支払いでも取り直さない。だから、ある要求が取った枠は、その要求か、その支払いの settle だけが消す。
//      足りない・残高が読めないときは、自分が取った枠を戻す。使い回し防止の印も戻すときは**枠 → 印の順** (印を先に
//      戻すと、同じ署名の再試行が、まだ残っている自分の枠に当たって断られる)。
//   4. settle の結果が確定したら枠を消す。確定しないとき (settle が来ない・結果が分からない) は期限まで残す。
//
// KV は money truth ではない (決済の真実は Gateway の settle)。KV の障害では支払いを止めず、残高の確認だけを続ける。
// 残高が読めないときは呼び出し側が 503 にする (content / 出品者には通さない)。

import { createHash, randomBytes } from 'node:crypto';
import type { Address } from 'viem';
import { readArcGatewayBalance } from '@/lib/crossChain/arcGatewayBalance';
import { kvEval } from '@/lib/kv';
import { warnThrottled } from '@/lib/warnThrottle';
import { x402Config } from './config';

const KEY_PREFIX = 'x402:arc:funds:v1:';
/**
 * 枠の期限。上流が失敗すると settle が来ないので、期限が枠を戻す唯一の手段になる。長いと、残高が 1 件分の正規の買い手が
 * その間買い直せない。公式のゲートウェイの 1 要求の上限 (290 秒) と、決済の応答を待つ上限 (20 秒) に、
 * 通信の余裕を足す。
 */
export const ARC_FUNDS_TTL_SEC = 330;
/** 残高の読み取りの上限。relay の maxDuration (30 秒) に、facilitator の上限 (20 秒) と並べて収める。 */
export const ARC_BALANCE_TIMEOUT_MS = 3_000;

// 枠を取り、生きている枠の合計 (自分を含む) を返す。-1 = 同じ nonce の枠が生きている。
// 値は「期限 (ms):金額 (atomic):持ち主:要求ごとの乱数」。期限切れと読めない値は数えずに消す。
const RESERVE = `
local now = tonumber(ARGV[1])
local entries = redis.call('HGETALL', KEYS[1])
local total = tonumber(ARGV[3])
for i = 1, #entries, 2 do
  local expires, amount = string.match(entries[i + 1], '^(%d+):(%d+):%x+:%x+$')
  if not expires or tonumber(expires) <= now then
    redis.call('HDEL', KEYS[1], entries[i])
  elseif entries[i] ~= ARGV[2] then
    total = total + tonumber(amount)
  else
    return '-1'
  end
end
redis.call('HSET', KEYS[1], ARGV[2], ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return string.format('%.0f', total)
`;

// ARGV[2] が枠の値そのもの (この要求が取った枠) か、持ち主 (この支払いの枠) に一致するときだけ消す。
const RELEASE = `
local current = redis.call('HGET', KEYS[1], ARGV[1])
if current and (current == ARGV[2] or string.match(current, ':(%x+):%x+$') == ARGV[2]) then
  return redis.call('HDEL', KEYS[1], ARGV[1])
end
return 0
`;

export type ArcFundsClaim = {
  key: string;
  /** 小文字。 */
  payer: Address;
  nonce: string;
  /** 金額 (atomic)。Gateway は署名の金額と要求額が違う支払いを verify で断るので、要求額 = 引かれる額。 */
  amount: string;
  owner: string;
};

/**
 * ok = 通してよい (hold = 取った枠。releaseArcFunds に渡す) / insufficient = 残高が足りない /
 * in_use = 同じ nonce が処理中 / unavailable = 残高が読めない
 */
export type ArcFundsResult =
  | { status: 'ok'; hold: string }
  | { status: 'insufficient' | 'in_use' | 'unavailable' };

/**
 * payer / nonce は、Gateway が署名を確かめた authorization の値。owner は経路・署名・支払い内容から決まる
 * (使い回し防止の印 1 つに 1 つ)。経路や署名の違う支払いに枠を消させないために使う (releaseSettledArcFunds)。
 */
export function arcFundsClaim(input: {
  network: string;
  payer: Address;
  nonce: string;
  amount: string;
  owner: readonly string[];
}): ArcFundsClaim {
  const digest = (value: unknown): string =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const payer = input.payer.toLowerCase() as Address;
  return {
    key: KEY_PREFIX + digest([input.network, payer]),
    payer,
    nonce: input.nonce.toLowerCase(),
    amount: input.amount,
    owner: digest(input.owner),
  };
}

async function release(claim: ArcFundsClaim, match: string): Promise<void> {
  const res = await kvEval<number>(RELEASE, [claim.key], [claim.nonce, match]);
  if (!res.ok) warnThrottled('x402.arc.funds_unavailable', { op: 'release' });
}

/** この要求が holdArcFunds で取った枠を戻す。失敗しても投げない (期限で切れる)。 */
export function releaseArcFunds(claim: ArcFundsClaim, hold: string): Promise<void> {
  return release(claim, hold);
}

/**
 * relay の settle の結果が確定した支払いの枠を消す。枠を取った verify とは別の要求で、枠の値を知らないので、
 * 持ち主 (同じ経路・署名・支払い内容) で確かめる。失敗しても投げない。
 */
export function releaseSettledArcFunds(claim: ArcFundsClaim): Promise<void> {
  return release(claim, claim.owner);
}

/** 枠を取り、残高と比べる。'ok' 以外では、自分が取った枠を戻す (取れたか分からないときも)。投げない。 */
export async function holdArcFunds(claim: ArcFundsClaim): Promise<ArcFundsResult> {
  const now = Date.now();
  const expires = now + ARC_FUNDS_TTL_SEC * 1000;
  const hold = `${expires}:${claim.amount}:${claim.owner}:${randomBytes(8).toString('hex')}`;
  const res = await kvEval<string>(
    RESERVE,
    [claim.key],
    [String(now), claim.nonce, claim.amount, hold, String(ARC_FUNDS_TTL_SEC)],
  );
  const held = res.ok && typeof res.value === 'string' ? res.value : '';
  if (held === '-1') return { status: 'in_use' };
  let total = BigInt(claim.amount);
  if (/^\d+$/.test(held)) total = BigInt(held);
  else warnThrottled('x402.arc.funds_unavailable', { op: 'reserve' });

  const arc = x402Config.arcGateway;
  const balance = arc.enabled
    ? await readArcGatewayBalance(claim.payer, {
        baseUrl: arc.url,
        signal: AbortSignal.timeout(ARC_BALANCE_TIMEOUT_MS),
      })
    : { status: 'error' as const, reason: 'rail_disabled' };
  if (balance.status === 'ok' && total <= balance.available) return { status: 'ok', hold };
  await releaseArcFunds(claim, hold);
  if (balance.status === 'ok') return { status: 'insufficient' };
  warnThrottled('x402.arc.balance_unavailable', { reason: balance.reason });
  return { status: 'unavailable' };
}
