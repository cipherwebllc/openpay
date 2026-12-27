import 'server-only';

// 支払いログの行ごとの保存期限。list の TTL は最後の書き込みから数える key 単位の期限で、行の古さを見ないため、
// 公開の約束 (messages の Privacy.section4「サーバーログは取得から 90 日」) は日次の cron がここで守る。
import { kvDel, kvEval } from '@/lib/kv';
import { PAYMENT_LOG_KV_KEY } from '@/lib/paymentLog';

const DAY_MS = 24 * 60 * 60 * 1000;
export const PAYMENT_LOG_RETENTION_DAYS = 90;
export const PAYMENT_LOG_PRUNE_BATCH = 500;

// 末尾 (最も古い側) から ARGV[3] 行を飛ばした ARGV[2] 行を見て、受信の日時が期限より前の行だけを消し、[消した数, 見た数] を返す。
// list はほぼ新しい順だが、保存は after() の中なので数秒の前後がある。位置でまとめて切ると、古い側に入った期限内の行も
// 消えるため、行ごとに確かめて消す (LREM は値の一致で消すので、同じ値 = 同じ日時の行にしか当たらない)。LREM -1 は末尾から
// 探すので、末尾の行から順に消す。
// 日時は、保存の JSON が必ず先頭に持つ serverTs (Date#toISOString・UTC の固定長) を文字のまま読む (文字列の大小 = 時刻の前後)。
// 行全体は cjson で読まない: 途中で切れた絵文字 (片方だけの surrogate) を含む行を読めず、期限を過ぎても残るため。
export const PRUNE_PAYMENT_LOG = `
local skip = tonumber(ARGV[3])
local rows = redis.call('LRANGE', KEYS[1], -(skip + tonumber(ARGV[2])), -(skip + 1))
local dropped = 0
for i = #rows, 1, -1 do
  local raw = rows[i]
  local at = string.match(raw, '^{"serverTs":"(%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d%.%d%d%dZ)"')
  if at and at < ARGV[1] then
    dropped = dropped + redis.call('LREM', KEYS[1], -1, raw)
  end
end
return {dropped, #rows}
`;

// 2026-09-03〜09-23 (UTC) だけ書いていた、同じ行の日ごとの控え。読む側は無く、全行が期限を過ぎている
// (400 日の TTL は別の通信で付けていたので、付いていない鍵もありうる)。
// 名前を固定の範囲から作り、パターンでは消さない。消した後の DEL は 0 を返すだけ。
const COPY_FIRST_DAY_MS = Date.UTC(2026, 8, 3);
const COPY_DAYS = 21;
export const PAYMENT_LOG_COPY_KEYS: readonly string[] = Array.from({ length: COPY_DAYS }, (_, i) => {
  const day = new Date(COPY_FIRST_DAY_MS + i * DAY_MS).toISOString().slice(0, 10).replace(/-/g, '');
  return `openpay:payments:log:${day}`;
});

/** complete: 控えと期限切れの行を全部見終えた。false は KV の失敗か時間切れで、残りは次の日の実行が続ける。 */
export type PaymentLogRetentionResult = { complete: boolean; dropped: number; copiesDeleted: number };

// kvEval は Redis の値の形までしか確かめない。想定外の応答を「期限切れは無い」と読む偽の成功を断つ。
function parseCounts(value: unknown): [number, number] | null {
  if (!Array.isArray(value)) return null;
  const [removed, seen] = value as unknown[];
  return Number.isInteger(removed) && Number.isInteger(seen) ? [removed as number, seen as number] : null;
}

export async function prunePaymentLog(
  nowMs: number,
  opts: { deadline: number },
): Promise<PaymentLogRetentionResult> {
  const cutoff = new Date(nowMs - PAYMENT_LOG_RETENTION_DAYS * DAY_MS).toISOString();
  // 控えは数が決まっているので先に消す (行が多い日の時間切れで、控えが残り続けるのを断つ)。
  const copies = await Promise.all(PAYMENT_LOG_COPY_KEYS.map((key) => kvDel(key)));
  let copiesOk = true;
  let copiesDeleted = 0;
  for (const copy of copies) {
    if (copy.ok) copiesDeleted += copy.value;
    else copiesOk = false;
  }
  let dropped = 0;
  let skip = 0;
  while (Date.now() < opts.deadline) {
    const result = await kvEval(
      PRUNE_PAYMENT_LOG,
      [PAYMENT_LOG_KV_KEY],
      [cutoff, String(PAYMENT_LOG_PRUNE_BATCH), String(skip)],
    );
    const counts = result.ok ? parseCounts(result.value) : null;
    if (!counts) break;
    const [removed, seen] = counts;
    dropped += removed;
    // 並び順から残りを推測せず、list の先頭まで見る (上限 20,000 行 = 40 回ほど)。
    if (seen < PAYMENT_LOG_PRUNE_BATCH) return { complete: copiesOk, dropped, copiesDeleted };
    skip += seen - removed;
  }
  return { complete: false, dropped, copiesDeleted };
}
