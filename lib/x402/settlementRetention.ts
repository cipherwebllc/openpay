import 'server-only';

// TTL を付ける前に書いた決済記録に、公開の約束 (messages の Privacy.section4「最後の記録から 400 日間保管」) の期限を付ける。
// 新しい記録は書くときに TTL が付く (registry.ts の recordSettlement)。古い一覧を作業の一覧として使い、済んだ id を外すので、
// 一度片づけば空振りになる。
import { kvEval, kvLrange } from '@/lib/kv';
import { SETTLEMENTS_INDEX, settlementKey, X402_SETTLEMENT_TTL_SEC } from './registry';

export const SETTLEMENT_RETENTION_BATCH = 100;

// 記録 1 件の期限を「createdAt + 400 日」の時刻にし (過ぎていれば Redis がその場で消す)、一覧から id を外す。
// 期限を付けたら 1、記録がもう無ければ 0。createdAt を読めない記録は、いつのものか分からないので、今から 400 日にする
// (無期限のまま残さず、早く消しもしない)。先の日付の createdAt でも、今から 400 日を超えない。LREM は最も古い末尾から 1 つだけ外す (一覧の全体を毎回たどらない)。
export const DATE_SETTLEMENT = `
local raw = redis.call('GET', KEYS[1])
if raw then
  local ttlMs = tonumber(ARGV[2])
  local expireAt = tonumber(ARGV[3]) + ttlMs
  local ok, item = pcall(cjson.decode, raw)
  if ok and type(item) == 'table' and type(item.createdAt) == 'number' then
    expireAt = math.min(expireAt, item.createdAt + ttlMs)
  end
  redis.call('PEXPIREAT', KEYS[1], string.format('%.0f', expireAt))
end
redis.call('LREM', KEYS[2], -1, ARGV[1])
return raw and 1 or 0
`;

/** complete: 一覧が空になった。false は KV の失敗か時間切れで、次の日の実行が残りを続ける。 */
export type SettlementRetentionResult = { complete: boolean; dated: number };

export async function dateSettlements(
  nowMs: number,
  opts: { deadline: number },
): Promise<SettlementRetentionResult> {
  let dated = 0;
  while (Date.now() < opts.deadline) {
    const ids = await kvLrange(SETTLEMENTS_INDEX, -SETTLEMENT_RETENTION_BATCH, -1);
    if (!ids.ok) break;
    if (ids.value.length === 0) return { complete: true, dated };
    // 一覧は新しい順なので、末尾 (最も古い記録) から見る。
    for (const id of ids.value.reverse()) {
      if (Date.now() >= opts.deadline) return { complete: false, dated };
      const result = await kvEval<unknown>(
        DATE_SETTLEMENT,
        [settlementKey(id), SETTLEMENTS_INDEX],
        [id, String(X402_SETTLEMENT_TTL_SEC * 1000), String(nowMs)],
      );
      // 失敗した id は一覧に残りうる。続けると同じ id を読み直し続けるので、ここで止めて次の日に任せる
      // (実行後に応答だけが失われた場合は済んでいて、件数に入らないだけ)。
      if (!result.ok || (result.value !== 0 && result.value !== 1)) return { complete: false, dated };
      dated += result.value;
    }
  }
  return { complete: false, dated };
}
