import 'server-only';

// チップのメッセージの 1 通ごとの保存期限。受信箱の TTL は最後の受信から数える key 単位の期限で、届くたびに延びるため、
// 公開の約束 (messages の Privacy.section4「最長 180 日間保管」) は日次の cron がここで守る。
import { kvEval, kvScan } from '@/lib/kv';
import { TIP_MESSAGE_INBOX_MATCH, tipMessageCutoffMs } from '@/lib/tipMessages';

export const TIP_MESSAGE_SCAN_COUNT = 1000;
// 同時に見る受信箱の数。毎回最初から巡るので、1 つずつだと、数が増えたときに後ろの受信箱へ毎日届かなくなる。
export const TIP_MESSAGE_PRUNE_CONCURRENCY = 20;

// 受信箱 1 つ (最大 200 通) を見て、受信の日時 (ts) が期限より前のメッセージだけを消し、消した数を返す。
// 順番・key の TTL は変えない。空になった list は Redis が消す。ts を読めない行は、いつ届いたか分からないので消さない
// (書くのは STORE_TIP_MESSAGE だけで、必ず ts を持つ。残っても key の TTL で消える)。
export const PRUNE_TIP_MESSAGES = `
local dropped = 0
for _, raw in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
  local ok, item = pcall(cjson.decode, raw)
  if ok and type(item) == 'table' and type(item.ts) == 'number' and item.ts < tonumber(ARGV[1]) then
    dropped = dropped + redis.call('LREM', KEYS[1], 0, raw)
  end
end
return dropped
`;

/** complete: 全部の受信箱を見終えた。false は KV の失敗か時間切れで、次の日の実行がもう一度最初から見る。
 *  inboxes は延べ数 (SCAN は同じ鍵を 2 度返しうる)。 */
export type TipMessageRetentionResult = { complete: boolean; inboxes: number; dropped: number };

export async function pruneTipMessages(
  nowMs: number,
  opts: { deadline: number },
): Promise<TipMessageRetentionResult> {
  const cutoff = String(tipMessageCutoffMs(nowMs));
  let allPruned = true;
  let inboxes = 0;
  let dropped = 0;
  let cursor = '0';
  do {
    if (Date.now() >= opts.deadline) return { complete: false, inboxes, dropped };
    const page = await kvScan(cursor, TIP_MESSAGE_INBOX_MATCH, TIP_MESSAGE_SCAN_COUNT);
    if (!page.ok) return { complete: false, inboxes, dropped };
    const { keys } = page.value;
    for (let i = 0; i < keys.length; i += TIP_MESSAGE_PRUNE_CONCURRENCY) {
      if (Date.now() >= opts.deadline) return { complete: false, inboxes, dropped };
      const results = await Promise.all(keys.slice(i, i + TIP_MESSAGE_PRUNE_CONCURRENCY)
        .map((key) => kvEval<unknown>(PRUNE_TIP_MESSAGES, [key], [cutoff])));
      for (const result of results) {
        // 1 つの受信箱の失敗を、残りの受信箱の期限切れが残ることへ広げない。見終えたことにもしない。
        if (!result.ok || !Number.isInteger(result.value)) {
          allPruned = false;
          continue;
        }
        inboxes += 1;
        dropped += result.value as number;
      }
    }
    cursor = page.value.cursor;
  } while (cursor !== '0');
  return { complete: allPruned, inboxes, dropped };
}
